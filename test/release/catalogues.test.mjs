import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { locales } from "@mdbase-dev/i18n";
import { build } from "esbuild";
import { compressedCatalogues } from "../../scripts/lingui-macros.mjs";

test("the release bundle reconstructs every message in each compiled catalogue", async () => {
  const path = (locale) => `./src/i18n/locales/${locale}/messages.json`;
  const contents = locales.map(locale => `export { default as ${locale} } from "${path(locale)}";`).join("\n");
  const { outputFiles } = await build({
    stdin: { contents, resolveDir: process.cwd() },
    plugins: [compressedCatalogues()],
    bundle: true, minify: true, format: "esm", target: "es2022", write: false,
  });
  const packed = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`);
  for (const locale of locales) {
    const { messages } = JSON.parse(await readFile(path(locale), "utf8"));
    assert.deepEqual(packed[locale].messages, messages, locale);
  }
});
