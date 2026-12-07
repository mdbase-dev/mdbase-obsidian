// Verifies the production SDK the plugin installs against its committed intake
// receipt (`vendor/sdk-production-<version>.json`): the archive bytes, the
// package-lock pin, the installed package's name, environment and trust, and
// (online) the npm release and its Connect publisher provenance.
//
// Two Connect publishers are accepted, named by the receipt:
// - `publish-sdk-npm.yml` signed every legacy original, from main or the exact
//   `v<version>` tag. It stays valid for those archives after its deletion.
// - `publish-npm.yml`, the unified publisher, runs only from its reserved
//   `v<version>` tag. A unified stable keeps the release record of the qualified
//   RC it was promoted from, takes the protocol from npm at its own version
//   instead of bundling it, and the protocol is authenticated as a member of
//   the same release run.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const repository = "mdbase-dev/mdbase-connect";
const sdk = "@mdbase-dev/sdk";
const protocol = "@mdbase-dev/connect-protocol";
const predicateType = "https://slsa.dev/provenance/v1";
const registry = "https://registry.npmjs.org";
export const legacyWorkflow = "publish-sdk-npm.yml";
export const unifiedWorkflow = "publish-npm.yml";

const need = (ok, message) => { if (!ok) throw new Error("SDK intake refusal: " + message); };
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const sri = bytes => "sha512-" + createHash("sha512").update(bytes).digest("base64");
const json = path => JSON.parse(readFileSync(path, "utf8"));
const exact = version => /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(version ?? "");

// The receipt names its signer; any other workflow, repository or ref is refused.
export function publisher(pin) {
  const publication = pin?.publication ?? {};
  const workflow = [legacyWorkflow, unifiedWorkflow].find(name => publication.workflow === ".github/workflows/" + name);
  need(publication.repository === repository && workflow, "unknown SDK publisher");
  const refs = workflow === unifiedWorkflow ? ["refs/tags/v" + pin.version] : ["refs/heads/main", "refs/tags/v" + pin.version];
  need(refs.includes(publication.ref), "SDK publisher ref mismatch");
  return { workflow, unified: workflow === unifiedWorkflow,
    identity: `https://github.com/${repository}/.github/workflows/${workflow}@${publication.ref}` };
}

// A unified stable keeps the record of the qualified RC it was promoted from.
export function unifiedRelease(manifest, pin) {
  const candidate = manifest?.mdbaseRelease?.candidate;
  return manifest?.mdbaseRelease?.commit === pin.sourceCommit && typeof candidate === "string" &&
    candidate.startsWith(pin.version + "-rc.") && /^[1-9][0-9]*$/.test(candidate.slice(pin.version.length + 4));
}

const archiveMember = (archive, path) =>
  execFileSync("tar", ["-xOzf", archive, `package/${path}`], { maxBuffer: 16 * 1024 * 1024 });
const trustMetadata = module => {
  const match = /^const metadata = (\{.*\});$/m.exec(module.toString());
  need(match, "packaged trust metadata missing");
  return JSON.parse(match[1]);
};

