import { RECOVERY_EXTENSION } from "./src/sync/recoveryFile";
import { plural, t } from "@lingui/core/macro";
import { activateLanguage } from "./src/i18n/runtime";
import { ContractCatalogModal, recoverPackInstall } from "./src/contractCatalog";
import { ValidationState } from "./src/validationState";
import { createNoteFromTypeCommand } from "./src/commands";
import { applyQuickFixToDocument, quickFixLabel } from "./src/quickFix";
import {
  App,
  addIcon,
  getLanguage,
  FileSystemAdapter,
  MarkdownView,
  Notice,
  Platform,
  type WorkspaceLeaf,
  Plugin,
  TFile,
  TFolder,
  normalizePath,
  setIcon,
} from "obsidian";
import { ObsidianInteropBridge, type MdbaseObsidianInteropApi } from "./src/interopBridge";
import {
  MdbaseConfig,
  MdbaseIssue,
  MdbaseTypeDef,
  type CollectionRecord,
  formatMarkdown,
  parseFrontmatter,
} from "./src/mdbaseCore";
import {
  ensureCollectionInitialized,
  isExcluded,
  loadMdbaseConfig,
  readCollectionRecords,
} from "./src/collectionConfig";
import { loadContractDefinitions, loadTypeDefinitions } from "./src/typeDefinitions";
import { getTypesForFile } from "./src/typeMatching";
import { focusProperty } from "./src/propertyFocus";
import { getTopLevelFieldFromIssuePath, validateCollection, validateFile } from "./src/validation";
import type { StoredTypeDraft, TypeEditorModel } from "./src/typeEditorTypes";
import {
  analyzeV02Migration,
  applyV02Migration,
  type V02MigrationPlan,
} from "./src/migration";
import { frontmatterFromTypeModel, typeModelFromDocument } from "./src/typeModel";
import { sourceRevision } from "./src/typeDraft";
import {
  MDBASE_WORKSPACE_VIEW,
  MdbaseWorkspaceView,
  type MdbaseWorkspaceSchema,
} from "./src/workspaceView";
import { MDBASE_ICON_ID, MDBASE_ICON_SVG } from "./src/mdbaseIcon";
import { KeyedTrailingDebouncer } from "./src/trailingDebouncer";
import { registerCommands } from "./src/commands";
import { MdbaseSettingTab } from "./src/settingsTab";
import { SyncController } from "./src/sync/controller";
import { ExternalMoves, type WatchedAdapter } from "./src/sync/externalMoves";
import { summarize } from "./src/sync/words";
import { NoteLinks } from "./src/noteLinks";
import { TypedLinkSuggest } from "./src/linkSuggest";

interface MdbasePluginSettings {
  validateOnSave: boolean;
  validateOnOpen: boolean;
  showNoticeOnSave: boolean;
  interopEnabled: boolean;
  /** Typing @ in a note suggests notes to link to and types to create. */
  linkSuggestions: boolean;
  typeDrafts: Record<string, StoredTypeDraft>;
  archivedTypeDrafts: StoredTypeDraft[];
  /** Path of the mdbase app's `mdbase` tool; empty to find it automatically. */
  mdbaseAppPath: string;
  /** The collection this vault synced with the earlier Connect plugin sync, for guidance. */
  legacyConnect?: { name: string; collectionId: string };
}

/** Settings keys of the earlier Connect sync, removed on load. */
const LEGACY_SYNC_KEYS = ["mirrorProfile", "autoSync", "syncSettingsVersion", "syncActivity"];

const DEFAULT_SETTINGS: MdbasePluginSettings = {
  validateOnSave: true,
  validateOnOpen: true,
  showNoticeOnSave: false,
  interopEnabled: false,
  linkSuggestions: true,
  typeDrafts: {},
  archivedTypeDrafts: [],
  mdbaseAppPath: "",
};

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

interface LoadedSchema {
  config: MdbaseConfig;
  types: Map<string, MdbaseTypeDef>;
  contracts: Awaited<ReturnType<typeof loadContractDefinitions>>;
}

export interface MdbaseObsidianApiV1 {
  readonly apiVersion: 1;
  readonly interop: MdbaseObsidianInteropApi;
  getInteropStatus(): {
    enabled: boolean;
    profileVersion: "0.1";
  };
}

const STATUS_ICONS: Record<ReturnType<typeof summarize>["tone"], string> = {
  ok: "cloud", quiet: "cloud", busy: "refresh-cw", attention: "alert-triangle", problem: "cloud-off",
};

export default class MdbasePlugin extends Plugin {
  readonly api: MdbaseObsidianApiV1;
  readonly syncController: SyncController;
  readonly links = new NoteLinks(this);
  settings: MdbasePluginSettings;
  private issueMap = new Map<string, MdbaseIssue[]>();
  private readonly validation = new ValidationState();
  private validationAbort: AbortController | null = null;
  private sortedIssuesCache: MdbaseIssue[] | null = null;
  private statusBarEl: HTMLElement | undefined;
  private ribbonEl: HTMLElement | undefined;
  private roomStatusEl?: HTMLElement;
  private noteStatusEl: HTMLElement;
  private noteStatusVersion = 0;
  private recordCache: Map<string, CollectionRecord> | null = null;
  private recordCacheSettings = "";
  private recordCacheEpoch = 0;
  private recordList: CollectionRecord[] | null = null;
  private recordLoadPromise: Promise<CollectionRecord[]> | null = null;
  private readonly dirtyRecordPaths = new Set<string>();
  private schemaCache: LoadedSchema | null = null;
  private schemaLoadPromise: Promise<LoadedSchema | null> | null = null;
  // Every types and contracts folder a loaded config has named. Unlike
  // schemaCache, invalidation keeps these, so a file arriving in a configured
  // folder such as `_mdbase/types` while a reload runs still fences that reload.
  private readonly schemaFolders = new Set<string>(["_types", "_contracts"]);
  // Obsidian commonly persists the final editor buffer about 1.3 seconds after
  // typing stops. Wait beyond that write so the edit burst and final autosave
  // produce one validation/schema refresh against the latest saved content.
  private readonly saveValidationDebounceMs = 2_000;
  private readonly schemaRefreshDebounceMs = 2_000;
  // Sync and pack installs write several schema files within a few
  // milliseconds. Invalidate on each, but refresh views once for the burst.
  private readonly schemaViewRefreshDelayMs = 50;
  private readonly saveValidations = new KeyedTrailingDebouncer<string, TFile>(
    this.saveValidationDebounceMs,
    async (file, isCurrent) => {
      try {
        await this.validateFileAndStore(file, "save", isCurrent);
      } catch (error) {
        console.error("mdbase: background validation failed", error);
      }
    },
  );
  private readonly schemaRefreshes = new KeyedTrailingDebouncer<"schema", undefined>(
    this.schemaRefreshDebounceMs,
    async () => {
      this.invalidateSchemaCache();
      this.refreshWorkspaceViews();
    },
  );
  private readonly schemaViewRefreshes = new KeyedTrailingDebouncer<"views", undefined>(
    this.schemaViewRefreshDelayMs,
    () => this.refreshWorkspaceViews(),
  );
  private readonly interopBridge: ObsidianInteropBridge;

