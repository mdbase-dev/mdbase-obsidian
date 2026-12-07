// SDK intake: fixtures only, no registry or Sigstore access.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  authenticateMember, authenticateProduction, legacyWorkflow, publisher, unifiedRelease, unifiedWorkflow, verifyInstalled, verifyIntake,
} from "../../scripts/sdk-intake.mjs";

const sdk = "@mdbase-dev/sdk";
const protocol = "@mdbase-dev/connect-protocol";
const repository = "https://github.com/mdbase-dev/mdbase-connect";
const predicateType = "https://slsa.dev/provenance/v1";
const commit = "c".repeat(40);
const version = "0.10.0";
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const sri = bytes => "sha512-" + createHash("sha512").update(bytes).digest("base64");
const trust = { package: sdk, sha256: "a".repeat(64), cpOrigin: "https://connect.mdbase.dev", logOrigin: "https://log.mdbase.dev" };
const release = { commit, candidate: `${version}-rc.2` };

const receipt = (workflow, ref, extra = {}) => ({ version, sourceCommit: commit,
  publication: { repository: "mdbase-dev/mdbase-connect", workflow: `.github/workflows/${workflow}`, ref }, ...extra });

test("the receipt's publisher selects the signer and its allowed refs", () => {
  assert.equal(publisher(receipt(legacyWorkflow, "refs/heads/main")).unified, false);
  assert.equal(publisher(receipt(legacyWorkflow, `refs/tags/v${version}`)).workflow, legacyWorkflow);
  assert.deepEqual(publisher(receipt(unifiedWorkflow, `refs/tags/v${version}`)), { workflow: unifiedWorkflow, unified: true,
    identity: `${repository}/.github/workflows/${unifiedWorkflow}@refs/tags/v${version}` });
  for (const ref of ["refs/heads/main", `refs/tags/v${version}-rc.2`, `refs/tags/sdk-v${version}`, "refs/tags/v0.9.14"]) {
    assert.throws(() => publisher(receipt(unifiedWorkflow, ref)), /SDK publisher ref mismatch/, ref);
  }
  assert.throws(() => publisher(receipt("publish-sdk.yml", `refs/tags/v${version}`)), /unknown SDK publisher/);
  assert.throws(() => publisher({ ...receipt(unifiedWorkflow, `refs/tags/v${version}`), publication: {
    repository: "someone/fork", workflow: `.github/workflows/${unifiedWorkflow}`, ref: `refs/tags/v${version}` } }), /unknown SDK publisher/);
});

test("a unified stable must keep its qualified RC record from the same source", () => {
  const pin = receipt(unifiedWorkflow, `refs/tags/v${version}`);
  assert.equal(unifiedRelease({ mdbaseRelease: release }, pin), true);
  for (const record of [undefined, { commit: "d".repeat(40), candidate: `${version}-rc.2` }, { commit, candidate: `${version}-rc.0` },
    { commit, candidate: `${version}-beta.1` }, { commit, candidate: "0.10.1-rc.1" }, { commit }]) {
    assert.equal(unifiedRelease({ mdbaseRelease: record }, pin), false, JSON.stringify(record));
  }
});

// Holds for the committed pin on either publisher: the SDK repin moves it between them.
test("the committed production SDK is installed as its receipt says", () => {
  const { pin, signer, members } = verifyInstalled(process.cwd());
  assert.deepEqual(signer, publisher(pin));
  assert.equal(pin.environment, "production");
  assert.deepEqual(members.map(member => member.name), signer.unified ? [protocol] : []);
});

