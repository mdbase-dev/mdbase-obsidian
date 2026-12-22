import { plural, t } from "@lingui/core/macro";
import { BulkFixConfirmationModal } from "../modals";
import { formatNumber } from "../i18n/runtime";
import { setIcon } from "obsidian";
import type { MdbaseIssue } from "../mdbaseCore";
import { groupIssuesByRule, issueRuleLabel } from "../issuePresentation";
import { issueTypeNames } from "../typeImpact";
import type { WorkspaceContext } from "./shared";

export class IssuesPane {
  private issueQuery = "";
  private issueSeverity: "all" | "error" | "warn" = "all";
  private issueLimit = 250;
  private issueGroupBy: "file" | "rule" = "file";
  constructor(private readonly ctx: WorkspaceContext) {}

  getState(): Record<string, unknown> {
    return { issueQuery: this.issueQuery, issueSeverity: this.issueSeverity, issueGroupBy: this.issueGroupBy };
  }

  setState(state: Record<string, unknown>): void {
    if (typeof state.issueQuery === "string") this.issueQuery = state.issueQuery.slice(0, 2000);
    if (["all", "error", "warn"].includes(String(state.issueSeverity))) this.issueSeverity = state.issueSeverity as typeof this.issueSeverity;
    if (state.issueGroupBy === "rule" || state.issueGroupBy === "file") this.issueGroupBy = state.issueGroupBy;
  }

  updateValidationProgress(): void {
    const summary = this.ctx.containerEl.querySelector<HTMLElement>("[data-validation-summary]");
    if (summary) summary.textContent = this.ctx.host.getValidationSummary();
  }

  /** Narrow the list to one note. */
  filterToPath(path: string): void {
    this.issueQuery = path;
    this.issueLimit = 250;
  }