  constructor(app: App, manifest: import("obsidian").PluginManifest) {
    super(app, manifest);
    this.syncController = new SyncController({
      vaultPath: () => this.vaultPath(),
      vaultTopLevel: () => this.vaultTopLevelEntries(),
      workspace: () => this.app.workspace,
      binaryOverride: () => this.settings?.mdbaseAppPath ?? "",
      createNative: async (changed, collection) => {
        const { default: NativeSync } = await import("./src/sync/native/plugin");
        return new NativeSync(this.app, manifest, changed, collection);
      },
      appVersion: manifest.version,
      openUrl: (url) => window.open(url),
    }, Platform.isMobile);
    this.interopBridge = new ObsidianInteropBridge(app, () => this.settings?.interopEnabled === true);
    this.api = {
      apiVersion: 1,
      interop: this.interopBridge,
      getInteropStatus: () => ({
        enabled: this.settings?.interopEnabled === true,
        profileVersion: "0.1",
      }),
    };
  }

  collectionOwnsCreateLifecycle(): boolean {
    return this.syncController.native?.ownsCreateLifecycle() ?? false;
  }

  async createTypedNote(path: string, frontmatter: Record<string, unknown>): Promise<TFile> {
    const { createNoteFromContent, createNoteFromType, normalizeSafeRelativePath } = await import("./src/noteCreation");
    const normalized = normalizeSafeRelativePath(path);
    const native = this.syncController.native;
    if (native?.canCreateRecord(normalized)) {
      const content = `${formatMarkdown(frontmatter, "")}\n`;
      const created = await native.createRecord(normalized, content, (targetPath, doc) =>
        createNoteFromContent(this.app.vault, targetPath, doc));
      if (created) return created;
    }
    return createNoteFromType(this.app.vault, normalized, frontmatter);
  }

  /** The vault's folder on disk; null on mobile. */
  vaultPath(): string | null {
    const adapter = this.app.vault.adapter;
    return typeof FileSystemAdapter === "function" && adapter instanceof FileSystemAdapter ? adapter.getBasePath() : null;
  }

  vaultTopLevelEntries(): string[] {
    return this.app.vault.getRoot().children.map((entry) => entry.name).filter((name) => !name.startsWith("."));
  }

  legacyConnect(): { name: string; collectionId: string } | null {
    return this.syncController.snapshot.collection ? null : this.settings.legacyConnect ?? null;
  }