// Offline: receipt, archive, lock and installed package agree.
export function verifyInstalled(root = process.cwd()) {
  root = resolve(root);
  const manifest = json(join(root, "package.json"));
  const spec = manifest.dependencies?.[sdk];
  need(/^file:vendor\/sdk-[\w.-]+\.tgz$/.test(spec ?? ""), "production SDK must be a committed vendor/ original");
  const archive = join(root, spec.slice(5));
  const bytes = readFileSync(archive);
  const archived = JSON.parse(archiveMember(archive, "package.json"));
  need(archived.name === sdk && exact(archived.version), "SDK archive package identity mismatch");
  const pin = json(join(root, "vendor", `sdk-production-${archived.version}.json`));
  need(pin.schema === "tnapp/production-sdk-original/1" && pin.environment === "production" && pin.version === archived.version &&
    pin.artifact === basename(archive) && /^[a-f0-9]{40}$/.test(pin.sourceCommit), "production receipt identity mismatch");
  need(pin.bytes === bytes.length && pin.sha256 === sha256(bytes) && pin.sri === sri(bytes), "committed SDK archive mismatch");
  const signer = publisher(pin);
  need(pin.publication.npm === `${sdk}@${pin.version}` && pin.publication.integrity === pin.sri &&
    pin.publication.tarball === `${registry}/${sdk}/-/sdk-${pin.version}.tgz` &&
    pin.publication.attestations === `${registry}/-/npm/v1/attestations/@mdbase-dev%2fsdk@${pin.version}`,
    "committed npm publication mismatch");

  // Locked integrity: npm ci installs exactly these bytes.
  const lock = json(join(root, "package-lock.json"));
  need(lock.packages?.[""]?.dependencies?.[sdk] === spec, "SDK lock importer differs from package.json");
  const locked = lock.packages?.[`node_modules/${sdk}`];
  need(locked?.resolved === spec && locked.integrity === pin.sri && locked.version === pin.version, "SDK lock integrity mismatch");

  // Installed name, environment and trust.
  const installedRoot = join(root, "node_modules", sdk);
  const installed = json(join(installedRoot, "package.json"));
  need(installed.name === sdk && installed.version === pin.version, "installed SDK name/version mismatch");
  const trustModule = readFileSync(join(installedRoot, "dist/application/packaged-trust.js"));
  need(trustModule.equals(archiveMember(archive, "dist/application/packaged-trust.js")), "installed SDK trust differs from the archive");
  need(sha256(trustModule) === pin.packagedTrustModuleSha256, "packaged trust module mismatch");
  const release = trustMetadata(trustModule);
  need(release.environment === "production", "installed SDK is not the production environment");
  need(release.assetSha256 === pin.trust?.sha256 && release.cpOrigin === pin.trust.cpOrigin && release.logOrigin === pin.trust.logOrigin,
    "installed SDK trust differs from the receipt");

  const members = [];
  if (signer.unified) {
    need(unifiedRelease(archived, pin), "unified release record mismatch");
    need(archived.dependencies?.[protocol] === pin.version && !archived.bundleDependencies?.includes(protocol) &&
      !archived.bundledDependencies?.includes(protocol) && pin.bundledDependencies?.length === 0,
      "unified SDK must take the protocol at its own version from npm");
    // Every installed protocol is the release member the SDK names.
    const entries = Object.entries(lock.packages).filter(([path]) => path.endsWith(`node_modules/${protocol}`));
    need(entries.length > 0, "protocol lock entry missing");
    const tarball = `${registry}/${protocol}/-/connect-protocol-${pin.version}.tgz`;
    for (const [path, entry] of entries) {
      need(entry.version === pin.version && entry.resolved === tarball && /^sha512-[A-Za-z0-9+/]+={0,2}$/.test(entry.integrity ?? ""),
        `${path} must lock the protocol of the SDK release`);
      need(json(join(root, path, "package.json")).version === pin.version, `${path} installed version mismatch`);
    }
    const integrities = new Set(entries.map(([, entry]) => entry.integrity));
    need(integrities.size === 1, "protocol lock integrity differs between installs");
    members.push({ name: protocol, integrity: [...integrities][0] });
  } else {
    need(archived.bundleDependencies?.includes(protocol), "legacy SDK must bundle its protocol");
  }
  return { pin, signer, members };
}

async function publicJson(url, fetchImpl) {
  const response = await fetchImpl(url, { redirect: "error", signal: AbortSignal.timeout(30_000) });
  need(response.ok, `${url} unavailable (${response.status})`);
  return response.json();
}

// The SLSA statement names the signing workflow, its ref and the source commit.
export function provenanceSource(bundle, name, version, integrity) {
  const statement = JSON.parse(Buffer.from(bundle.dsseEnvelope.payload, "base64").toString("utf8"));
  need(statement.predicateType === predicateType, `${name} provenance type mismatch`);
  need(statement.subject?.length === 1 &&
    statement.subject[0].name === `pkg:npm/${name.split("/").map(encodeURIComponent).join("/")}@${version}` &&
    statement.subject[0].digest?.sha512 === Buffer.from(integrity.slice(7), "base64").toString("hex"), `${name} provenance subject mismatch`);
  const definition = statement.predicate.buildDefinition;
  const workflow = definition.externalParameters.workflow;
  need(workflow.repository === `https://github.com/${repository}`, `${name} provenance repository mismatch`);
  const sources = definition.resolvedDependencies.filter(source => source.uri === `git+https://github.com/${repository}@${workflow.ref}`);
  need(sources.length === 1 && /^[a-f0-9]{40}$/.test(sources[0].digest?.gitCommit ?? ""), `${name} provenance source missing`);
  return { commit: sources[0].digest.gitCommit, identity: `https://github.com/${repository}/${workflow.path}@${workflow.ref}` };
}