  render(container: HTMLElement): void {
    const document = container.createDiv({ cls: "mdbase-issues-document" });
    const allIssues = this.ctx.host.getIssues();
    const allFiles = new Set(allIssues.map((issue) => issue.path)).size;
    const issueCount = allIssues.length;
    const header = document.createDiv({ cls: "mdbase-document-header" });
    const heading = header.createDiv();
    const validationSummary = this.ctx.host.getValidationSummary();
    heading.createEl("h2", { text: allIssues.length
      ? t`${plural(issueCount, { one: "# issue", other: "# issues" })} · ${plural(allFiles, { one: "# file", other: "# files" })}`
      : this.ctx.host.isValidationUntouched() ? t`Validation` : t`No known issues`,
    });
    const freshness = heading.createDiv({ cls: "mdbase-muted", text: validationSummary });
    freshness.setAttr("role", "status");
    freshness.setAttr("data-validation-summary", "true");
    if (this.ctx.host.isValidating()) {
      const cancel = header.createEl("button", { text: t`Stop validation` });
      cancel.onclick = () => this.ctx.host.cancelValidation();
    }
    const refresh = header.createEl("button", { text: t`Validate` });
    refresh.disabled = this.ctx.busy || this.ctx.host.isValidating();
    refresh.onclick = () => void this.ctx.perform(async () => {
      await this.ctx.host.validateCollection();
      this.ctx.render();
    });
    if (!allIssues.length) return;
    const controls = document.createDiv({ cls: "mdbase-issue-controls" });
    const severity = controls.createEl("select", { cls: "dropdown" });
    severity.setAttr("aria-label", t`Issue severity`);
    severity.createEl("option", { value: "all", text: t`All severities` });
    severity.createEl("option", { value: "error", text: t`Errors` });
    severity.createEl("option", { value: "warn", text: t`Warnings` });
    severity.value = this.issueSeverity;
    severity.onchange = () => {
      this.issueSeverity = severity.value === "error" || severity.value === "warn" ? severity.value : "all";
      this.issueLimit = 250;
      this.ctx.render();
    };
    const groupBy = controls.createEl("select", { cls: "dropdown" });
    groupBy.setAttr("aria-label", t`Group issues`);
    groupBy.createEl("option", { value: "file", text: t`By file` });
    groupBy.createEl("option", { value: "rule", text: t`By rule` });
    groupBy.value = this.issueGroupBy;
    groupBy.onchange = () => {
      this.issueGroupBy = groupBy.value === "rule" ? "rule" : "file";
      this.ctx.render();
    };
    // Obsidian's own search field markup, so it gets the magnifier and clear button.
    const searchBox = controls.createDiv({ cls: "search-input-container mdbase-issue-search" });
    const query = searchBox.createEl("input", { type: "search" });
    query.setAttr("data-focus-key", "issue-search");
    query.placeholder = t`Filter issues`;
    query.value = this.issueQuery;
    query.oninput = () => {
      this.issueQuery = query.value;
      this.issueLimit = 250;
      this.ctx.render();
      const next = this.ctx.containerEl.querySelector<HTMLInputElement>(".mdbase-issue-controls input[type='search']");
      next?.focus();
      next?.setSelectionRange(next.value.length, next.value.length);
    };
    const clear = searchBox.createDiv({ cls: "search-input-clear-button" });
    clear.setAttr("aria-label", t`Clear filter`);
    clear.onclick = () => {
      query.value = "";
      query.dispatchEvent(new Event("input"));
    };
    const normalizedQuery = this.issueQuery.trim().toLowerCase();
    const filtered = allIssues.filter((issue) => {
      if (this.issueSeverity !== "all" && issue.severity !== this.issueSeverity) return false;
      if (!normalizedQuery) return true;
      return `${issue.path} ${issue.code} ${issue.type ?? ""} ${issue.field ?? ""} ${issue.message}`.toLowerCase().includes(normalizedQuery);
    });
    const filteredFiles = new Set(filtered.map((issue) => issue.path)).size;
    if (filtered.length !== allIssues.length || filtered.length > this.issueLimit) {
      const shown = formatNumber(Math.min(filtered.length, this.issueLimit));
      const filteredCount = filtered.length;
      document.createDiv({ cls: "search-results-info mdbase-issues-summary", text:
        t`${shown} of ${plural(filteredCount, { one: "# issue", other: "# issues" })} · ${plural(filteredFiles, { one: "# file", other: "# files" })}`,
      });
    }
    if (!filtered.length) {
      document.createDiv({ cls: "mdbase-empty-state", text: t`No issues match these filters.` });
      return;
    }
    const issues = filtered.slice(0, this.issueLimit);
    if (this.issueGroupBy === "rule") this.renderIssuesByRule(document, issues);
    else this.renderIssuesByFile(document, issues);
    if (filtered.length > issues.length) {
      const remaining = Math.min(250, filtered.length - issues.length);
      const load = document.createEl("button", {
        cls: "mdbase-load-more",
        text: t`Load ${remaining} more`,
      });
      load.onclick = () => {
        this.issueLimit += 250;
        this.ctx.render();
      };
    }
  }