  async onload(): Promise<void> {
    // Obsidian restarts when its display language changes, so pick it once, before any UI.
    activateLanguage(getLanguage());
    this.registerExtensions([RECOVERY_EXTENSION], "markdown");
    await this.loadSettings();
    addIcon(MDBASE_ICON_ID, MDBASE_ICON_SVG);

    this.statusBarEl = this.addStatusBarItem();
    this.statusBarEl.addClass("mdbase-status-bar");
    this.statusBarEl.setAttr("role", "button");
    this.statusBarEl.setAttr("tabindex", "0");
    this.registerDomEvent(this.statusBarEl, "click", () => void this.openStatusDestination());
    this.registerDomEvent(this.statusBarEl, "keydown", (event: KeyboardEvent) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      void this.openStatusDestination();
    });
    this.noteStatusEl = this.addStatusBarItem();
    this.noteStatusEl.addClass("mdbase-note-status");
    this.noteStatusEl.setAttr("role", "button");
    this.noteStatusEl.setAttr("tabindex", "0");
    this.noteStatusEl.hide();
    this.registerDomEvent(this.noteStatusEl, "click", () => void this.openNoteStatusDestination());
    this.registerDomEvent(this.noteStatusEl, "keydown", (event: KeyboardEvent) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      void this.openNoteStatusDestination();
    });
    this.updateStatusBar();

    this.registerView(MDBASE_WORKSPACE_VIEW, (leaf) => new MdbaseWorkspaceView(leaf, this));
    this.addSettingTab(new MdbaseSettingTab(this.app, this));
    this.ribbonEl = this.addRibbonIcon(MDBASE_ICON_ID, t`Open mdbase`, () => void this.onRibbonClick());
    this.ribbonEl.addClass("mdbase-ribbon");
    this.updateStatusBar();

    registerCommands(this);
    this.registerEditorSuggest(new TypedLinkSuggest(this.links));
    this.registerObsidianProtocolHandler("mdbase-join", (params) => {
      void this.openWorkspace("sync").then((view) => view.prefillJoin(params.collection ?? "", params.name ?? ""));
    });

    this.registerVaultEvents();
    this.followExternalMoves();
    this.register(this.syncController.subscribe(() => this.updateStatusBar()));
    this.register(() => this.syncController.stop());
    const reportOpenNotes = () => {
      this.syncController.reportFenceSoon();
      // Reconcile immediately, even inside editor-change. Leaving defers the editor reconfiguration.
      this.syncController.roomViewsChanged();
    };
    this.registerEvent(this.app.workspace.on("layout-change", reportOpenNotes));
    this.registerEvent(this.app.workspace.on("file-open", reportOpenNotes));
    this.registerEvent(this.app.workspace.on("editor-change", reportOpenNotes));
    this.registerEvent(this.app.vault.on("modify", () => this.syncController.afterSave()));
    this.registerDomEvent(window, "focus", () => void this.syncController.refresh());

    this.registerEvent(
      this.app.workspace.on("file-open", (file) => {
        if (!this.settings.validateOnOpen) return;
        if (!(file instanceof TFile) || file.extension !== "md") return;
        void this.validateFileAndStore(file, "open");
      }),
    );

    this.registerEvent(this.app.workspace.on("active-leaf-change", () => {
      reportOpenNotes();
      this.updateStatusBar();
    }));
    this.registerEvent(this.app.metadataCache.on("changed", (file) => {
      if (file.path === this.app.workspace.getActiveFile()?.path) void this.updateNoteStatus();
    }));

    this.registerEvent(
      this.app.workspace.on("editor-change", (_editor, info) => {
        const file = info.file;
        if (!(file instanceof TFile)) return;
        if (this.saveValidations.has(file.path)) {
          this.scheduleSaveValidation(file);
        }
        if (this.schemaRefreshes.has("schema") && this.isSchemaRelevantPath(file.path)) {
          this.scheduleSchemaRefresh();
        }
      }),
    );

    try { await recoverPackInstall(this.app); } catch (error) { const errorMessage = String(error); new Notice(t`Contract pack recovery needs attention: ${errorMessage}`, 0); }
    const active = this.app.workspace.getActiveFile();
    if (active && this.settings.validateOnOpen) {
      void this.validateFileAndStore(active, "open");
    }
    this.app.workspace.onLayoutReady(() => this.syncController.start());
  }

  onunload(): void {
    this.validationAbort?.abort();
    void this.interopBridge.dispose().catch((error: unknown) => {
      console.error("mdbase: failed to dispose the interoperability bridge", error);
    });
    this.app.workspace.getLeavesOfType(MDBASE_WORKSPACE_VIEW).forEach((leaf) => leaf.detach());
    this.saveValidations.clear();
    this.schemaRefreshes.clear();
    this.schemaViewRefreshes.clear();
  }

  async loadSettings(): Promise<void> {
    const stored = (await this.loadData()) as (Partial<MdbasePluginSettings> & { mirrorProfile?: { name?: unknown; collectionId?: unknown } | null }) | null;
    this.settings = { ...DEFAULT_SETTINGS, typeDrafts: {}, archivedTypeDrafts: [], ...stored };
    // The earlier Connect sync kept a mirror profile here. That sync has been
    // replaced; remember only which collection it was, to guide setup.
    const legacy = stored?.mirrorProfile;
    if (legacy && typeof legacy.collectionId === "string") {
      this.settings.legacyConnect = { name: typeof legacy.name === "string" ? legacy.name : "your collection", collectionId: legacy.collectionId };
    }
    const settings = this.settings as unknown as Record<string, unknown>;
    for (const key of ["validateOnSave", "validateOnOpen", "showNoticeOnSave", "interopEnabled", "linkSuggestions"] as const) {
      if (typeof this.settings[key] !== "boolean") this.settings[key] = DEFAULT_SETTINGS[key];
    }
    if (typeof this.settings.mdbaseAppPath !== "string") this.settings.mdbaseAppPath = "";
    if (!this.settings.typeDrafts || typeof this.settings.typeDrafts !== "object" || Array.isArray(this.settings.typeDrafts)) {
      this.settings.typeDrafts = {};
    }
    this.settings.archivedTypeDrafts = Array.isArray(this.settings.archivedTypeDrafts) ? this.settings.archivedTypeDrafts : [];
    if (LEGACY_SYNC_KEYS.some((key) => key in settings)) {
      for (const key of LEGACY_SYNC_KEYS) delete settings[key];
      await this.saveSettings();
    }
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }

  getIssues(): MdbaseIssue[] {
    this.sortedIssuesCache ??= Array.from(this.issueMap.values())
      .flat()
      .sort((a, b) => a.path.localeCompare(b.path) || a.severity.localeCompare(b.severity) || a.code.localeCompare(b.code));
    return this.sortedIssuesCache;
  }

  openSettings(): void {
    // Obsidian exposes the settings modal on app but not in its public typings.
    const setting = (this.app as unknown as { setting?: { open(): void; openTabById(id: string): void } }).setting;
    setting?.open();
    setting?.openTabById(this.manifest.id);
  }

  async loadWorkspaceSchema(forceReload = false): Promise<MdbaseWorkspaceSchema | null> {
    return this.getConfigAndTypes(forceReload);
  }

  async loadTypeModel(path: string): Promise<TypeEditorModel> {
    const file = this.app.vault.getAbstractFileByPath(normalizePath(path));
    if (!(file instanceof TFile)) throw new Error(t`Type file not found: ${path}`);
    const source = await this.app.vault.cachedRead(file);
    const parsed = parseFrontmatter(source);
    if (!parsed.hasFrontmatter || parsed.error) {
      const reason = parsed.error ?? t`frontmatter is missing`;
      throw new Error(t`Invalid type frontmatter: ${reason}`);
    }
    const model = typeModelFromDocument(parsed.frontmatter, parsed.body, file.basename);
    model.sourceRevision = sourceRevision(source);
    return model;
  }

  loadTypeDraft(path: string | null): StoredTypeDraft | null {
    const draft = this.settings.typeDrafts[path ?? "__new__"];
    return draft ? JSON.parse(JSON.stringify(draft)) as StoredTypeDraft : null;
  }

  async saveTypeDraft(draft: StoredTypeDraft): Promise<void> {
    const prior = this.loadTypeDraft(draft.path);
    if (prior && prior.sourceRevision !== draft.sourceRevision) this.settings.archivedTypeDrafts.push(prior);
    this.settings.typeDrafts[draft.path ?? "__new__"] = JSON.parse(JSON.stringify(draft)) as StoredTypeDraft;
    await this.saveSettings();
  }

  getArchivedTypeDrafts(path: string): StoredTypeDraft[] {
    return this.settings.archivedTypeDrafts.filter(draft => draft.path === path);
  }

  async discardArchivedTypeDraft(draft: StoredTypeDraft): Promise<void> {
    this.settings.archivedTypeDrafts = this.settings.archivedTypeDrafts.filter(candidate =>
      candidate.path !== draft.path || candidate.updatedAt !== draft.updatedAt || candidate.sourceRevision !== draft.sourceRevision);
    await this.saveSettings();
  }

  async clearTypeDraft(path: string | null): Promise<void> {
    const key = path ?? "__new__";
    if (!(key in this.settings.typeDrafts)) return;
    delete this.settings.typeDrafts[key];
    await this.saveSettings();
  }

  async saveTypeModel(
    model: TypeEditorModel,
    existingPath: string | null,
    expectedSourceRevision?: string,
  ): Promise<{ path: string; sourceRevision: string }> {
    const config = await loadMdbaseConfig(this.app.vault);
    if (!config) throw new Error(t`No mdbase.yaml found.`);
    if (!config.spec_version.startsWith("0.3.")) {
      throw new Error(t`mdbase v0.2 type definitions are read-only. Migrate the collection first.`);
    }
    const existing = existingPath
      ? this.app.vault.getAbstractFileByPath(normalizePath(existingPath))
      : null;
    if (existing != null && !(existing instanceof TFile)) {
      const path = existingPath ?? "";
      throw new Error(t`Type file not found: ${path}`);
    }
    const saved = await this.writeTypeDefinition(
      config,
      model,
      existing,
      expectedSourceRevision,
    );
    await this.clearTypeDraft(existingPath);
    if (existingPath !== saved.path) await this.clearTypeDraft(saved.path);
    this.refreshWorkspaceViews(true);
    return saved;
  }

  getValidationSummary(): string {
    const config = this.schemaCache?.config;
    const paths = this.app.vault.getMarkdownFiles().filter(file => !config || !isExcluded(file.path, config)).map(file => file.path);
    return this.validation.summary(paths);
  }

  isValidationUntouched(): boolean { return this.validation.untouched(); }

  isValidating(): boolean { return this.validationAbort !== null; }

  cancelValidation(): void { this.validationAbort?.abort(); }

  async openContractCatalog(): Promise<void> {
    const loaded = await this.getConfigAndTypes();
    if (!loaded || !loaded.config.spec_version.startsWith("0.3.")) throw new Error(t`Initialize or migrate this collection first.`);
    if (loaded.config.settings.types_folder !== "_types" || (loaded.config.settings.contracts_folder ?? "_contracts") !== "_contracts") throw new Error(t`Catalog packs require the standard _types and _contracts folders. Use mdbase editor for custom target mappings.`);
    new ContractCatalogModal(this.app, () => undefined, async primary => {
      this.invalidateSchemaCache();
      const view = await this.openWorkspace("types");
      await view.refresh(true);
      const schema = await this.getConfigAndTypes();
      const type = primary ? schema?.types.get(primary) : null;
      if (type) await view.editType(type.filePath);
      new Notice(t`Installed contract pack. Edit its type or create a note to try it.`);
    }).open();
  }

  async createNoteFromType(typeName?: string): Promise<void> {
    await createNoteFromTypeCommand(this, typeName);
  }

  async initializeCollection(): Promise<void> {
    const { created } = await ensureCollectionInitialized(this.app.vault, { seedNoteType: false });
    this.invalidateSchemaCache();
    const createdPaths = created.join(", ");
    new Notice(created.length ? t`Initialized mdbase collection: ${createdPaths}` : t`mdbase collection already initialized.`);
    this.refreshWorkspaceViews(true);
  }

  async validateCollection(): Promise<void> {
    await this.runCollectionValidation(false);
  }

  analyzeMigration(): Promise<V02MigrationPlan> {
    return analyzeV02Migration(this.app.vault);
  }

  async applyMigration(plan: V02MigrationPlan, allowLossy: boolean): Promise<void> {
    const result = await applyV02Migration(this.app.vault, plan, { allowLossy });
    if (!result.applied) {
      const errorMessage = result.error ?? "";
      const manifestPath = result.manifestPath;
      throw new Error(
        result.restored
          ? t`Migration failed and all writes were rolled back. ${errorMessage}`.trim()
          : t`Migration needs manual recovery. See ${manifestPath}. ${errorMessage}`.trim(),
      );
    }
    this.invalidateSchemaCache();
    const manifestPath = result.manifestPath;
    new Notice(t`Migrated to mdbase v0.3. Recovery manifest: ${manifestPath}`);
    this.refreshWorkspaceViews(true);
  }

  async openIssue(issue: MdbaseIssue): Promise<void> {
    await this.openFileByPath(issue.path, issue.field);
  }

  getQuickFixLabel(issue: MdbaseIssue): string | null {
    return quickFixLabel(issue);
  }

  async applyQuickFix(issue: MdbaseIssue): Promise<void> {
    const file = this.app.vault.getAbstractFileByPath(issue.path);
    if (!(file instanceof TFile)) {
      const path = issue.path;
      new Notice(t`File not found: ${path}`);
      return;
    }

    let changed = false;
    await this.app.vault.process(file, (raw) => {
      const result = applyQuickFixToDocument(raw, issue);
      changed = result.changed;
      return result.content;
    });
    const field = issue.field ?? t`field`;
    const fileName = file.basename;
    new Notice(changed ? t`Updated ''${field}'' in ${fileName}` : t`The field changed or no safe quick fix is available. Revalidate the note.`);
    await this.validateFileAndStore(file, "manual");
  }

  getCreateLinkLabel(issue: MdbaseIssue): string | null {
    return this.links.missingLinkLabel(issue, this.schemaCache);
  }

  async createMissingLink(issue: MdbaseIssue): Promise<void> {
    if (!await this.links.createMissingLink(issue)) return;
    const file = this.app.vault.getAbstractFileByPath(issue.path);
    if (file instanceof TFile) await this.validateFileAndStore(file, "manual");
  }

  async applyQuickFixes(issues: MdbaseIssue[]): Promise<{ changed: number; skipped: number }> {
    let changed = 0;
    let skipped = 0;
    const touched = new Map<string, TFile>();
    for (const issue of issues) {
      const file = this.app.vault.getAbstractFileByPath(issue.path);
      if (!(file instanceof TFile)) {
        skipped += 1;
        continue;
      }
      let applied = false;
      await this.app.vault.process(file, (raw) => {
        const result = applyQuickFixToDocument(raw, issue);
        applied = result.changed;
        return result.content;
      });
      if (applied) {
        changed += 1;
        touched.set(file.path, file);
      } else skipped += 1;
    }
    for (const file of touched.values()) await this.validateFileAndStore(file, "manual");
    return { changed, skipped };
  }

  async openFileByPath(path: string, field?: string): Promise<void> {
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) {
      new Notice(t`File not found: ${path}`);
      return;
    }

    const open = this.leafShowing(file.path);
    const leaf = open ?? this.app.workspace.getLeaf(!this.workspaceIsDocked());
    if (open) await this.app.workspace.revealLeaf(open);
    else await leaf.openFile(file);
    this.app.workspace.setActiveLeaf(leaf, { focus: true });
    if (field) await this.revealField(leaf, file, field);
  }

  /** A tab that already shows the file, so working through its issues doesn't pile up copies of it. */
  private leafShowing(path: string): WorkspaceLeaf | null {
    let found: WorkspaceLeaf | null = null;
    this.app.workspace.iterateAllLeaves((leaf) => {
      // Background tabs may not have loaded their view yet; their state still names the file.
      const state = leaf.getViewState();
      if (!found && ["markdown", "image", "pdf"].includes(state.type) && state.state?.file === path) found = leaf;
    });
    return found;
  }

  /** The workspace is beside the notes, so a note opens in the current tab, as it does from Obsidian's search. */
  private workspaceIsDocked(): boolean {
    const root = this.app.workspace.getActiveViewOfType(MdbaseWorkspaceView)?.leaf.getRoot();
    return root !== undefined && (root === this.app.workspace.leftSplit || root === this.app.workspace.rightSplit);
  }

  /**
   * Put the person on the property. Live Preview and Reading view show it in
   * Obsidian's Properties list, where a cursor in the hidden YAML can't be
   * seen; Source mode shows the YAML itself.
   */
  private async revealField(leaf: WorkspaceLeaf, file: TFile, fieldPath: string): Promise<void> {
    const view = leaf.view;
    if (!(view instanceof MarkdownView)) return;
    const key = getTopLevelFieldFromIssuePath(fieldPath);
    // The Properties list fills in shortly after the note opens.
    for (let attempt = 0; attempt < 10; attempt += 1) {
      if (focusProperty(view.contentEl, key, !Platform.isMobile)) return;
      await new Promise<void>((resolve) => window.setTimeout(resolve, 30));
      if (leaf.view !== view || view.file?.path !== file.path) return;
    }
    this.revealFrontmatterField(leaf, file, fieldPath);
  }

  private revealFrontmatterField(leaf: WorkspaceLeaf, file: TFile, fieldPath: string): void {
    if (!(leaf.view instanceof MarkdownView)) return;

    const view = leaf.view;
    if (!(view.file instanceof TFile) || view.file.path !== file.path) return;

    const editor = view.editor;
    const totalLines = editor.lineCount();
    if (totalLines < 3) return;

    const targetKey = getTopLevelFieldFromIssuePath(fieldPath);
    const matcher = new RegExp(`^\\s*${escapeRegExp(targetKey)}\\s*:`);

    if (editor.getLine(0).trim() !== "---") return;
    for (let line = 1; line < totalLines; line += 1) {
      const value = editor.getLine(line);
      if (value.trim() === "---") break;
      if (matcher.test(value)) {
        editor.setCursor({ line, ch: 0 });
        editor.scrollIntoView({ from: { line, ch: 0 }, to: { line, ch: 0 } }, true);
        return;
      }
    }
  }

  private async onRibbonClick(): Promise<void> {
    await this.openWorkspace();
  }

  /** The status bar shows sync only once this vault syncs; the note status shows types. */
  private updateStatusBar(): void {
    if (!this.statusBarEl) return;
    const summary = summarize(this.syncController.snapshot);
    if (!summary.syncing) {
      // Hidden keeps no earlier words: a stale "Synced" must not linger in the item.
      this.statusBarEl.hide();
      this.statusBarEl.empty();
      for (const name of ["aria-label", "title", "data-tone"]) this.statusBarEl.removeAttribute(name);
    } else {
      this.statusBarEl.show();
      // Icon plus words, like Obsidian's own sync item. The icon only changes
      // with the tone, so it isn't redrawn on every count update.
      if (this.statusBarEl.dataset.tone !== summary.tone || !this.statusBarEl.firstElementChild) {
        this.statusBarEl.empty();
        setIcon(this.statusBarEl.createSpan({ cls: "mdbase-status-bar-icon" }), STATUS_ICONS[summary.tone]);
        this.statusBarEl.createSpan({ cls: "mdbase-status-bar-label" });
      }
      this.statusBarEl.querySelector(".mdbase-status-bar-label")?.setText(summary.label);
      const detail = summary.detail;
      this.statusBarEl.setAttr("aria-label", t`${detail} Open mdbase sync.`);
      this.statusBarEl.setAttr("title", summary.detail);
      this.statusBarEl.setAttr("data-tone", summary.tone);
    }
    if (this.syncController.isLiveNote(this.app.workspace.getActiveViewOfType(MarkdownView))) {
      this.roomStatusEl ??= this.addStatusBarItem();
      this.roomStatusEl.setText(t`Live note`);
      this.roomStatusEl.show();
    } else this.roomStatusEl?.hide();
    if (this.noteStatusEl) void this.updateNoteStatus();
  }

  /** Type and issue count for the active note, beside the collection status. */
  private async updateNoteStatus(): Promise<void> {
    const version = ++this.noteStatusVersion;
    const file = this.app.workspace.getActiveFile();
    const loaded = file?.extension === "md" ? this.schemaCache ?? await this.getConfigAndTypes() : null;
    if (version !== this.noteStatusVersion) return;
    const types = file && loaded && !isExcluded(file.path, loaded.config)
      ? getTypesForFile(file.path, this.app.metadataCache.getFileCache(file)?.frontmatter ?? {}, loaded.config, loaded.types)
      : [];
    if (!file || !types.length) {
      this.noteStatusEl.hide();
      this.noteStatusEl.removeAttribute("data-path");
      return;
    }
    const issues = this.issueMap.get(file.path) ?? [];
    const errors = issues.filter((issue) => issue.severity === "error").length;
    const checked = this.validation.isChecked(file.path);
    const issueCount = issues.length;
    const fileName = file.basename;
    const typeNames = types.join(", ");
    this.noteStatusEl.setText(!checked ? t`${typeNames} · not checked` : issues.length
      ? t`${typeNames} · ${plural(issueCount, { one: "# issue", other: "# issues" })}` : t`${typeNames} · checked`);
    this.noteStatusEl.setAttr("data-state", !checked ? "unchecked" : errors ? "error" : issues.length ? "warning" : "valid");
    this.noteStatusEl.setAttr("data-path", file.path);
    const detail = issues.length
      ? t`${fileName}: ${plural(issueCount, { one: "# issue", other: "# issues" })}. Open issues for this note.`
      : t`${fileName} is a ${typeNames} note. Edit the type.`;
    this.noteStatusEl.setAttr("aria-label", detail);
    this.noteStatusEl.setAttr("title", detail);
    this.noteStatusEl.show();
  }

  private async openNoteStatusDestination(): Promise<void> {
    const path = this.noteStatusEl.getAttr("data-path");
    if (!path) return;
    if (this.issueMap.get(path)?.length) {
      const view = await this.openWorkspace("issues");
      view.showIssuesForPath(path);
      return;
    }
    const file = this.app.vault.getAbstractFileByPath(path);
    const loaded = await this.getConfigAndTypes();
    if (!(file instanceof TFile) || !loaded) return;
    const [typeName] = getTypesForFile(path, this.app.metadataCache.getFileCache(file)?.frontmatter ?? {}, loaded.config, loaded.types);
    const typeDef = typeName ? loaded.types.get(typeName) : undefined;
    if (!typeDef) return;
    const view = await this.openWorkspace("types");
    await view.editType(typeDef.filePath);
  }

  private markRecordChanged(path: string): void {
    this.validation.changed(path);
    // A yielded initial scan can already have read this path. Keep its change
    // even before the completed cache is installed, then reconcile it below.
    if (!this.recordCache && !this.recordLoadPromise) return;
    this.dirtyRecordPaths.add(normalizePath(path));
    this.recordList = null;
  }

  /**
   * Parsed frontmatter for every collection record. Built once, then refreshed
   * incrementally for files the vault reports as changed.
   */
  loadCollectionRecords(): Promise<CollectionRecord[]> {
    this.recordLoadPromise ??= this.readRecords().finally(() => {
      this.recordLoadPromise = null;
    });
    return this.recordLoadPromise;
  }

  private async readRecords(): Promise<CollectionRecord[]> {
    const epoch = this.recordCacheEpoch;
    const loaded = await this.getConfigAndTypes();
    if (!loaded) return [];
    const settingsKey = JSON.stringify(loaded.config.settings);
    if (!this.recordCache || settingsKey !== this.recordCacheSettings) {
      this.dirtyRecordPaths.clear();
      const records = await readCollectionRecords(this.app.vault, loaded.config);
      if (epoch !== this.recordCacheEpoch) return this.readRecords();
      this.recordCache = new Map(records.map((record) => [record.path, record]));
      this.recordCacheSettings = settingsKey;
      this.recordList = null;
    }
    const cache = this.recordCache;
    if (this.dirtyRecordPaths.size) {
      const paths = [...this.dirtyRecordPaths];
      this.dirtyRecordPaths.clear();
      for (const path of paths) {
        cache.delete(path);
        const file = this.app.vault.getAbstractFileByPath(path);
        if (!(file instanceof TFile) || file.extension !== "md" || isExcluded(path, loaded.config)) continue;
        const parsed = parseFrontmatter(await this.app.vault.cachedRead(file));
        if (!parsed.error) cache.set(path, { path, frontmatter: parsed.frontmatter });
      }
      this.recordList = null;
    }
    if (epoch !== this.recordCacheEpoch) return this.readRecords();
    this.recordList ??= [...cache.values()].sort((a, b) => a.path.localeCompare(b.path));
    return this.recordList;
  }

  private async openStatusDestination(): Promise<void> {
    await this.openWorkspace("sync");
  }

  async openIssuesView(): Promise<void> {
    await this.openWorkspace("issues");
  }

  async openWorkspace(destination: "types" | "sync" | "issues" = "sync"): Promise<MdbaseWorkspaceView> {
    const existing = this.app.workspace.getLeavesOfType(MDBASE_WORKSPACE_VIEW)[0];
    if (existing) {
      await this.app.workspace.revealLeaf(existing);
      const view = existing.view as MdbaseWorkspaceView;
      view.showDestination(destination);
      await view.refresh();
      return view;
    }
    const leaf = this.app.workspace.getLeaf(true);
    await leaf.setViewState({ type: MDBASE_WORKSPACE_VIEW, active: true, state: { destination } });
    await this.app.workspace.revealLeaf(leaf);
    return leaf.view as MdbaseWorkspaceView;
  }

  private refreshWorkspaceViews(forceReload = false): void {
    for (const leaf of this.app.workspace.getLeavesOfType(MDBASE_WORKSPACE_VIEW)) {
      // Plugin reload can briefly leave a leaf carrying the previous module's
      // view instance. Ignore that stale leaf until Obsidian replaces it.
      const view = leaf.view as unknown as Partial<MdbaseWorkspaceView>;
      if (typeof view.refresh === "function") void view.refresh(forceReload);
    }
  }

  private refreshIssueViews(): void {
    this.updateStatusBar();
    this.refreshWorkspaceViews();
  }

  private setFileIssues(path: string, issues: MdbaseIssue[]): void {
    if (issues.length === 0) {
      this.issueMap.delete(path);
    } else {
      this.issueMap.set(path, issues);
    }
    this.sortedIssuesCache = null;
    this.refreshIssueViews();
  }

  private clearFileIssues(path: string): void {
    if (!this.issueMap.has(path)) return;
    this.issueMap.delete(path);
    this.sortedIssuesCache = null;
    this.refreshIssueViews();
  }

  private moveFileIssues(oldPath: string, newPath: string): void {
    const current = this.issueMap.get(oldPath);
    if (!current) return;

    this.issueMap.delete(oldPath);
    this.issueMap.set(
      newPath,
      current.map((issue) => ({
        ...issue,
        path: newPath,
      })),
    );
    this.sortedIssuesCache = null;
    this.refreshIssueViews();
  }

  private clearPendingSaveValidation(path: string): void {
    this.saveValidations.cancel(path);
  }

  private scheduleSaveValidation(file: TFile): void {
    this.saveValidations.schedule(file.path, file);
  }

  private scheduleSchemaRefresh(): void {
    this.schemaRefreshes.schedule("schema", undefined);
  }

  private refreshSchemaNow(): void {
    this.schemaRefreshes.cancel("schema");
    this.invalidateSchemaCache();
    this.schemaViewRefreshes.schedule("views", undefined);
  }

  private isSchemaRelevantPath(path: string): boolean {
    const normalized = normalizePath(path);
    if (normalized === "mdbase.yaml") return true;

    for (const folder of this.schemaFolders) {
      if (normalized === folder || normalized.startsWith(`${folder}/`)) return true;
    }

    return false;
  }

  private rememberSchemaFolders(config: MdbaseConfig): void {
    this.schemaFolders.add(normalizePath(config.settings.types_folder));
    this.schemaFolders.add(normalizePath(config.settings.contracts_folder ?? "_contracts"));
  }

  invalidateSchemaCache(): void {
    this.validation.changed();
    this.schemaCache = null;
    this.schemaLoadPromise = null;
  }

  private async getConfigAndTypes(forceReload = false): Promise<LoadedSchema | null> {
    if (forceReload) {
      this.invalidateSchemaCache();
    }

    if (this.schemaCache) return this.schemaCache;
    if (this.schemaLoadPromise) return this.schemaLoadPromise;

    // Store the fenced promise itself: all coalesced callers must reject a
    // result invalidated while its asynchronous config/type reads were running.
    const loading: Promise<LoadedSchema | null> = Promise.resolve().then(async () => {
      try {
        const config = await loadMdbaseConfig(this.app.vault);
        // Record the folders before listing their files: a file created after
        // this point invalidates this load, and one created before it is listed.
        if (config) this.rememberSchemaFolders(config);
        const loaded = config ? {
          config,
          types: await loadTypeDefinitions(this.app.vault, config),
          contracts: await loadContractDefinitions(this.app.vault, config),
        } : null;
        if (this.schemaLoadPromise !== loading) return this.getConfigAndTypes();
        if (loaded) this.schemaCache = loaded;
        return loaded;
      } catch (error) {
        if (this.schemaLoadPromise !== loading) return this.getConfigAndTypes();
        throw error;
      }
    });
    this.schemaLoadPromise = loading;

    try {
      return await loading;
    } finally {
      if (this.schemaLoadPromise === loading) this.schemaLoadPromise = null;
    }
  }

  async requireConfigAndTypes(options: { background?: boolean; forceReload?: boolean } = {}): Promise<LoadedSchema | null> {
    const background = options.background ?? false;
    const loaded = await this.getConfigAndTypes(options.forceReload ?? false);
    if (!loaded) {
      if (!background) {
        // The command palette shows the translated command name.
        const command = t`Initialize collection`;
        new Notice(t`No mdbase.yaml found. Run 'mdbase: ${command}' first.`);
      }
      return null;
    }

    if (loaded.types.size === 0 && !background) {
      const typesFolder = loaded.config.settings.types_folder;
      new Notice(t`No types found in ${typesFolder}`);
    }

    return loaded;
  }

  /** Keep a note's panes on it when the desktop app moves its file (#360). */
  private followExternalMoves(): void {
    if (Platform.isMobile) return;
    const moves = new ExternalMoves({
      adapter: this.app.vault.adapter as unknown as WatchedAdapter,
      has: (path) => this.app.vault.getAbstractFileByPath(path) instanceof TFile,
      isOpen: (path) => this.app.workspace.getLeavesOfType("markdown").some((leaf) => (leaf.view as { file?: TFile | null }).file?.path === path),
      idAt: (path) => this.syncController.openNoteId(path),
      where: (id) => this.syncController.notePath(id),
    });
    if (moves.install()) this.register(() => moves.uninstall());
  }

  private registerVaultEvents(): void {
    this.registerEvent(this.app.vault.on("modify", (file) => {
      if (file instanceof TFile) this.onVaultModify(file);
    }));
    this.registerEvent(this.app.vault.on("rename", (file, oldPath) => {
      this.syncController.reportRename(file, oldPath);
      if (file instanceof TFile) this.onVaultRename(file, oldPath);
      else if (file instanceof TFolder) this.onVaultFolderChange(oldPath, file.path);
    }));
    this.registerEvent(this.app.vault.on("delete", (file) => {
      this.syncController.reportDelete(file);
      if (file instanceof TFile) this.onVaultDelete(file);
      else if (file instanceof TFolder) this.onVaultFolderChange(file.path);
    }));
    this.registerEvent(this.app.vault.on("create", (file) => {
      if (file instanceof TFile) this.onVaultCreate(file);
    }));
  }

  private onVaultFolderChange(...paths: string[]): void {
    // A folder event need not be accompanied by child-file events. The old
    // descendant paths are no longer a valid incremental record/schema cache.
    // An older in-flight read must not reinstall those invalidated paths.
    this.recordCacheEpoch++;
    this.recordCache = null;
    this.recordList = null;
    this.dirtyRecordPaths.clear();
    this.refreshSchemaNow();
  }

  private onVaultModify(file: TFile): void {
    this.markRecordChanged(file.path);
    if (this.isSchemaRelevantPath(file.path)) {
      this.scheduleSchemaRefresh();
    }

    if (!this.settings.validateOnSave) return;
    if (file.extension !== "md") return;
    this.scheduleSaveValidation(file);
  }

  private onVaultRename(file: TFile, oldPath: string): void {
    this.markRecordChanged(oldPath);
    this.markRecordChanged(file.path);
    if (this.isSchemaRelevantPath(oldPath) || this.isSchemaRelevantPath(file.path)) {
      this.refreshSchemaNow();
    }

    if (file.extension !== "md") return;

    this.clearPendingSaveValidation(oldPath);
    this.moveFileIssues(oldPath, file.path);

    if (this.settings.validateOnSave) {
      this.scheduleSaveValidation(file);
    }
  }

  private onVaultDelete(file: TFile): void {
    this.markRecordChanged(file.path);
    if (this.isSchemaRelevantPath(file.path)) {
      this.refreshSchemaNow();
    }

    if (file.extension !== "md") return;
    this.clearPendingSaveValidation(file.path);
    this.clearFileIssues(file.path);
  }

  private onVaultCreate(file: TFile): void {
    this.markRecordChanged(file.path);
    if (this.isSchemaRelevantPath(file.path)) {
      this.refreshSchemaNow();
    }
  }

  async validateFileAndStore(
    file: TFile,
    reason: "save" | "open" | "manual",
    isCurrent: () => boolean = () => true,
  ): Promise<MdbaseIssue[]> {
    const loaded = await this.requireConfigAndTypes({ background: reason !== "manual" });
    if (!isCurrent()) return [];
    if (!loaded) {
      if (reason !== "manual") {
        this.clearFileIssues(file.path);
      }
      return [];
    }

    const revision = this.validation.revision;
    const issues = await validateFile(this.app.vault, file, loaded.config, loaded.types);
    if (!isCurrent() || revision !== this.validation.revision) return issues;
    this.validation.markChecked(file.path);
    this.setFileIssues(file.path, issues);

    if (reason === "save" && this.settings.showNoticeOnSave && issues.length > 0) {
      const issueCount = issues.length;
      const fileName = file.basename;
      new Notice(t`mdbase: ${plural(issueCount, { one: "# issue", other: "# issues" })} in ${fileName}`);
    }

    return issues;
  }

  async runCollectionValidation(showSummary: boolean): Promise<void> {
    if (this.validationAbort) return;
    const loaded = await this.requireConfigAndTypes({ background: false });
    if (!loaded || this.validationAbort) return;
    const abort = new AbortController();
    this.validationAbort = abort;
    this.validation.cancelled = false;
    const revision = this.validation.revision;
    const nextMap = new Map<string, MdbaseIssue[]>();
    try {
      const issues = await validateCollection(this.app.vault, loaded.config, loaded.types, {
        signal: abort.signal,
        onProgress: (progress) => {
          this.validation.progress = progress;
          if (progress.completed === 0) {
            // Do not wait for the type workbench's record scan before exposing Stop.
            for (const leaf of this.app.workspace.getLeavesOfType(MDBASE_WORKSPACE_VIEW)) (leaf.view as MdbaseWorkspaceView).refreshValidationControls();
          }
          else if (progress.completed % 25 === 0 || progress.phase === "uniqueness") {
            for (const leaf of this.app.workspace.getLeavesOfType(MDBASE_WORKSPACE_VIEW)) (leaf.view as MdbaseWorkspaceView).updateValidationProgress();
          }
        },
        onFile: (file, fileIssues) => {
          if (revision !== this.validation.revision) return;
          this.validation.markChecked(file.path);
          nextMap.set(file.path, fileIssues);
          if (fileIssues.length) this.issueMap.set(file.path, fileIssues);
          else this.issueMap.delete(file.path);
          this.sortedIssuesCache = null;
        },
      });
      if (revision !== this.validation.revision) {
        new Notice(t`Files changed during validation. Validate again for a complete result.`);
        return;
      }
      nextMap.clear();
      for (const issue of issues) nextMap.set(issue.path, [...(nextMap.get(issue.path) ?? []), issue]);
      this.issueMap = nextMap;
      this.validation.lastCompletedAt = new Date().toISOString();
      this.validation.completedRevision = revision;
      if (showSummary) {
        const issueCount = issues.length;
        new Notice(issues.length ? t`Collection validation: ${plural(issueCount, { one: "# issue", other: "# issues" })}` : t`Collection validation passed with no issues.`);
        if (issues.length) await this.openIssuesView();
      }
    } catch (error) {
      this.validation.cancelled = true;
      // A stopped scan must not erase unchecked files' existing diagnostics.
      if (revision === this.validation.revision) for (const [path, issues] of nextMap) {
        if (issues.length) this.issueMap.set(path, issues);
        else this.issueMap.delete(path);
      }
      const errorMessage = String(error);
      new Notice(abort.signal.aborted ? t`Validation stopped. Results are incomplete.` : t`Validation could not finish: ${errorMessage}. Results are incomplete.`);
    } finally {
      this.validation.progress = null;
      this.validationAbort = null;
      this.sortedIssuesCache = null;
      for (const leaf of this.app.workspace.getLeavesOfType(MDBASE_WORKSPACE_VIEW)) (leaf.view as MdbaseWorkspaceView).refreshValidationControls();
      this.refreshIssueViews();
    }
  }

  private async ensureFolderExists(folderPath: string): Promise<void> {
    const normalized = normalizePath(folderPath).replace(/\/+$/, "");
    if (!normalized) return;

    const parts = normalized.split("/");
    let current = "";
    for (const part of parts) {
      current = current ? `${current}/${part}` : part;
      if (!(await this.app.vault.adapter.exists(current))) {
        await this.app.vault.createFolder(current);
      }
    }
  }

  private async writeTypeDefinition(
    config: MdbaseConfig,
    model: TypeEditorModel,
    existingFile: TFile | null,
    expectedSourceRevision?: string,
  ): Promise<{ path: string; sourceRevision: string }> {
    const typeName = model.name.trim();
    if (!typeName) {
      throw new Error(t`Type name is required.`);
    }

    if (!config.spec_version.startsWith("0.3.") || model.specProfile !== "v0.3") {
      throw new Error(t`mdbase v0.2 type definitions are read-only. Migrate the collection first.`);
    }
    const frontmatter = frontmatterFromTypeModel(model);
    const body = model.body.trim() || `# ${typeName}\n\nType definition for ${typeName}.`;
    const content = `${formatMarkdown(frontmatter, body)}\n`;

    const typesFolder = normalizePath(config.settings.types_folder);
    const defaultTargetPath = normalizePath(`${typesFolder}/${typeName}.md`);

    if (!existingFile) {
      await this.ensureFolderExists(typesFolder);

      if (await this.app.vault.adapter.exists(defaultTargetPath)) {
        throw new Error(t`Type already exists: ${defaultTargetPath}`);
      }

      const created = await this.app.vault.create(defaultTargetPath, content);
      this.invalidateSchemaCache();
      return { path: created.path, sourceRevision: sourceRevision(content) };
    }

    const originalPath = existingFile.path;
    const originalContent = await this.app.vault.cachedRead(existingFile);
    if (expectedSourceRevision && sourceRevision(originalContent) !== expectedSourceRevision) {
      throw new Error(
        t`The source changed after this draft was opened: ${originalPath}. Reopen the type and review both versions before saving.`,
      );
    }
    const slashIndex = existingFile.path.lastIndexOf("/");
    const parentFolder = slashIndex >= 0 ? existingFile.path.slice(0, slashIndex) : "";
    const renamedPath = normalizePath(`${parentFolder ? `${parentFolder}/` : ""}${typeName}.md`);
    const targetPath = renamedPath || defaultTargetPath;

    if (targetPath !== existingFile.path && (await this.app.vault.adapter.exists(targetPath))) {
      throw new Error(t`Cannot rename type file to ${targetPath}; file already exists.`);
    }

    let renamed = false;
    try {
      if (targetPath !== existingFile.path) {
        await this.app.fileManager.renameFile(existingFile, targetPath);
        renamed = true;
      }

      const updatedFile = this.app.vault.getAbstractFileByPath(targetPath);
      if (!(updatedFile instanceof TFile)) {
        throw new Error(t`Unable to access updated type file: ${targetPath}`);
      }

      await this.app.vault.modify(updatedFile, content);
      this.invalidateSchemaCache();
      return { path: updatedFile.path, sourceRevision: sourceRevision(content) };
    } catch (error) {
      try {
        const current = this.app.vault.getAbstractFileByPath(renamed ? targetPath : originalPath);
        if (current instanceof TFile) {
          await this.app.vault.modify(current, originalContent);
          if (renamed) await this.app.fileManager.renameFile(current, originalPath);
        }
      } catch (rollbackError) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        const recoveryMessage = rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
        throw new Error(
          t`Saving the type failed and automatic recovery also failed. Review ''${originalPath}'' and ''${targetPath}''. ${errorMessage}; recovery: ${recoveryMessage}`,
        );
      }
      throw error;
    }
  }
}
