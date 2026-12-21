// Tests for scan_release.mjs's licence and lockfile checks and its reading of each tool's output.
// Running the tools themselves needs Docker; docs/publishing-gallery-apps.md says how. Run: node --test tools/
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkLicence, checkLockfile, readClamav, readCodeql, readGitleaks, readOsv, REGISTRY, sourceFiles } from "./scan_release.mjs";

// A licence's text from its SPDX template: each variable part as the template gives it, and the
// optional parts kept.
const licenceText = (id) => readFileSync(new URL(`./licences/${id}.template.txt`, import.meta.url), "utf8")
  .replace(/<<var;.*?original="(.*?)";match=.*?">>/g, "$1")
  .replace(/<<(begin|end)Optional>>/g, "");
const mit = licenceText("MIT").replace("Copyright (c) <year> <copyright holders>", "Copyright (c) 2026 Example Lab");

function repository(files) {
  const dir = mkdtempSync(join(tmpdir(), "repo-"));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}

// A repository with these files, and package.json's "license".
const licensed = (license, files) => repository({ "package.json": JSON.stringify({ name: "app", license }), ...files });

test("accepts the gallery app template's LICENSE as MIT, placeholders and all", () => {
  const template = readFileSync(new URL("../templates/gallery-app/repository/LICENSE", import.meta.url), "utf8");
  const { scan, problems } = checkLicence(licensed("MIT", { LICENSE: template }), "x");
  assert.deepEqual(problems, []);
  assert.deepEqual(scan.files, { LICENSE: "MIT" });
});

test("accepts each open-source licence's text, laid out any way, with its own copyright notices", () => {
  const markdown = `# MIT License\n${mit.replace(/^MIT License\n/, "").replace(/, /g, ",\n  ").replace(/"AS IS"/, "**“AS IS”**")}`;
  const { scan, problems } = checkLicence(licensed("(MIT OR Apache-2.0)", { "LICENSE.md": markdown, "LICENSE-APACHE": licenceText("Apache-2.0") }), "abc123");
  assert.deepEqual(problems, []);
  assert.equal(scan.passed, true);
  assert.deepEqual(scan.files, { "LICENSE-APACHE": "Apache-2.0", "LICENSE.md": "MIT" });
  assert.deepEqual(scan.on, ["source"]);
  assert.equal(scan.version, "abc123");
  for (const id of ["0BSD", "AGPL-3.0-only", "BSD-2-Clause", "BSD-3-Clause", "BSL-1.0", "EPL-2.0", "GPL-2.0-only", "GPL-3.0-only", "ISC", "LGPL-2.1-only", "LGPL-3.0-only", "MPL-2.0", "Unlicense", "Zlib"]) {
    assert.deepEqual(checkLicence(licensed(id, { COPYING: licenceText(id) }), "x").problems, [], id);
  }
  const bsd = licenceText("BSD-3-Clause").replace("Neither the name of the copyright holder", "Neither the name of Example Lab");
  assert.equal(checkLicence(licensed("BSD-3-Clause", { LICENSE: bsd }), "x").scan.passed, true);
  for (const notice of ["Copyright (c) 2019-2026 Example Lab, Inc. All rights reserved.", "Copyright 2026 Søren Ågård <soren@example.org>", "© 2024, 2026 The Example Authors.", "Copyright (c) 2026 Example Lab GmbH", "Copyright 2026 Example Lab, and contributors", "Copyright (c) 2009 The Go Authors. All rights reserved.", "Copyright (c) Meta Platforms, Inc. and affiliates.", "Copyright (C) 2026 Example Lab, Inc. <https://example.org/>"]) {
    assert.deepEqual(checkLicence(licensed("MIT", { LICENSE: mit.replace("Copyright (c) 2026 Example Lab", notice) }), "x").problems, [], notice);
  }
  const apache = checkLicence(licensed("Apache-2.0", { LICENSE: licenceText("Apache-2.0"), NOTICE: "Example Viewer\nCopyright 2026 Example Lab\n\nThis product includes software developed by Example Lab.\n" }), "x");
  assert.deepEqual(apache.problems, []);
  assert.deepEqual(apache.scan.files, { LICENSE: "Apache-2.0", NOTICE: "NOTICE" });
});

test("refuses a licence with a word added, and any licence file that isn't one", () => {
  const refused = (files, license = "MIT") => checkLicence(licensed(license, files), "x");
  assert.match(refused({ "README.md": "# App" }).problems[0], /No licence file/);
  assert.equal(refused({ LICENSE: "Copyright 2026 Example Lab. All rights reserved. Do not copy." }).scan.passed, false);
  assert.equal(refused({ LICENSE: `${mit}\nYou may not sell the Software.\n` }).scan.passed, false);
  assert.equal(refused({ LICENSE: `You may not sell the Software.\n${mit}` }).scan.passed, false);
  assert.equal(refused({ LICENSE: mit.replace("Example Lab", "Example Lab. Commercial use is not permitted.") }).scan.passed, false);
  assert.equal(refused({ LICENSE: mit.replace("Example Lab", "Example Lab. Any redistribution requires a paid agreement with Example Lab, and all rights to deploy are reserved.") }).scan.passed, false);
  assert.equal(refused({ LICENSE: mit.replace("Copyright (c) 2026 Example Lab", "Copyright (c) 2026 Example Lab\nCopyright (c) 2026 Acme, whose resale terms apply") }).scan.passed, false);
  assert.equal(refused({ LICENSE: mit.replace("THE AUTHORS OR COPYRIGHT HOLDERS", "THE AUTHORS, WHO FORBID RESALE,") }).scan.passed, false);
  // A holder followed by a comma and anything but a company suffix isn't a plain notice.
  for (const holder of ["Acme, noncommercial academic research exclusively, redistribution forbidden", "Acme, for use on Tuesdays", "Acme (see below)", "Acme <a b>", "<free for hobbyists>", "[see TERMS]", "Acme <x>, Inc"]) {
    assert.equal(refused({ LICENSE: mit.replace("Copyright (c) 2026 Example Lab", `Copyright (c) 2026 ${holder}`) }).scan.passed, false, holder);
  }
  const commonsClause = "\n\"Commons Clause\" License Condition v1.0\n\nWithout limiting other conditions in the License, the grant of rights under the License will not include, and the License does not grant to you, the right to Sell the Software.\n";
  assert.equal(refused({ LICENSE: licenceText("Apache-2.0") + commonsClause }, "Apache-2.0").scan.passed, false);
  const beside = refused({ LICENSE: mit, "LICENSE.proprietary": "All rights reserved." });
  assert.equal(beside.scan.passed, false);
  assert.deepEqual(beside.scan.files, { LICENSE: "MIT" });
  assert.match(beside.problems[0], /^LICENSE\.proprietary: not the text/);
});

test("refuses a sentence in look-alike letters, which the word comparison can't see", () => {
  const smallCapitals = "ʏᴏᴜ ᴍᴀʏ ɴᴏᴛ sᴇʟʟ ᴛʜᴇ sᴏꜰᴛᴡᴀʀᴇ.";
  assert.match(checkLicence(licensed("MIT", { LICENSE: `${mit}\n${smallCapitals}\n` }), "x").problems[0], /letters outside ASCII/);
});

test("refuses terms in other files at the top of the repository, and a NOTICE outside Apache-2.0", () => {
  for (const name of ["LICENSING.md", "NOTICE", "PATENTS", "EULA", "TERMS.txt", "COPYRIGHT", "LEGAL.md"]) {
    const { scan, problems } = checkLicence(licensed("MIT", { LICENSE: mit, [name]: "Not for commercial use.\n" }), "x");
    assert.equal(scan.passed, false, name);
    assert.equal(problems.length, 1, name);
  }
  // A COPYRIGHT file may hold only copyright notices.
  const copyright = checkLicence(licensed("MIT", { LICENSE: mit, COPYRIGHT: "Copyright 2026 Acme.\n\nThis software is for evaluation; any commercial deployment requires a paid license from Acme.\n" }), "x");
  assert.deepEqual(copyright.problems, ["COPYRIGHT: a COPYRIGHT file holds copyright notices only, one to a line."]);
  const notices = checkLicence(licensed("MIT", { LICENSE: mit, COPYRIGHT: "Copyright 2026 Example Lab\nCopyright (c) 2025 Acme, Inc.\n" }), "x");
  assert.deepEqual([notices.problems, notices.scan.files], [[], { COPYRIGHT: "COPYRIGHT", LICENSE: "MIT" }]);
  assert.match(checkLicence(licensed("MIT", { COPYRIGHT: "Copyright 2026 Example Lab\n" }), "x").problems[0], /^No licence file/);
  const notice = checkLicence(licensed("Apache-2.0", { LICENSE: licenceText("Apache-2.0"), NOTICE: "This product may not be sold.\n" }), "x");
  assert.match(notice.problems[0], /^NOTICE: a NOTICE file holds attribution only/);
});

test("refuses a package.json licence that isn't the licence found", () => {
  assert.match(checkLicence(licensed("Apache-2.0", { LICENSE: mit }), "x").problems[0], /must be "MIT"/);
  assert.match(checkLicence(repository({ "package.json": "{}", LICENSE: mit }), "x").problems[0], /not missing/);
  assert.match(checkLicence(licensed("MIT", { LICENSE: mit, COPYING: licenceText("GPL-3.0-only") }), "x").problems[0], /must be "\(GPL-3\.0-only OR MIT\)"/);
});

test("refuses a licence file that is a symbolic link", () => {
  const dir = licensed("MIT", { "real.txt": mit });
  symlinkSync(join(dir, "real.txt"), join(dir, "LICENSE"));
  assert.match(checkLicence(dir, "x").problems[0], /must be a file/);
});

const clamav = (found) => `ClamAV 1.5.5/28217/Sun Dec 20 06:27:02 2026
${found ? "/scan/assets/x.js: Eicar-Test-Signature FOUND\n" : ""}
----------- SCAN SUMMARY -----------
Known viruses: 3627519
Scanned files: 4
Infected files: ${found ? 1 : 0}
`;

test("reads ClamAV's output", () => {
  const clean = readClamav(clamav(false));
  assert.equal(clean.scan.passed, true);
  assert.equal(clean.scan.database, 28217);
  assert.equal(clean.scan.files, 4);
  const infected = readClamav(clamav(true));
  assert.equal(infected.scan.passed, false);
  assert.deepEqual(infected.problems, ["assets/x.js: Eicar-Test-Signature FOUND"]);
  assert.throws(() => readClamav("ERROR: Can't open file"), /wasn't understood/);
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
  assert.equal(problems.length, 10);
  assert.match((await checkLockfile(repository({ "package-lock.json": lockfile({}, { lockfileVersion: 1 }) }))).problems[0], /lockfileVersion 1/);
});

// npm ci installs a lockfile key as a path, following any symbolic link in it, so a key outside
// node_modules/ could write anywhere a committed link points.
test("refuses a lockfile key that isn't a path under node_modules", async () => {
  const entry = fromRegistry("is-number", "7.0.0", "sha512-is-number");
  const dir = repository({ "package-lock.json": lockfile({ "lib/node_modules/upload": entry, lib: entry, "node_modules/../x": entry, "node_modules/@scope/ok": fromRegistry("@scope/ok", "1.0.0", "sha512-@scope/ok") }) });
  assert.deepEqual((await checkLockfile(dir, registry)).problems, [
    "lib/node_modules/upload: not a node_modules/<package name> path, with a name by npm's rules, which is the only kind npm ci installs from the registry.",
    "lib: not a node_modules/<package name> path, with a name by npm's rules, which is the only kind npm ci installs from the registry.",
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
    "node_modules/alias: named real, not alias as its path says; aliases aren't accepted.",
    "node_modules/lod%61sh: not a node_modules/<package name> path, with a name by npm's rules, which is the only kind npm ci installs from the registry.",
    "node_modules/lodash: named lod%61sh, not lodash as its path says; aliases aren't accepted.",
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
    "node_modules/@s/b": fromRegistry("@s/b", "1.0.0"),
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
    "node_modules/parent": fromRegistry("parent", "1.0.0"),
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
});

const osvPackage = (name, dev, groups = [], vulnerabilities = []) => ({
  package: { name, version: "1.0.0", ecosystem: "npm" },
  ...(dev ? { dependency_groups: ["dev"] } : {}),
  ...(groups.length ? { groups, vulnerabilities } : {}),
});

test("fails on a high or critical advisory for any package, dev dependencies too", () => {
  const report = { results: [{ packages: [
    osvPackage("react", false),
    osvPackage("lodash", false, [{ ids: ["GHSA-a"], max_severity: "7.4" }, { ids: ["GHSA-b"], max_severity: "5.3" }]),
    osvPackage("minimist", true, [{ ids: ["GHSA-c"], max_severity: "9.8" }]),
  ] }] };
  const { scan, problems } = readOsv(report);
  assert.equal(scan.passed, false);
  assert.deepEqual(scan.on, ["lockfile"]);
  assert.deepEqual(scan.packages, { production: 2, dev: 1 });
  assert.deepEqual(scan.advisories.production, { critical: 0, high: 1, lower: 1, unknown: 0 });
  assert.deepEqual(scan.advisories.dev, { critical: 1, high: 0, lower: 0, unknown: 0 });
  assert.deepEqual(problems, ["lodash@1.0.0: GHSA-a (high).", "minimist@1.0.0: GHSA-c (critical)."]);
  report.results[0].packages.splice(1, 2);
  assert.equal(readOsv(report).scan.passed, true);
});

test("rates an advisory with no score by its own rating, counts one with none, and fails on a malicious package", () => {
  const { scan, problems } = readOsv({ results: [{ packages: [
    osvPackage("a", true, [{ ids: ["MAL-2026-1"], max_severity: "" }]),
    osvPackage("b", false, [{ ids: ["GHSA-d"], aliases: ["CVE-1"], max_severity: "" }], [{ id: "CVE-1", database_specific: { severity: "HIGH" } }]),
    osvPackage("c", false, [{ ids: ["OSV-e"], max_severity: "" }], [{ id: "OSV-e" }]),
  ] }] });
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