  private renderIssuesByFile(document: HTMLElement, issues: MdbaseIssue[]): void {
    const groups = new Map<string, MdbaseIssue[]>();
    for (const issue of issues) groups.set(issue.path, [...(groups.get(issue.path) ?? []), issue]);
    for (const [path, fileIssues] of groups) {
      const { group, header, name, flair } = this.resultGroup(document);
      header.addClass("is-clickable");
      header.setAttr("role", "button");
      header.tabIndex = 0;
      header.setAttr("title", t`Open ${path}`);
      setIcon(name.createSpan({ cls: "mdbase-issue-file-icon" }), "file-text");
      noteLabel(name, path);
      const open = () => void this.ctx.host.openFileByPath(path);
      header.onclick = open;
      header.onkeydown = (event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); open(); } };
      const issueCount = fileIssues.length;
      flair.createSpan({ cls: "tree-item-flair mdbase-issue-file-count", text: formatNumber(issueCount) })
        .setAttr("aria-label", plural(issueCount, { one: "# issue", other: "# issues" }));
      const matches = group.createDiv({ cls: "search-result-file-matches" });
      for (const issue of fileIssues) {
        const row = this.issueRow(matches, issue);
        severityIcon(row, issue.severity);
        const place = row.createEl("button", { cls: "mdbase-link-button mdbase-issue-place" });
        place.setText(issue.field ?? (issue.severity === "warn" ? t`Warning` : t`Error`));
        row.createDiv({ cls: "mdbase-issue-message", text: issue.message });
        this.renderFixes(row, issue);
        this.renderEditRuleButton(row, issue);
      }
    }
  }

  /** Issues from the same rule together, so one schema decision or bulk fix covers them all. */
  private renderIssuesByRule(document: HTMLElement, issues: MdbaseIssue[]): void {
    for (const rule of groupIssuesByRule(issues)) {
      const first = rule.issues[0];
      const { group, header, name: title, flair } = this.resultGroup(document);
      title.addClass("mdbase-issue-rule-title");
      severityIcon(title, first.severity);
      title.createSpan({ cls: "mdbase-issue-rule-name", text: issueRuleLabel(first) });
      const files = new Set(rule.issues.map((issue) => issue.path)).size;
      const actions = flair.createDiv({ cls: "mdbase-issue-row-actions" });
      flair.createSpan({ cls: "tree-item-flair mdbase-issue-file-count", text: formatNumber(files) })
        .setAttr("aria-label", plural(files, { one: "# note", other: "# notes" }));
      this.renderEditRuleButton(actions, first);
      const fixLabel = this.ctx.host.getQuickFixLabel(first);
      const fixable = fixLabel ? rule.issues.filter((issue) => issue.code === first.code && this.ctx.host.getQuickFixLabel(issue) !== null) : [];
      const fixableNotes = new Set(fixable.map((issue) => issue.path)).size;
      if (fixLabel && fixableNotes > 1) {
        header.addClass("has-bulk-fix");
        const bulk = actions.createEl("button", { text: t`${fixLabel} · ${plural(fixableNotes, { one: "# note", other: "# notes" })}` });
        bulk.disabled = this.ctx.busy;
        bulk.onclick = () => void this.applyBulkQuickFix(fixLabel, fixable);
      }
      // The same problem in every note is said once, above them.
      const shared = rule.issues.every((issue) => issue.message === first.message);
      if (shared) group.createDiv({ cls: "mdbase-issue-rule-message", text: first.message });
      const matches = group.createDiv({ cls: "search-result-file-matches" });
      for (const issue of rule.issues) {
        const row = this.issueRow(matches, issue);
        row.addClass(shared ? "is-note" : "is-note-with-message");
        noteLabel(row.createEl("button", { cls: "mdbase-link-button mdbase-issue-place" }), issue.path);
        if (!shared) row.createDiv({ cls: "mdbase-issue-message", text: issue.message });
        this.renderFixes(row, issue);
      }
    }
  }

  /** One group, as Obsidian's search shows a file and its matches. */
  private resultGroup(document: HTMLElement): { group: HTMLElement; header: HTMLElement; name: HTMLElement; flair: HTMLElement } {
    const group = document.createDiv({ cls: "tree-item search-result mdbase-issue-group" });
    const header = group.createDiv({ cls: "tree-item-self search-result-file-title mdbase-issue-group-header" });
    const name = header.createDiv({ cls: "tree-item-inner" });
    const flair = header.createDiv({ cls: "tree-item-flair-outer" });
    return { group, header, name, flair };
  }

  /** A row that opens its note at the problem, wherever it is clicked. */
  private issueRow(matches: HTMLElement, issue: MdbaseIssue): HTMLElement {
    const row = matches.createDiv({ cls: "search-result-file-match mdbase-issue-row" });
    row.setAttr("data-severity", issue.severity);
    const technical = typeof issue.details?.technical_message === "string" ? issue.details.technical_message : "";
    row.setAttr("title", technical ? `${issue.code}: ${technical}` : issue.code);
    row.onclick = (event) => {
      if ((event.target as HTMLElement).closest("button:not(.mdbase-issue-place)")) return;
      // Selecting the message to copy it isn't asking to leave.
      const selection = row.ownerDocument.getSelection();
      if (selection && !selection.isCollapsed && row.contains(selection.anchorNode)) return;
      void this.ctx.host.openFileByPath(issue.path, issue.field);
    };
    return row;
  }

  private renderFixes(row: HTMLElement, issue: MdbaseIssue): void {
    const actions = row.createDiv({ cls: "mdbase-issue-row-actions" });
    const quickFixLabel = this.ctx.host.getQuickFixLabel(issue);
    if (quickFixLabel) {
      const fix = actions.createEl("button", { text: quickFixLabel });
      fix.disabled = this.ctx.busy;
      fix.onclick = () => void this.ctx.perform(async () => {
        await this.ctx.host.applyQuickFix(issue);
      });
    }
    const createLabel = this.ctx.host.getCreateLinkLabel(issue);
    if (createLabel) {
      const create = actions.createEl("button", { text: createLabel });
      create.disabled = this.ctx.busy;
      create.onclick = () => void this.ctx.perform(async () => {
        await this.ctx.host.createMissingLink(issue);
      });
    }
  }

  /** Jump from an issue to the type field whose rule produced it. */
  private renderEditRuleButton(container: HTMLElement, issue: MdbaseIssue): void {
    const typeName = issueTypeNames(issue, this.ctx.recordTypes())[0];
    const typeDef = typeName ? this.ctx.schema?.types.get(typeName) : undefined;
    if (!typeDef) return;
    const { field } = issue;
    const typeNameLabel = typeDef.name;
    const edit = this.ctx.iconButton(
      container,
      "pencil",
      field ? t`Edit ${field} in ${typeNameLabel}` : t`Edit type ${typeNameLabel}`,
      `edit-${issue.path}-${typeNameLabel}-${field ?? ""}`,
    );
    edit.addClass("mdbase-issue-edit-rule");
    edit.onclick = () => void this.ctx.openTypeField(typeDef.filePath, issue.field);
  }

  private async applyBulkQuickFix(label: string, issues: MdbaseIssue[]): Promise<void> {
    const notes = new Set(issues.map((issue) => issue.path)).size;
    const confirmed = await new BulkFixConfirmationModal(this.ctx.app).confirm(label, issues);
    if (!confirmed) return;
    await this.ctx.perform(async () => {
      const result = await this.ctx.host.applyQuickFixes(issues);
      const { changed, skipped } = result;
      this.ctx.message = skipped
        ? t`${label}: updated ${changed} of ${plural(notes, { one: "# note", other: "# notes" })}. ${plural(skipped, { one: "# note changed since validation and was left as it is.", other: "# notes changed since validation and were left as they are." })}`
        : t`${label}: updated ${plural(changed, { one: "# note", other: "# notes" })}.`;
    });
  }

}

/** The same shapes and colours the type list uses for its counts. */
function severityIcon(container: HTMLElement, severity: MdbaseIssue["severity"]): void {
  const icon = container.createSpan({ cls: "mdbase-issue-severity" });
  icon.setAttr("data-severity", severity);
  setIcon(icon, severity === "warn" ? "alert-triangle" : "alert-circle");
}

/** A note by name, then its folder, so a deep path never hides which note it is. */
function noteLabel(container: HTMLElement, path: string): void {
  const slash = path.lastIndexOf("/");
  container.createSpan({ cls: "mdbase-issue-note-name", text: path.slice(slash + 1).replace(/\.md$/i, "") });
  if (slash > 0) container.createSpan({ cls: "mdbase-issue-note-folder", text: path.slice(0, slash) });
}