// A unified install as the repin leaves it: the vendored SDK original, its
// receipt, the lock and node_modules, with the protocol from npm at the same version.
function unifiedInstall(t, { manifest = {}, pin = {}, protocolLock = {}, environment = "production" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "obsidian-sdk-intake-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const trustModule = Buffer.from(`const metadata = ${JSON.stringify({ environment, assetSha256: trust.sha256, cpOrigin: trust.cpOrigin, logOrigin: trust.logOrigin })};\nexport default metadata;\n`);
  const sdkManifest = { name: sdk, version, mdbaseRelease: release, dependencies: { [protocol]: version }, ...manifest };
  const staging = join(root, "staging");
  mkdirSync(join(staging, "package/dist/application"), { recursive: true });
  writeFileSync(join(staging, "package/package.json"), JSON.stringify(sdkManifest));
  writeFileSync(join(staging, "package/dist/application/packaged-trust.js"), trustModule);
  mkdirSync(join(root, "vendor"));
  const artifact = `sdk-${commit.slice(0, 8)}-production-${version}.tgz`;
  execFileSync("tar", ["-czf", join(root, "vendor", artifact), "-C", staging, "package"]);
  rmSync(staging, { recursive: true });
  const bytes = readFileSync(join(root, "vendor", artifact));
  const spec = `file:vendor/${artifact}`;
  writeFileSync(join(root, "vendor", `sdk-production-${version}.json`), JSON.stringify({
    schema: "tnapp/production-sdk-original/1", artifact, version, sourceCommit: commit, environment: "production",
    bytes: bytes.length, sha256: sha256(bytes), sri: sri(bytes),
    publication: { repository: "mdbase-dev/mdbase-connect", workflow: `.github/workflows/${unifiedWorkflow}`, ref: `refs/tags/v${version}`,
      npm: `${sdk}@${version}`, integrity: sri(bytes), tarball: `https://registry.npmjs.org/${sdk}/-/sdk-${version}.tgz`,
      attestations: `https://registry.npmjs.org/-/npm/v1/attestations/@mdbase-dev%2fsdk@${version}` },
    trust, packagedTrustModuleSha256: sha256(trustModule), bundledDependencies: [], ...pin }));
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "mdbase-obsidian", dependencies: { [sdk]: spec } }));
  const protocolIntegrity = sri(Buffer.from(`${protocol}@${version}`));
  writeFileSync(join(root, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: {
    "": { dependencies: { [sdk]: spec } },
    [`node_modules/${sdk}`]: { version, resolved: spec, integrity: sri(bytes) },
    [`node_modules/${protocol}`]: { version, resolved: `https://registry.npmjs.org/${protocol}/-/connect-protocol-${version}.tgz`,
      integrity: protocolIntegrity, ...protocolLock },
  } }));
  mkdirSync(join(root, "node_modules", sdk, "dist/application"), { recursive: true });
  writeFileSync(join(root, "node_modules", sdk, "package.json"), JSON.stringify(sdkManifest));
  writeFileSync(join(root, "node_modules", sdk, "dist/application/packaged-trust.js"), trustModule);
  mkdirSync(join(root, "node_modules", protocol), { recursive: true });
  writeFileSync(join(root, "node_modules", protocol, "package.json"), JSON.stringify({ name: protocol, version }));
  return { root, protocolIntegrity, sdkIntegrity: sri(bytes) };
}

test("a unified install is accepted with the protocol as a member of its release", t => {
  const { root, protocolIntegrity } = unifiedInstall(t);
  const { signer, members } = verifyInstalled(root);
  assert.equal(signer.workflow, unifiedWorkflow);
  assert.deepEqual(members, [{ name: protocol, integrity: protocolIntegrity }]);
});

test("a unified install refuses a bundled or mismatched protocol, a missing release record and another environment", t => {
  const refusals = [
    [{ manifest: { bundleDependencies: [protocol] } }, /take the protocol at its own version/],
    [{ manifest: { dependencies: { [protocol]: "0.9.14" } } }, /take the protocol at its own version/],
    [{ manifest: { mdbaseRelease: { commit: "d".repeat(40), candidate: `${version}-rc.2` } } }, /unified release record mismatch/],
    [{ manifest: { mdbaseRelease: undefined } }, /unified release record mismatch/],
    [{ protocolLock: { version: "0.9.14" } }, /must lock the protocol of the SDK release/],
    [{ protocolLock: { resolved: "https://example.test/connect-protocol.tgz" } }, /must lock the protocol of the SDK release/],
    [{ environment: "staging" }, /not the production environment/],
    [{ pin: { publication: { repository: "mdbase-dev/mdbase-connect", workflow: `.github/workflows/${unifiedWorkflow}`, ref: "refs/heads/main" } } }, /SDK publisher ref mismatch/],
  ];
  for (const [options, message] of refusals) {
    const { root } = unifiedInstall(t, options);
    assert.throws(() => verifyInstalled(root), message, JSON.stringify(options));
  }
});

