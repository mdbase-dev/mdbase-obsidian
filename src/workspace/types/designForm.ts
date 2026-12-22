import { plural, t } from "@lingui/core/macro";
import type { MdbaseTypeDef } from "../../mdbaseCore";
import type { TypeEditorField, TypeEditorModel } from "../../typeEditorTypes";
import { describeTypeChanges, type TypeDraftDiagnostic } from "../../typeDraft";
import { describePathGlob } from "../../fieldSummary";
import { inputRow, type WorkspaceContext } from "../shared";
import { renderContractEditor } from "./contractEditor";
import type { FieldEditor } from "./fieldEditor";
import type { TypeImpact } from "./impact";
import { typesDisclosure } from "./disclosure";

/** What the design form reads from the Types pane. */
export interface DesignFormEnv {
  ctx: WorkspaceContext;
  fields: FieldEditor;
  impact: TypeImpact;
  typeEntries(): MdbaseTypeDef[];
  dirty(): boolean;
  /** The saved type, or null for a new one. */
  originalModel(): TypeEditorModel | null;
  markDirty(render?: boolean): void;
  /** The draft's errors and warnings, as the save bar counts them. */
  diagnostics(model: TypeEditorModel): TypeDraftDiagnostic[];
  /** Expand a field, scroll to it and focus it. */
  openField(field: TypeEditorField): void;
  /** The Name box lost focus. */
  onNameBlur(): void;
}

/**
 * The Design tab of the type editor: name and description, fields, matching,
 * options, applications, and a review of the unsaved changes.
 */
