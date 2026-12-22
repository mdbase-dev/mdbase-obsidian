import assert from "node:assert/strict";
import test from "node:test";
import { createDefaultTypeModel } from "../src/typeModel";
import {
  describeTypeChanges,
  sourceRevision,
  typeModelsEqual,
  validateTypeDraft,
} from "../src/typeDraft";
import { activateLanguage } from "../src/i18n/runtime";

test("type draft revisions are stable and distinguish source changes", () => {
  assert.equal(sourceRevision("hello"), sourceRevision("hello"));
  assert.notEqual(sourceRevision("hello"), sourceRevision("hello\n"));
});

test("type draft validation reports actionable field and identity errors", () => {
  const model = createDefaultTypeModel();
  model.name = "task";
  model.displayNameKey = "missing";
  model.fields.push({ name: "", definition: { type: "list" } });
  model.fields.push({ name: "status", definition: { type: "enum", values: [] } });
  const diagnostics = validateTypeDraft(model, { knownTypes: ["task"] });
  assert.ok(diagnostics.some((diagnostic) => diagnostic.code === "display_field_missing"));
  assert.ok(diagnostics.some((diagnostic) => diagnostic.code === "field_name_required"));
  assert.ok(diagnostics.some((diagnostic) => diagnostic.code === "list_items_missing"));
  assert.ok(diagnostics.some((diagnostic) => diagnostic.code === "enum_without_values"));
});

test("a missing field name is one error at its field, and the change list still names the field", () => {
  const original = createDefaultTypeModel();
  original.name = "task";
  const model = structuredClone(original);
  model.fields.push({ name: "", definition: { type: "string" } });
  const errors = validateTypeDraft(model, { knownTypes: ["task"] }).filter((diagnostic) => diagnostic.severity === "error");
  assert.deepEqual(errors.map((diagnostic) => [diagnostic.code, diagnostic.fieldIndex]), [["field_name_required", model.fields.length - 1]]);
  assert.ok(describeTypeChanges(original, model).some((change) => /Unnamed field/.test(change.summary)));
});

test("type draft changes identify high-impact schema edits", () => {
  const original = createDefaultTypeModel();
  original.name = "task";
  const current = structuredClone(original);
  current.name = "work-item";
  current.fields[0].definition.type = "integer";
  current.matchPathGlob = "Tasks/**/*.md";
  const changes = describeTypeChanges(original, current);
  assert.ok(changes.some((change) => change.code === "rename_type" && change.risk === "high"));
  assert.ok(changes.some((change) => change.code === "membership" && change.risk === "high"));
  assert.ok(changes.some((change) => change.code === "change_field_type" && change.risk === "high"));
  assert.equal(typeModelsEqual(original, current), false);
  assert.equal(typeModelsEqual(original, structuredClone(original)), true);
});

test("a fixed (const) field is shown in the editor and saved unchanged", async () => {
  const { typeModelFromDocument, frontmatterFromTypeModel } = await import("../src/typeModel");
  const frontmatter = {
    kind: "mdbase.type", name: "book", version: 1,
    schema: { dialect: "json-schema-2020-12", value: { type: "object", additionalProperties: true, properties: {
      type: { const: "book" }, title: { type: "string", minLength: 1 },
    } } },
  };
  const model = typeModelFromDocument(frontmatter, "", "book");
  assert.deepEqual(model.fields.find((field) => field.name === "type")?.definition.const, "book");
  const saved = frontmatterFromTypeModel(model) as { schema: { value: { properties: Record<string, unknown> } } };
  assert.deepEqual(saved.schema.value.properties.type, { const: "book" });
  assert.deepEqual(saved.schema.value.properties.title, { type: "string", minLength: 1 });
});

test("a link to a type that isn't installed names the missing type", (t) => {
  t.after(() => activateLanguage("en"));
  const model = createDefaultTypeModel();
  model.name = "book";
  model.fields.push({ name: "author", definition: { type: "link", target: "person" } });
  const message = () => validateTypeDraft(model, { knownTypes: ["book"] })
    .find((diagnostic) => diagnostic.code === "unknown_link_target")?.message;
  assert.equal(message(), "The target type 'person' is not installed in this collection.");
  activateLanguage("ja");
  assert.equal(message(), "参照先タイプ「person」はこのコレクションにインストールされていません。");
});
