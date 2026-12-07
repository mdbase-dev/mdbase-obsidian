import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";

const workflow = (name) => parse(readFileSync(new URL(`../../.github/workflows/${name}.yml`, import.meta.url), "utf8"));

test("release is main-only, serialized and gated by complete plugin CI", () => {
  const { jobs } = workflow("build");
  assert.equal(jobs.plugin.name, "Obsidian plugin");
  const runs = jobs.plugin.steps.map((step) => step.run).filter(Boolean);
  for (const command of ["npm run check:sdk", "npm run lint", "npm test", "npm run test:release", "npm run check:mobile"]) assert.ok(runs.includes(command));
  assert.equal(jobs.release.needs, "plugin");
  assert.equal(jobs.release.if, "github.ref == 'refs/heads/main' && (github.event_name == 'push' || github.event_name == 'workflow_dispatch')");
  assert.equal(jobs.release.concurrency["cancel-in-progress"], false);
  assert.ok(!jobs.release.environment);
  const upload = jobs.plugin.steps.find((step) => step.uses?.startsWith("actions/upload-artifact@"));
  const download = jobs.release.steps.find((step) => step.uses?.startsWith("actions/download-artifact@"));
  assert.equal(upload.with.name, download.with.name);
  assert.deepEqual(upload.with.path.trim().split("\n"), ["main.js", "manifest.json", "styles.css"]);
  assert.ok(jobs.release.steps.some((step) => step.with?.token === "${{ steps.app.outputs.token }}"));
  for (const step of jobs.release.steps.filter((value) => value.uses)) assert.match(step.uses, /@[0-9a-f]{40}$/);
  const target = jobs.release.steps.findIndex((step) => step.id === "target");
  assert.ok(target >= 0);
  assert.equal(download.if, "steps.target.outputs.ref == github.sha");
  const rebuild = jobs.release.steps.find((step) => step.name === "Rebuild and validate original tagged assets");
  assert.equal(rebuild.if, "steps.target.outputs.ref != '' && steps.target.outputs.ref != github.sha");
  assert.match(rebuild.run, /npm ci\nnpm run check:sdk\n/);
  assert.match(rebuild.run, /npm run check:mobile/);
  assert.match(jobs.release.steps.at(-1).run, /RUNNER_TEMP\/plugin-release.mjs/);
  assert.ok(!JSON.stringify(jobs.release).includes("permission-pull-requests"));
});

test("manual version dispatch creates a normal PR without a merge-time bot branch", () => {
  const definition = workflow("version-bump");
  assert.deepEqual(Object.keys(definition.on), ["workflow_dispatch"]);
  assert.equal(definition.jobs.version.if, "github.ref == 'refs/heads/main'");
  const runs = definition.jobs.version.steps.map((step) => step.run ?? "").join("\n");
  assert.match(runs, /node version-bump.mjs/);
  assert.match(runs, /gh pr create/);
  assert.ok(!runs.includes("--force"));
  assert.ok(!runs.includes("gh pr merge"));
  for (const name of ["build", "version-bump"]) assert.ok(!JSON.stringify(workflow(name)).includes("automation/plugin-release"));
});

test("full releases are promoted only by hand", () => {
  const definition = workflow("promote");
  assert.deepEqual(Object.keys(definition.on), ["workflow_dispatch"]);
  assert.equal(definition.jobs.promote.if, "github.ref == 'refs/heads/main'");
  assert.notEqual(definition.concurrency.group, workflow("build").jobs.release.concurrency.group);
  for (const step of definition.jobs.promote.steps.filter((value) => value.uses)) assert.match(step.uses, /@[0-9a-f]{40}$/);
  assert.match(definition.jobs.promote.steps.at(-1).run, /plugin-release.mjs promote/);
  // It opens the listing PR that points main's manifest.json at the promoted release.
  assert.equal(definition.jobs.promote.steps[0].with["permission-pull-requests"], "write");
  assert.equal(definition.jobs.promote.steps.at(-1).env.APP_SLUG, "${{ steps.app.outputs.app-slug }}");
  for (const name of ["build", "version-bump", "prerelease"]) assert.ok(!JSON.stringify(workflow(name)).includes("--latest"));
});

test("quiet prereleases run on a schedule from main, apart from the publisher's queue", () => {
  const definition = workflow("prerelease");
  assert.ok(definition.on.schedule.length);
  assert.ok("workflow_dispatch" in definition.on);
  assert.equal(definition.jobs.quiet.if, "github.ref == 'refs/heads/main'");
  assert.notEqual(definition.concurrency.group, workflow("build").jobs.release.concurrency.group);
  assert.equal(definition.concurrency["cancel-in-progress"], false);
  for (const step of definition.jobs.quiet.steps.filter((value) => value.uses)) assert.match(step.uses, /@[0-9a-f]{40}$/);
  const [check, build, open] = definition.jobs.quiet.steps.slice(-3);
  assert.match(check.run, /plugin-release.mjs quiet$/);
  assert.equal(build.if, "steps.check.outputs.build == 'true'");
  assert.match(build.run, /npm run build/);
  assert.equal(open.if, "steps.check.outputs.build == 'true'");
  assert.match(open.run, /plugin-release.mjs quiet-open/);
});
