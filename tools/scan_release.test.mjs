// Tests for scan_release.mjs's lockfile checks and its reading of each tool's output.
// Running the tools themselves needs Docker; docs/publishing-gallery-apps.md says how. Run: node --test tools/
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkInstalled, checkLockfile, readClamav, readCodeql, readGitleaks, readLicence, readOsv, REGISTRY, sourceFiles } from "./scan_release.mjs";

function repository(files) {
  const dir = mkdtempSync(join(tmpdir(), "repo-"));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}

// GitHub's answer for a repository's licence (GET /repos/{owner}/{repo}/license).
const detected = (id, text = "") => ({ path: "LICENSE", license: { spdx_id: id }, content: Buffer.from(text).toString("base64") });

test("accepts an open-source licence GitHub detects, whoever holds the copyright", () => {
  const { scan, problems } = readLicence(detected("MIT", "The MIT License (MIT)\n\nCopyright (c) 2026 Institute of Cancer Research, Example Lab"));
  assert.deepEqual(problems, []);
  assert.deepEqual(scan, { tool: "GitHub license detection", on: ["source"], passed: true, license: "MIT", file: "LICENSE" });
  assert.equal(readLicence(detected("Apache-2.0", "Copyright [yyyy] [name of copyright owner]")).scan.passed, true);
});