// One signed npm version as the registry serves it.
function signed(name, integrity, { path = `.github/workflows/${unifiedWorkflow}`, ref = `refs/tags/v${version}`, source = commit, record = release } = {}) {
  const statement = { predicateType,
    subject: [{ name: `pkg:npm/${name.split("/").map(encodeURIComponent).join("/")}@${version}`,
      digest: { sha512: Buffer.from(integrity.slice(7), "base64").toString("hex") } }],
    predicate: { buildDefinition: { externalParameters: { workflow: { repository, path, ref } },
      resolvedDependencies: [{ uri: `git+${repository}@${ref}`, digest: { gitCommit: source } }] } } };
  return { name, entry: { name, version, ...(record ? { mdbaseRelease: record } : {}), dist: { integrity } },
    bundle: { dsseEnvelope: { payload: Buffer.from(JSON.stringify(statement)).toString("base64") } } };
}

function registryOf(...packages) {
  return async url => {
    for (const item of packages) {
      if (url === `https://registry.npmjs.org/${item.name}/${version}`) return Response.json(item.entry);
      if (url === `https://registry.npmjs.org/-/npm/v1/attestations/${encodeURIComponent(item.name)}@${version}`) {
        return Response.json({ attestations: [{ predicateType, bundle: item.bundle }] });
      }
    }
    return new Response("not found", { status: 404 });
  };
}

test("the unified SDK and its protocol are authenticated against publish-npm.yml at the exact version tag", async t => {
  const { root, protocolIntegrity, sdkIntegrity } = unifiedInstall(t);
  const identities = [];
  const verify = async (_bundle, identity) => { identities.push(identity); };
  const result = await verifyIntake(root, { fetchImpl: registryOf(signed(sdk, sdkIntegrity), signed(protocol, protocolIntegrity)), verify });
  assert.deepEqual(result.authenticated.map(item => [item.name, item.source]), [[sdk, commit], [protocol, commit]]);
  assert.deepEqual(identities, Array(2).fill(`${repository}/.github/workflows/${unifiedWorkflow}@refs/tags/v${version}`));
});

test("a unified receipt refuses legacy-signed, wrong-ref, wrong-source and foreign-record npm releases", async t => {
  const { root, protocolIntegrity, sdkIntegrity } = unifiedInstall(t);
  const pin = JSON.parse(readFileSync(join(root, "vendor", `sdk-production-${version}.json`), "utf8"));
  const verify = async () => {};
  const production = item => authenticateProduction(pin, { fetchImpl: registryOf(item), verify });
  await assert.rejects(production(signed(sdk, sdkIntegrity, { path: `.github/workflows/${legacyWorkflow}` })), /provenance source mismatch/);
  await assert.rejects(production(signed(sdk, sdkIntegrity, { ref: "refs/heads/main" })), /provenance source mismatch/);
  await assert.rejects(production(signed(sdk, sdkIntegrity, { ref: `refs/tags/v${version}-rc.2` })), /provenance source mismatch/);
  // The provenance source must equal the release record stamped in the package.
  await assert.rejects(production(signed(sdk, sdkIntegrity, { source: "d".repeat(40) })), /provenance source mismatch/);
  await assert.rejects(production(signed(sdk, sdkIntegrity, { record: { commit: "d".repeat(40), candidate: `${version}-rc.2` } })), /release record mismatch/);
  await assert.rejects(production(signed(sdk, sri(Buffer.from("other")))), /integrity mismatch/);
  const member = item => authenticateMember(protocol, protocolIntegrity, pin, { fetchImpl: registryOf(item), verify });
  await assert.rejects(member(signed(protocol, protocolIntegrity, { source: "d".repeat(40) })), /provenance source mismatch/);
  await assert.rejects(member(signed(protocol, protocolIntegrity, { record: null })), /release record mismatch/);
  await assert.rejects(member(signed(protocol, sri(Buffer.from("other")))), /version\/integrity mismatch/);
  const legacy = { ...pin, publication: { ...pin.publication, workflow: `.github/workflows/${legacyWorkflow}` } };
  await assert.rejects(authenticateMember(protocol, protocolIntegrity, legacy, { fetchImpl: registryOf(), verify }), /only a unified SDK release has npm members/);
});

test("a legacy receipt refuses an original the unified publisher signed", async () => {
  const integrity = sri(Buffer.from("legacy"));
  const pin = { ...receipt(legacyWorkflow, `refs/tags/v${version}`), sri: integrity };
  await assert.rejects(authenticateProduction(pin, { fetchImpl: registryOf(signed(sdk, integrity)), verify: async () => {} }),
    /provenance source mismatch/);
});