export function renderDesignForm(container: HTMLElement, model: TypeEditorModel, readOnly: boolean, env: DesignFormEnv): void {
  const { ctx, impact } = env;
  const diagnostics = env.diagnostics(model);
  const identity = container.createEl("section", { cls: "mdbase-editor-section" });
  identity.id = "mdbase-section-identity";
  const name = inputRow(identity, t({ message: "Name", context: "type property label" }), model.name, (value) => {
    model.name = value;
    env.markDirty();
  }, { focusKey: "name" });
  name.disabled = readOnly;
  const nameError = name.parentElement?.createDiv({ cls: "mdbase-constraint-error mdbase-name-error" });
  nameError?.setAttr("aria-live", "polite");
  const nameRequired = () => {
    if (nameError) nameError.textContent = name.value.trim() ? "" : t`Give the type a name.`;
  };
  if (diagnostics.some((diagnostic) => diagnostic.code === "type_name_required")) nameRequired();
  name.addEventListener("input", () => { if (name.value.trim() && nameError) nameError.textContent = ""; });
  name.addEventListener("blur", () => {
    // Re-renders replace the box; only a real move of focus counts.
    if (!name.isConnected || readOnly) return;
    env.onNameBlur();
    nameRequired();
  });
  const description = inputRow(identity, t`Description`, model.description, (value) => {
    model.description = value;
    env.markDirty();
  }, { focusKey: "description", multiline: true });
  description.disabled = readOnly;
  const options = typesDisclosure(ctx, container, "type-options", t`Options`);
  const displayRow = options.createDiv({ cls: "mdbase-form-row" });
  const displayLabel = displayRow.createEl("label", { text: t`Display field` });
  const display = displayRow.createEl("select");
  displayLabel.htmlFor = display.id = "mdbase-display-field";
  display.createEl("option", { value: "", text: t`Use the file name` });
  for (const field of model.fields) {
    display.createEl("option", { value: field.name, text: field.name || t`Unnamed field` });
  }
  if (model.displayNameKey && !model.fields.some((field) => field.name === model.displayNameKey)) {
    const displayField = model.displayNameKey;
    display.createEl("option", { value: displayField, text: t`${displayField} · missing` });
  }
  display.value = model.displayNameKey;
  display.onchange = () => {
    model.displayNameKey = display.value;
    env.markDirty();
  };
  display.disabled = readOnly;
  const strictRow = options.createEl("label", { cls: "mdbase-checkbox-row" });
  const strict = strictRow.createEl("input", { type: "checkbox" });
  strict.checked = model.strictMode === true;
  strict.disabled = readOnly;
  strict.onchange = () => {
    model.strictMode = strict.checked;
    env.markDirty();
  };
  strictRow.createSpan({ text: t`Reject undeclared fields` });

  const membership = typesDisclosure(ctx, container, "type-matching", impact.matchingLabel());
  membership.id = "mdbase-section-membership";
  impact.fillMatchPreview(membership.createDiv({ cls: "mdbase-match-preview" }));
  // The pattern stays editable as written; plain words lead where they can be worked out.
  const globMeaning = (value: string) => value.trim()
    ? describePathGlob(value) ?? t`Notes whose path matches this pattern`
    : t`Any folder`;
  const glob = inputRow(membership, t`Path`, model.matchPathGlob, (value) => {
    model.matchPathGlob = value;
    globHint.textContent = globMeaning(value);
    env.markDirty();
  }, { focusKey: "path", description: globMeaning(model.matchPathGlob), placeholder: "Projects/**/*.md" });
  const globHint = glob.parentElement?.querySelector<HTMLElement>(".mdbase-form-description") ?? glob;
  glob.disabled = readOnly;
  const present = inputRow(membership, t`Has fields`, model.matchFieldsPresent, (value) => {
    model.matchFieldsPresent = value;
    env.markDirty();
  }, { focusKey: "has-fields", description: t`Property names, separated by commas.` });
  present.disabled = readOnly;
  const where = inputRow(membership, t`Field values`, model.matchWhere, (value) => {
    model.matchWhere = value;
    env.markDirty();
  }, {
    focusKey: "field-values",
    multiline: true,
    description: t`Conditions written in YAML.`,
    placeholder: "tags:\n  contains: task",
  });
  where.disabled = readOnly;

  env.fields.renderSection(container, model, readOnly);

  // Keep the common editing surface (name, description, fields) first.
  if (membership.parentElement) container.appendChild(membership.parentElement);
  if (options.parentElement) container.appendChild(options.parentElement);
  const placement = options;
  const path = inputRow(placement, t`New note location`, model.pathPattern, (value) => {
    model.pathPattern = value;
    env.markDirty();
  }, { focusKey: "new-note-location", placeholder: "Notes/{title}.md" });
  path.disabled = readOnly;

  renderContractEditor(ctx, container, model, readOnly, (render) => env.markDirty(render));

  if (!env.dirty() && !diagnostics.length) return;
  const review = typesDisclosure(ctx, container, "type-review", t`Changes`, diagnostics.some((item) => item.severity === "error"));
  review.id = "mdbase-section-review";
  if (env.dirty()) impact.fillImpact(review.createDiv({ cls: "mdbase-impact" }));
  if (diagnostics.length) {
    const diagnosticSummary = review.createDiv({ cls: "mdbase-diagnostic-summary" });
    const errors = diagnostics.filter((diagnostic) => diagnostic.severity === "error").length;
    const warnings = diagnostics.length - errors;
    diagnosticSummary.createEl("strong", {
      text: [
        errors ? plural(errors, { one: "# error", other: "# errors" }) : "",
        warnings ? plural(warnings, { one: "# warning", other: "# warnings" }) : "",
      ].filter(Boolean).join(" · "),
    });
    for (const diagnostic of diagnostics.slice(0, 12)) {
      const item = diagnosticSummary.createDiv({ cls: "mdbase-diagnostic-item" });
      item.setAttr("data-severity", diagnostic.severity);
      const field = model.fields[diagnostic.fieldIndex ?? -1];
      if (field) {
        const open = item.createEl("button", { cls: "mdbase-link-button mdbase-diagnostic-place", text: diagnosticPlace(diagnostic) });
        open.onclick = () => env.openField(field);
      } else item.createDiv({ cls: "mdbase-diagnostic-place", text: diagnosticPlace(diagnostic) });
      item.createSpan({ text: diagnostic.message });
    }
  }
  if (env.dirty()) {
    const list = review.createEl("ul");
    for (const change of describeTypeChanges(env.originalModel(), model)) {
      const item = list.createEl("li", { text: change.summary });
      item.setAttr("data-risk", change.risk);
    }
  }
}

/** Where a problem is, in the form's own words. */
function diagnosticPlace(diagnostic: TypeDraftDiagnostic): string {
  if (diagnostic.code === "field_name_required" && diagnostic.path === "fields.unnamed") return t`Unnamed field`;
  if (diagnostic.path === "type") return t({ message: "Type", context: "YAML problem location" });
  if (diagnostic.path === "identity.displayNameKey") return t`Display field`;
  return diagnostic.path.replace(/^(?:fields|applications)\./, "");
}
