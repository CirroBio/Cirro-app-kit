// Tests for scan_release.mjs's licence and lockfile checks and its reading of each tool's output.
// Running the tools themselves needs Docker; docs/publishing-gallery-apps.md says how. Run: node --test tools/
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkLicence, checkLockfile, codeFiles, readClamav, readCodeql, readGitleaks, readOsv, REGISTRY } from "./scan_release.mjs";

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

test("accepts each open-source licence's text, laid out any way, with its own copyright lines", () => {
  const markdown = `# MIT License\n${mit.replace(/^MIT License\n/, "").replace(/, /g, ",\n  ").replace(/"AS IS"/, "**“AS IS”**")}`;
  const { scan, problems } = checkLicence(repository({ "LICENSE.md": markdown, "LICENSE-APACHE": licenceText("Apache-2.0") }), "abc123");
  assert.deepEqual(problems, []);
  assert.equal(scan.passed, true);
  assert.deepEqual(scan.files, { "LICENSE-APACHE": "Apache-2.0", "LICENSE.md": "MIT" });
  assert.deepEqual(scan.on, ["source"]);
  assert.equal(scan.version, "abc123");
  for (const id of ["0BSD", "AGPL-3.0-only", "BSD-2-Clause", "BSD-3-Clause", "BSL-1.0", "EPL-2.0", "GPL-2.0-only", "GPL-3.0-only", "ISC", "LGPL-2.1-only", "LGPL-3.0-only", "MPL-2.0", "Unlicense", "Zlib"]) {
    assert.deepEqual(checkLicence(repository({ COPYING: licenceText(id) }), "x").scan.files, { COPYING: id }, id);
  }
  const bsd = licenceText("BSD-3-Clause").replace("Neither the name of the copyright holder", "Neither the name of Example Lab");
  assert.equal(checkLicence(repository({ LICENSE: bsd }), "x").scan.passed, true);
});

test("refuses a licence with a word added, and any licence file that isn't one", () => {
  const refused = (files) => checkLicence(repository(files), "x");
  assert.match(refused({ "README.md": "# App" }).problems[0], /No licence file/);
  assert.equal(refused({ LICENSE: "Copyright 2026 Example Lab. All rights reserved. Do not copy." }).scan.passed, false);
  assert.equal(refused({ LICENSE: `${mit}\nYou may not sell the Software.\n` }).scan.passed, false);
  assert.equal(refused({ LICENSE: `You may not sell the Software.\n${mit}` }).scan.passed, false);
  assert.equal(refused({ LICENSE: mit.replace("Example Lab", "Example Lab. Commercial use is not permitted.") }).scan.passed, false);
  assert.equal(refused({ LICENSE: mit.replace("THE AUTHORS OR COPYRIGHT HOLDERS", "THE AUTHORS, WHO FORBID RESALE,") }).scan.passed, false);
  const commonsClause = "\n\"Commons Clause\" License Condition v1.0\n\nWithout limiting other conditions in the License, the grant of rights under the License will not include, and the License does not grant to you, the right to Sell the Software.\n";
  assert.equal(refused({ LICENSE: licenceText("Apache-2.0") + commonsClause }).scan.passed, false);
  const beside = refused({ LICENSE: mit, "LICENSE.proprietary": "All rights reserved." });
  assert.equal(beside.scan.passed, false);
  assert.deepEqual(beside.scan.files, { LICENSE: "MIT" });
  assert.match(beside.problems[0], /^LICENSE\.proprietary: not the text/);
});

test("refuses a licence file that is a symbolic link", () => {
  const dir = repository({ "real.txt": mit });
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
const registry = async (name) => ({ integrity: `sha512-${name}` });

test("accepts a lockfile whose packages are the registry's", async () => {
  const dir = repository({ "package-lock.json": lockfile({
    "node_modules/react": fromRegistry("react", "19.3.1"),
    "node_modules/@vitejs/plugin-react": { ...fromRegistry("@vitejs/plugin-react", "6.1.2"), dev: true },
    "node_modules/b/node_modules/react": fromRegistry("react", "19.3.1"),
    "node_modules/bundled": { version: "1.0.0", inBundle: true },
    "node_modules/old": fromRegistry("old", "0.1.0", "sha1-X5lRxfJ8lF0MB8T5NNPXJAMyK6g="),
    "node_modules/alias": { ...fromRegistry("real", "2.0.0"), name: "real" },
  }) });
  const lookups = [];
  const result = await checkLockfile(dir, async (name, version) => {
    lookups.push(`${name}@${version}`);
    return name === "old" ? { shasum: "5f9951c5f27c945d0c07c4f934d3d72403322ba8" } : registry(name);
  });
  assert.deepEqual(result.problems, []);
  assert.equal(result.packages, 4);
  assert.deepEqual(lookups.sort(), ["@vitejs/plugin-react@6.1.2", "old@0.1.0", "react@19.3.1", "real@2.0.0"]);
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
    return name === "forged" ? { integrity: "sha512-the-real-one" } : registry(name);
  });
  const about = (start) => problems.filter((p) => p.startsWith(start));
  for (const start of ["npm-shrinkwrap.json:", "yarn.lock:", "node_modules/git:", "node_modules/tarball:", "node_modules/swapped:", "node_modules/http:", "node_modules/local:", "node_modules/nohash:", "node_modules/forged:", "node_modules/gone:"]) {
    assert.equal(about(start).length, 1, start);
  }
  assert.equal(problems.length, 10);
  assert.match((await checkLockfile(repository({ "package-lock.json": lockfile({}, { lockfileVersion: 1 }) }))).problems[0], /lockfileVersion 1/);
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
  const lower = readCodeql(sarif([at("js/xss"), at("js/quality")]), [QUERY], ["src/run.ts"]);
  assert.deepEqual(lower.problems, []);
  assert.deepEqual(lower.scan.alerts, { critical: 0, high: 0, lower: 1 });
  assert.deepEqual(lower.scan.files, { code: 1, extracted: 1 });
  assert.equal(lower.scan.other, 1);
  const critical = readCodeql(sarif([at("js/code-injection", { suppressions: [{ kind: "inSource" }] })]), [QUERY], ["src/run.ts"]);
  assert.equal(critical.scan.passed, false);
  assert.deepEqual(critical.problems, ["src/run.ts:2: js/code-injection (critical, 9.3)."]);
});

test("fails CodeQL when a file wasn't analysed, there was no code, or a query came from elsewhere", () => {
  const broken = { descriptor: { id: "js/diagnostics/extraction-errors" }, level: "error", message: { text: "Extraction failed" }, locations: [{ physicalLocation: { artifactLocation: { uri: "src/broken.ts" } } }] };
  const { problems } = readCodeql(sarif([], [...extracted("src/run.ts", "src/broken.ts"), broken]), [QUERY], ["public/x.min.js", "src/broken.ts", "src/run.ts"]);
  assert.deepEqual(problems, ["src/broken.ts: CodeQL couldn't extract it: Extraction failed", "public/x.min.js: CodeQL didn't analyse it."]);
  assert.match(readCodeql(sarif([], []), [QUERY], []).problems[0], /no JavaScript or TypeScript/);
  assert.match(readCodeql(sarif([]), ["/src/fake/X.ql"], ["src/run.ts"]).problems[0], /outside the CodeQL bundle/);
  const dir = repository({ "index.html": "", "src/a.tsx": "", "src/b.css": "", "node_modules/x/i.js": "", "public/v.min.js": "" });
  assert.deepEqual(codeFiles(dir), ["index.html", "public/v.min.js", "src/a.tsx"]);
});