test("refuses no licence, an unknown or closed one, and the template's with nothing filled in", () => {
  assert.match(readLicence(null).problems[0], /no licence file/);
  assert.match(readLicence(detected("NOASSERTION")).problems[0], /doesn't recognise/);
  assert.match(readLicence(detected("CC-BY-NC-4.0")).problems[0], /isn't one of the accepted/);
  const template = readFileSync(new URL("../templates/gallery-app/repository/LICENSE", import.meta.url), "utf8");
  assert.match(readLicence(detected("MIT", template)).problems[0], /fill in the year and owner/);
  assert.equal(readLicence(null).scan.passed, false);
});

const clamav = (found) => `ClamAV 1.5.5/28217/Sun Dec 20 06:27:02 2026
${found ? "/scan/assets/x.js: Eicar-Test-Signature FOUND\n" : ""}
----------- SCAN SUMMARY -----------
Known viruses: 3627519
Scanned files: 4
Infected files: ${found ? 1 : 0}
`;

test("reads ClamAV's output", () => {
  const clean = readClamav(clamav(false), 4);
  assert.equal(clean.scan.passed, true);
  assert.equal(clean.scan.database, 28217);
  assert.equal(clean.scan.files, 4);
  const infected = readClamav(clamav(true), 4);
  assert.equal(infected.scan.passed, false);
  assert.deepEqual(infected.problems, ["assets/x.js: Eicar-Test-Signature FOUND"]);
  assert.throws(() => readClamav("ERROR: Can't open file", 4), /wasn't understood/);
  assert.deepEqual(readClamav(clamav(false), 5).problems, ["ClamAV scanned 4 of the build's 5 files."]);
  assert.equal(readClamav(clamav(false), 5).scan.passed, false);
});

const lockfile = (packages, extra = {}) => JSON.stringify({ name: "app", lockfileVersion: 3, packages: { "": { name: "app" }, ...packages }, ...extra });
const fromRegistry = (name, version, integrity = `sha512-${name}`) => ({ version, resolved: `${REGISTRY}${name}/-/${name.split("/").pop()}-${version}.tgz`, integrity });
const registry = async (name) => ({ dist: { integrity: `sha512-${name}` } });

test("accepts a lockfile whose packages are the registry's", async () => {
  const dir = repository({ "package-lock.json": lockfile({
    "node_modules/react": fromRegistry("react", "19.3.1"),
    "node_modules/@vitejs/plugin-react": { ...fromRegistry("@vitejs/plugin-react", "6.1.2"), dev: true },
    "node_modules/b/node_modules/react": fromRegistry("react", "19.3.1"),
    "node_modules/old": fromRegistry("old", "0.1.0", "sha1-X5lRxfJ8lF0MB8T5NNPXJAMyK6g="),
    "node_modules/JSONStream": { ...fromRegistry("JSONStream", "1.3.5"), name: "JSONStream" },
  }) });
  const lookups = [];
  const result = await checkLockfile(dir, async (name, version) => {
    lookups.push(`${name}@${version}`);
    return name === "old" ? { dist: { shasum: "5f9951c5f27c945d0c07c4f934d3d72403322ba8" } } : registry(name);
  });
  assert.deepEqual(result.problems, []);
  assert.equal(result.packages, 4);
  assert.deepEqual(lookups.sort(), ["@vitejs/plugin-react@6.1.2", "JSONStream@1.3.5", "old@0.1.0", "react@19.3.1"]);
});

test("refuses other lockfiles, and packages from anywhere but the registry or with another integrity", async () => {
  const dir = repository({
    "npm-shrinkwrap.json": "{}",
    "yarn.lock": "",
    "package-lock.json": lockfile({
      "node_modules/git": { version: "1.0.0", resolved: "git+ssh://git@github.com/x/git.git#abc" },
      "node_modules/tarball": { version: "1.0.0", resolved: "https://example.com/tarball-1.0.0.tgz", integrity: "sha512-x" },
      "node_modules/swapped": { ...fromRegistry("other", "6.6.6"), version: "1.0.0" },
      "node_modules/http": { ...fromRegistry("http", "1.0.0"), resolved: `http://registry.npmjs.org/http/-/http-1.0.0.tgz` },
      "node_modules/local": { resolved: "packages/local", link: true },
      "node_modules/nohash": { version: "1.0.0", resolved: `${REGISTRY}nohash/-/nohash-1.0.0.tgz` },
      "node_modules/forged": fromRegistry("forged", "1.0.0", "sha512-forged-tarball"),
      "node_modules/gone": fromRegistry("gone", "1.0.0"),
    }),
  });
  const { problems } = await checkLockfile(dir, async (name) => {
    if (name === "gone") throw new Error("404 Not Found");
    return name === "forged" ? { dist: { integrity: "sha512-the-real-one" } } : registry(name);
  });
  const about = (start) => problems.filter((p) => p.startsWith(start));
  for (const start of ["npm-shrinkwrap.json:", "yarn.lock:", "node_modules/git:", "node_modules/tarball:", "node_modules/swapped:", "node_modules/http:", "node_modules/local:", "node_modules/nohash:", "node_modules/forged:", "node_modules/gone:"]) {
    assert.equal(about(start).length, 1, start);
  }
  assert.equal(about("If these addresses are a mirror's").length, 1);
  assert.equal(problems.length, 11);
  assert.match((await checkLockfile(repository({ "package-lock.json": lockfile({}, { lockfileVersion: 1 }) }))).problems[0], /lockfileVersion 1/);
});

test("says what to do when there is no package-lock.json", async () => {
  const { problems } = await checkLockfile(repository({ "pnpm-lock.yaml": "" }));
  assert.match(problems.join("\n"), /no package-lock\.json at its top folder[\s\S]*remove pnpm-lock\.yaml/);
});

const CLIENT = { "node_modules/@cirrobio/gallery-client": { resolved: "vendor/gallery-client", link: true }, "vendor/gallery-client": { name: "@cirrobio/gallery-client", version: "0.3.0" } };

test("accepts a package kept in a folder of the repository, and leaves it out of the scanners' lockfile", async () => {
  const dir = repository({ "vendor/gallery-client/package.json": "{}", "package-lock.json": lockfile({ ...CLIENT, "node_modules/react": fromRegistry("react", "19.3.1") }) });
  const { problems, folders, names, lock } = await checkLockfile(dir, registry);
  assert.deepEqual(problems, []);
  assert.deepEqual(folders, ["vendor/gallery-client"]);
  assert.deepEqual([...names], ["react@19.3.1"]);
  assert.deepEqual(Object.keys(lock.packages), ["", "node_modules/react"]);
});

test("refuses links outside the repository, folders nothing links to or that aren't there, and tarballs", async () => {
  const problemsOf = async (packages) => (await checkLockfile(repository({ "package-lock.json": lockfile(packages) }), registry)).problems.join("\n");
  assert.match(await problemsOf(CLIENT), /vendor\/gallery-client: the repository has no package\.json there/);
  assert.match(await problemsOf({ "vendor/x": { version: "1.0.0" } }), /vendor\/x: a folder no dependency links to/);
  assert.match(await problemsOf({ "node_modules/x": { resolved: "../x", link: true }, "../x": { version: "1.0.0" } }), /isn't a plain folder/);
  assert.match(await problemsOf({ "node_modules/x": { resolved: "vendor/x", link: true }, "vendor/x": { version: "1.0.0", resolved: "https://example.com/x.tgz" } }), /has its own resolved/);
  assert.match(await problemsOf({ "node_modules/@cirrobio/gallery-client": { version: "0.3.0", resolved: "file:vendor/cirrobio-gallery-client-0.3.0.tgz", integrity: "sha512-x" } }), /Unpack the tarball/);
});

// npm ci installs whatever such a package's own shrinkwrap names, from any address, and runs a git
// dependency's scripts even with --ignore-scripts.
test("refuses a package with its own shrinkwrap", async () => {
  const dir = repository({ "package-lock.json": lockfile({ "node_modules/p": { ...fromRegistry("p", "1.0.0"), hasShrinkwrap: true } }) });
  assert.match((await checkLockfile(dir, registry)).problems[0], /its own npm-shrinkwrap\.json/);
  // npm reads these too, from any entry, though it never writes them.
  const entries = { "node_modules/p": { ...fromRegistry("p", "1.0.0"), _hasShrinkwrap: true }, "node_modules/q": { version: "1.0.0", inBundle: true, _resolved: "http://127.0.0.1/q.tgz" }, "node_modules/x": { resolved: "vendor/x", link: true }, "vendor/x": { version: "1.0.0", _hasShrinkwrap: true }, "": { name: "app", _integrity: "sha512-x" } };
  const { problems } = await checkLockfile(repository({ "vendor/x/package.json": "{}", "package-lock.json": lockfile(entries) }), registry);
  assert.deepEqual(problems.map((p) => p.split(", which")[0]), ["node_modules/p: has _hasShrinkwrap", "node_modules/q: has _resolved", "the app itself: has _integrity", "vendor/x: has _hasShrinkwrap"]);
});

// OSV-Scanner and Syft match JSON keys whatever their case, and the later one wins; npm doesn't.
test("gives the scanners only the fields npm reads", async () => {
  const dir = repository({ "package-lock.json": lockfile({ "node_modules/lodash": { ...fromRegistry("lodash", "4.17.15"), dev: true, Name: "is-number", Version: "7.0.0" } }) });
  const { problems, lock } = await checkLockfile(dir, registry);
  assert.match(problems[0], /has Name, Version, which a release doesn't accept/);
  assert.equal(lock.packages["node_modules/lodash"], undefined);
  const annotated = repository({ "package-lock.json": lockfile({ "node_modules/lodash": { ...fromRegistry("lodash", "4.17.15"), dev: true, license: "MIT", engines: { node: ">=4" } } }) });
  assert.deepEqual((await checkLockfile(annotated, registry)).lock.packages["node_modules/lodash"], { ...fromRegistry("lodash", "4.17.15"), dev: true });
});

test("finds packages installed that the lockfile doesn't list, or lists with another version", () => {
  const manifest = (name, version) => JSON.stringify({ name, version });
  const dir = repository({
    "package-lock.json": lockfile({ ...CLIENT, "node_modules/parent": { version: "1.0.0" }, "node_modules/parent/node_modules/lodash": { version: "4.99.0", inBundle: true }, "node_modules/@s/ok": { version: "1.0.0" }, "node_modules/other-platform": { version: "1.0.0", optional: true } }),
    "vendor/gallery-client/package.json": manifest("@cirrobio/gallery-client", "0.3.0"),
    "node_modules/.package-lock.json": "{}",
    "node_modules/@s/ok/package.json": manifest("@s/ok", "1.0.0"),
    "node_modules/parent/package.json": manifest("parent", "1.0.0"),
    "node_modules/parent/node_modules/lodash/package.json": manifest("lodash", "4.17.15"),
    "node_modules/parent/node_modules/hidden/package.json": manifest("hidden", "1.0.0"),
    "node_modules/@cirrobio/.keep": "",
  });
  symlinkSync("../../vendor/gallery-client", join(dir, "node_modules/@cirrobio/gallery-client"));
  symlinkSync("../vendor", join(dir, "node_modules/elsewhere"));
  assert.deepEqual(checkInstalled(dir), [
    "node_modules/elsewhere: a link the lockfile doesn't list.",
    "node_modules/parent/node_modules/hidden: hidden@1.0.0 is installed, and the lockfile lists nothing there.",
    "node_modules/parent/node_modules/lodash: lodash@4.17.15 is installed, and the lockfile lists lodash@4.99.0.",
  ]);
  mkdirSync(join(dir, "vendor/gallery-client/node_modules"));
  assert.match(checkInstalled(dir).at(-1), /vendor\/gallery-client\/node_modules: packages were installed/);
});

// npm ci installs a lockfile key as a path, following any symbolic link in it, so a key outside
// node_modules/ could write anywhere a committed link points.
test("refuses a lockfile key that isn't a path under node_modules", async () => {
  const entry = fromRegistry("is-number", "7.0.0", "sha512-is-number");
  const dir = repository({ "package-lock.json": lockfile({ "lib/node_modules/upload": entry, lib: entry, "node_modules/../x": entry, "node_modules/@scope/ok": fromRegistry("@scope/ok", "1.0.0", "sha512-@scope/ok") }) });
  assert.deepEqual((await checkLockfile(dir, registry)).problems, [
    "lib/node_modules/upload: not a node_modules/<package name> path, with a name by npm's rules, which is the only kind npm ci installs from the registry.",
    "lib: a folder no dependency links to; remove it from package-lock.json by running npm install.",
    "node_modules/../x: not a node_modules/<package name> path, with a name by npm's rules, which is the only kind npm ci installs from the registry.",
  ]);
});

// The registry decodes "lod%61sh" to "lodash", and npm installs that, while OSV-Scanner and the
// bill of materials would record "lod%61sh", which has no advisories.
test("refuses a name that isn't npm's, a name other than its path's, and an odd version", async () => {
  const dir = repository({ "package-lock.json": lockfile({
    "node_modules/lod%61sh": fromRegistry("lod%61sh", "4.17.20"),
    "node_modules/lodash": { ...fromRegistry("lod%61sh", "4.17.20"), name: "lod%61sh" },
    "node_modules/alias": { ...fromRegistry("real", "2.0.0"), name: "real" },
    "node_modules/.": fromRegistry(".", "1.0.0"),
    "node_modules/a/node_modules/..": fromRegistry("..", "1.0.0"),
    "node_modules/v": fromRegistry("v", "1.0.0%2e1"),
  }) });
  assert.deepEqual((await checkLockfile(dir, registry)).problems, [
    "node_modules/.: not a node_modules/<package name> path, with a name by npm's rules, which is the only kind npm ci installs from the registry.",
    "node_modules/a/node_modules/..: not a node_modules/<package name> path, with a name by npm's rules, which is the only kind npm ci installs from the registry.",
    "node_modules/alias: named real, not alias as its path says; aliases aren't accepted. \"npm ls alias --package-lock-only\" shows which package brings it in; upgrade or replace that one.",
    "node_modules/lod%61sh: not a node_modules/<package name> path, with a name by npm's rules, which is the only kind npm ci installs from the registry.",
    "node_modules/lodash: named lod%61sh, not lodash as its path says; aliases aren't accepted. \"npm ls lodash --package-lock-only\" shows which package brings it in; upgrade or replace that one.",
    "node_modules/v: its version isn't a plain semantic version.",
  ]);
});

// Read from its last "node_modules/", "node_modules/@node_modules/lodash" would be checked as
// lodash, while npm installs it and OSV-Scanner looks it up as @node_modules/lodash.
test("refuses node_modules as a scope or a name, and reads a scoped name whole", async () => {
  const lodash = fromRegistry("lodash", "4.17.15");
  const dir = repository({ "package-lock.json": lockfile({
    "node_modules/@node_modules/lodash": lodash,
    "node_modules/a/node_modules/@node_modules/lodash": lodash,
    "node_modules/node_modules": fromRegistry("node_modules", "1.0.0"),
    "node_modules/@s/b": { ...fromRegistry("@s/b", "1.0.0"), bundleDependencies: ["@u/kid"] },
    "node_modules/@s/b/node_modules/@t/c": fromRegistry("@t/c", "1.0.0"),
    "node_modules/@s/b/node_modules/@u/kid": { version: "1.0.0", inBundle: true },
    "": { name: "app", version: "1.0.0", inBundle: true },
    "node_modules/top": { version: "1.0.0", inBundle: true },
  }) });
  const lookups = [];
  const lookup = async (name, version) => {
    lookups.push(name);
    return { ...(await registry(name)), bundleDependencies: name === "@s/b" ? ["@u/kid"] : undefined };
  };
  assert.deepEqual((await checkLockfile(dir, lookup)).problems, [
    "node_modules/@node_modules/lodash: not a node_modules/<package name> path, with a name by npm's rules, which is the only kind npm ci installs from the registry.",
    "node_modules/a/node_modules/@node_modules/lodash: not a node_modules/<package name> path, with a name by npm's rules, which is the only kind npm ci installs from the registry.",
    "node_modules/node_modules: not a node_modules/<package name> path, with a name by npm's rules, which is the only kind npm ci installs from the registry.",
    "node_modules/top: marked as bundled, but the app itself bundles nothing.",
  ]);
  assert.deepEqual(lookups.sort(), ["@s/b", "@t/c"]);
});

test("refuses an integrity with a second hash, which npm would accept a tarball for", async () => {
  const dir = repository({ "package-lock.json": lockfile({ "node_modules/is-number": fromRegistry("is-number", "7.0.0", "sha512-is-number sha512-evil") }) });
  assert.deepEqual((await checkLockfile(dir, registry)).problems, ["node_modules/is-number: its integrity must be one hash."]);
});

test("accepts a bundled package only inside a registry package whose manifest bundles it", async () => {
  const bundler = async (name) => ({ ...(await registry(name)), bundleDependencies: name === "parent" ? ["kid"] : undefined });
  const ok = repository({ "package-lock.json": lockfile({
    "node_modules/parent": { ...fromRegistry("parent", "1.0.0"), bundleDependencies: ["kid"] },
    "node_modules/parent/node_modules/kid": { version: "1.0.0", inBundle: true },
    "node_modules/parent/node_modules/kid/node_modules/grandkid": { version: "1.0.0", inBundle: true },
  }) });
  assert.deepEqual((await checkLockfile(ok, bundler)).problems, []);
  const bad = repository({ "package-lock.json": lockfile({
    "node_modules/is-number": fromRegistry("is-number", "7.0.0"),
    "node_modules/parent": fromRegistry("parent", "1.0.0"),
    "node_modules/is-number/node_modules/sneaky": { version: "1.0.0", inBundle: true, resolved: "http://127.0.0.1:48711/sneaky.tgz", integrity: "sha512-x" },
    "node_modules/sneaky2": { version: "1.0.0", inBundle: true, resolved: "http://127.0.0.1:48711/sneaky2.tgz", integrity: "sha512-x" },
    "node_modules/sneaky3": { version: "1.0.0", inBundle: true },
    "node_modules/is-number/node_modules/unlisted": { version: "1.0.0", inBundle: true },
    "node_modules/parent/node_modules/other": { version: "1.0.0", inBundle: true },
  }) });
  const { problems } = await checkLockfile(bad, bundler);
  assert.deepEqual(problems.map((p) => p.split(":")[0]), ["node_modules/is-number/node_modules/sneaky", "node_modules/is-number/node_modules/unlisted", "node_modules/parent/node_modules/other", "node_modules/sneaky2", "node_modules/sneaky3"]);
  assert.match(problems[0], /own resolved or integrity/);
  assert.match(problems[4], /the app itself bundles nothing/);
  // npm installs another package for either of these, from the registry.
  const swapped = async (parent, kid) => (await checkLockfile(repository({ "package-lock.json": lockfile({ "node_modules/parent": { ...fromRegistry("parent", "1.0.0"), ...parent }, "node_modules/parent/node_modules/kid": { version: "1.0.0", inBundle: true, ...kid } }) }), bundler)).problems.join();
  assert.match(await swapped({ bundleDependencies: ["kid"] }, { name: "other-pkg" }), /named other-pkg, not kid/);
  assert.match(await swapped({}, {}), /doesn't list kid in node_modules\/parent's bundleDependencies/);
});

const osvPackage = (name, dev, groups = [], vulnerabilities = []) => ({
  package: { name, version: "1.0.0", ecosystem: "npm" },
  ...(dev ? { dependency_groups: ["dev"] } : {}),
  ...(groups.length ? { groups, vulnerabilities } : {}),
});

const named = (...names) => new Set(names.map((n) => `${n}@1.0.0`));

test("fails unless OSV-Scanner checked exactly the packages accepted", () => {
  const report = { results: [{ packages: [osvPackage("is-number", false)] }] };
  assert.deepEqual(readOsv(report, named("lodash")).problems, ["lodash@1.0.0: OSV-Scanner didn't check it.", "is-number@1.0.0: OSV-Scanner checked it, but the lockfile check didn't accept it."]);
  assert.equal(readOsv({}, named()).scan.passed, true);
});

test("fails on a high or critical advisory for any package, dev dependencies too", () => {
  const report = { results: [{ packages: [
    osvPackage("react", false),
    osvPackage("lodash", false, [{ ids: ["GHSA-a"], max_severity: "7.4" }, { ids: ["GHSA-b"], max_severity: "5.3" }]),
    osvPackage("minimist", true, [{ ids: ["GHSA-c"], max_severity: "9.8" }]),
  ] }] };
  const { scan, problems } = readOsv(report, named("react", "lodash", "minimist"));
  assert.equal(scan.passed, false);
  assert.deepEqual(scan.on, ["lockfile"]);
  assert.deepEqual(scan.packages, { production: 2, dev: 1 });
  assert.deepEqual(scan.advisories.production, { critical: 0, high: 1, lower: 1, unknown: 0 });
  assert.deepEqual(scan.advisories.dev, { critical: 1, high: 0, lower: 0, unknown: 0 });
  assert.deepEqual(problems, ["lodash@1.0.0: GHSA-a (high).", "minimist@1.0.0: GHSA-c (critical)."]);
  report.results[0].packages.splice(1, 2);
  assert.equal(readOsv(report, named("react")).scan.passed, true);
});

test("rates an advisory with no score by its own rating, counts one with none, and fails on a malicious package", () => {
  const { scan, problems } = readOsv({ results: [{ packages: [
    osvPackage("a", true, [{ ids: ["MAL-2026-1"], max_severity: "" }]),
    osvPackage("b", false, [{ ids: ["GHSA-d"], aliases: ["CVE-1"], max_severity: "" }], [{ id: "CVE-1", database_specific: { severity: "HIGH" } }]),
    osvPackage("c", false, [{ ids: ["OSV-e"], max_severity: "" }], [{ id: "OSV-e" }]),
  ] }] }, named("a", "b", "c"));
  assert.deepEqual(scan.advisories.production, { critical: 0, high: 1, lower: 0, unknown: 1 });
  assert.deepEqual(scan.advisories.dev, { critical: 1, high: 0, lower: 0, unknown: 0 });
  assert.deepEqual(problems, ["a@1.0.0: MAL-2026-1 (critical).", "b@1.0.0: GHSA-d (high)."]);
});

test("reads Gitleaks' findings for the source and the build", () => {
  assert.equal(readGitleaks({ source: [], build: [] }).scan.passed, true);
  const { scan, problems } = readGitleaks({ source: [], build: [{ RuleID: "github-pat", File: "/scan/assets/index.js", StartLine: 3, Secret: "REDACTED" }] });
  assert.deepEqual(scan.found, { source: 0, build: 1 });
  assert.deepEqual(scan.on, ["source", "build"]);
  assert.equal(scan.passed, false);
  assert.deepEqual(problems, ["build: assets/index.js:3: github-pat."]);
});

const QUERY = "/codeql/qlpacks/codeql/javascript-queries/2.5.2/Security/CWE-094/CodeInjection.ql";
const extracted = (...uris) => uris.map((uri) => ({ descriptor: { id: "js/diagnostics/successfully-extracted-files" }, locations: [{ physicalLocation: { artifactLocation: { uri } } }] }));
const sarif = (results, notifications = extracted("src/run.ts")) => ({ runs: [{
  tool: {
    driver: { name: "CodeQL", rules: [{ id: "js/quality" }] },
    extensions: [{ rules: [{ id: "js/code-injection", properties: { "security-severity": "9.3" } }, { id: "js/xss", properties: { "security-severity": "6.1" } }] }],
  },
  invocations: [{ toolExecutionNotifications: notifications }],
  results,
}] });

test("fails on a high or critical CodeQL security alert, suppressed or not", () => {
  const at = (ruleId, extra = {}) => ({ ruleId, locations: [{ physicalLocation: { artifactLocation: { uri: "src/run.ts" }, region: { startLine: 2 } } }], ...extra });
  const lower = readCodeql(sarif([at("js/xss"), at("js/quality")]), [QUERY], sourceOf(["src/run.ts"]));
  assert.deepEqual(lower.problems, []);
  assert.deepEqual(lower.scan.alerts, { critical: 0, high: 0, lower: 1 });
  assert.deepEqual(lower.scan.files, { code: 1, extracted: 1 });
  assert.equal(lower.scan.other, 1);
  const critical = readCodeql(sarif([at("js/code-injection", { suppressions: [{ kind: "inSource" }] })]), [QUERY], sourceOf(["src/run.ts"]));
  assert.equal(critical.scan.passed, false);
  assert.deepEqual(critical.problems, ["src/run.ts:2: js/code-injection (critical, 9.3)."]);
});

test("records an alert about a server kept busy without failing", () => {
  const report = sarif([{ ruleId: "js/resource-exhaustion", locations: [{ physicalLocation: { artifactLocation: { uri: "serve.mjs" } } }] }]);
  report.runs[0].tool = { driver: { rules: [{ id: "js/resource-exhaustion", properties: { "security-severity": "7.5" } }] } };
  const { scan } = readCodeql(report, [QUERY], sourceOf(["src/run.ts"]));
  assert.deepEqual([scan.passed, scan.allowed, scan.alerts.high], [true, 1, 0]);
});

const sourceOf = (code, unsupported = [], vendored = [], odd = []) => ({ code, unsupported, vendored, odd });

test("fails CodeQL when a file wasn't analysed, there was no code, or a query came from elsewhere", () => {
  const broken = { descriptor: { id: "js/diagnostics/extraction-errors" }, level: "error", message: { text: "Extraction failed" }, locations: [{ physicalLocation: { artifactLocation: { uri: "src/broken.ts" } } }] };
  const { problems } = readCodeql(sarif([], [...extracted("src/run.ts", "src/broken.ts"), broken]), [QUERY], sourceOf(["public/x.min.js", "src/broken.ts", "src/run.ts"], ["src/App.svelte"], ["vendor/node_modules"], ["src/x.js"]));
  assert.deepEqual(problems, [
    "src/broken.ts: CodeQL couldn't extract it: Extraction failed",
    "public/x.min.js: CodeQL didn't analyse it.",
    "src/App.svelte: an unsupported code file, which CodeQL can't analyse.",
    "src/x.js: a symbolic link or special file, which CodeQL doesn't follow.",
    "vendor/node_modules: a folder of installed packages in the source, which CodeQL skips.",
  ]);
  assert.match(readCodeql(sarif([], []), [QUERY], sourceOf([])).problems[0], /no JavaScript or TypeScript/);
  assert.match(readCodeql(sarif([]), ["/src/fake/X.ql"], sourceOf(["src/run.ts"])).problems[0], /outside the CodeQL bundle/);
});

test("lists the source's code files, code CodeQL can't read, installed packages, and links", () => {
  const dir = repository({
    "index.html": "", "src/a.tsx": "", "src/b.css": "", "src/c.ejs": "", "src/d.svelte": "", "src/e.coffee": "", "public/v.min.js": "",
    "public/f.wasm": "", "node_modules/x/i.js": "", "node_modules/x/m.wasm": "", "lib/node_modules/y/i.js": "", "bower_components/z/i.js": "",
    ".git/hooks/h.js": "", "outside/evil.js": "",
  });
  symlinkSync("../outside/evil.js", join(dir, "src/x.js"));
  symlinkSync("../outside", join(dir, "src/lib"));
  execFileSync("mkfifo", [join(dir, "src/pipe")]);
  assert.deepEqual(sourceFiles(dir), {
    code: ["index.html", "outside/evil.js", "public/v.min.js", "src/a.tsx", "src/c.ejs"],
    unsupported: ["public/f.wasm", "src/d.svelte", "src/e.coffee"],
    vendored: ["bower_components", "lib/node_modules"],
    odd: ["src/lib", "src/pipe", "src/x.js"],
  });
});