// Signature check with the sigstore that npm itself signs and verifies with.
// npm may live outside `npm root --global` (a system npm with a user prefix),
// so also resolve it from the npm on PATH.
function npmSigstore() {
  const candidates = [join(execFileSync("npm", ["root", "--global"], { encoding: "utf8" }).trim(), "npm/package.json")];
  try { candidates.push(realpathSync(execFileSync("sh", ["-c", "command -v npm"], { encoding: "utf8" }).trim())); } catch { /* not on PATH */ }
  for (const from of candidates) {
    try { return createRequire(from)("sigstore"); } catch { /* next candidate */ }
  }
  throw new Error("SDK intake refusal: npm's sigstore is unavailable");
}

export async function verifyBundle(bundle, identity) {
  await npmSigstore().verify(bundle, { certificateIssuer: "https://token.actions.githubusercontent.com",
    certificateIdentityURI: identity, tlogThreshold: 1, ctLogThreshold: 1, timeout: 15_000, retry: { retries: 0 } });
}

export async function provenSource(name, version, integrity, { fetchImpl = fetch, verify = verifyBundle } = {}) {
  const attestations = await publicJson(`${registry}/-/npm/v1/attestations/${encodeURIComponent(name)}@${version}`, fetchImpl);
  const proofs = attestations.attestations.filter(item => item.predicateType === predicateType);
  need(proofs.length === 1, `exactly one npm provenance attestation is required for ${name}`);
  const source = provenanceSource(proofs[0].bundle, name, version, integrity);
  await verify(proofs[0].bundle, source.identity);
  return source;
}

// The npm release equals the committed original and its publisher signed it
// from the receipt's workflow, ref and source.
export async function authenticateProduction(pin, { fetchImpl = fetch, verify = verifyBundle } = {}) {
  const { unified, identity } = publisher(pin);
  const entry = await publicJson(`${registry}/${sdk}/${pin.version}`, fetchImpl);
  need(entry.name === sdk && entry.version === pin.version && entry.dist?.integrity === pin.sri, "exact npm version/archive integrity mismatch");
  if (unified) need(unifiedRelease(entry, pin), "unified release record mismatch");
  const source = await provenSource(sdk, pin.version, entry.dist.integrity, { fetchImpl, verify });
  need(source.commit === pin.sourceCommit && source.identity === identity, "npm provenance source mismatch");
  return { kind: "npm-provenance", name: sdk, version: pin.version, source: source.commit };
}

// A unified release's other members: same version, signer, tag run and source
// as the SDK, at the integrity the lock pins.
export async function authenticateMember(name, integrity, pin, { fetchImpl = fetch, verify = verifyBundle } = {}) {
  const { unified, identity } = publisher(pin);
  need(unified, "only a unified SDK release has npm members");
  const entry = await publicJson(`${registry}/${name}/${pin.version}`, fetchImpl);
  need(entry.name === name && entry.version === pin.version && entry.dist?.integrity === integrity, `exact npm ${name} version/integrity mismatch`);
  need(unifiedRelease(entry, pin), `${name} release record mismatch`);
  const source = await provenSource(name, pin.version, integrity, { fetchImpl, verify });
  need(source.commit === pin.sourceCommit && source.identity === identity, `${name} provenance source mismatch`);
  return { kind: "npm-provenance", name, version: pin.version, source: source.commit };
}

export async function verifyIntake(root = process.cwd(), { online = true, fetchImpl = fetch, verify = verifyBundle } = {}) {
  const { pin, signer, members } = verifyInstalled(root);
  const result = { version: pin.version, signer: signer.workflow, ref: pin.publication.ref, source: pin.sourceCommit, authenticated: [] };
  if (!online) return result;
  result.authenticated.push(await authenticateProduction(pin, { fetchImpl, verify }));
  for (const member of members) result.authenticated.push(await authenticateMember(member.name, member.integrity, pin, { fetchImpl, verify }));
  return result;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const offline = process.argv.includes("--offline");
  console.log(JSON.stringify(await verifyIntake(process.cwd(), { online: !offline }), null, 2));
}
