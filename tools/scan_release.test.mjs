// Tests for scan_release.mjs's licence check and its reading of each tool's output. Running the
// tools themselves needs Docker; docs/publishing-gallery-apps.md says how. Run: node --test tools/
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkLicence, readClamav, readCodeql, readGitleaks, readOsv } from "./scan_release.mjs";

const licenceText = (id) => readFileSync(new URL(`./licences/${id}.txt`, import.meta.url), "utf8");

function repository(files) {
  const dir = mkdtempSync(join(tmpdir(), "repo-"));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return dir;
}

test("accepts an open-source licence however it is laid out, with its own copyright line", () => {
  const mit = licenceText("MIT").replace("Copyright (c) <year> <copyright holders>", "Copyright (c) 2026 Example Lab").replace(/\n(?=\S)/g, " ");
  const { scan, problems } = checkLicence(repository({ "LICENSE.md": `# ${mit}` }), "abc123");
  assert.deepEqual(problems, []);
  assert.equal(scan.passed, true);
  assert.equal(scan.licence, "MIT");
  assert.equal(scan.file, "LICENSE.md");
  assert.equal(scan.version, "abc123");
  assert.equal(checkLicence(repository({ COPYING: licenceText("GPL-3.0-only") }), "x").scan.licence, "GPL-3.0-only");
});

test("refuses no licence, other text, and source-available licences close to an open one", () => {
  assert.match(checkLicence(repository({ "README.md": "# App" }), "x").problems[0], /No licence file/);
  assert.equal(checkLicence(repository({ LICENSE: "Copyright 2026 Example Lab. All rights reserved. Do not copy." }), "x").scan.passed, false);
  for (const id of ["SSPL-1.0", "BUSL-1.1", "Elastic-2.0"]) {
    const { scan, problems } = checkLicence(repository({ LICENSE: licenceText(id) }), "x");
    assert.equal(scan.passed, false, id);
    assert.match(problems[0], new RegExp(`closest: ${id}`));
  }
});

test("ignores a licence file that is a symbolic link", () => {
  const dir = repository({ "real.txt": licenceText("MIT") });
  symlinkSync(join(dir, "real.txt"), join(dir, "LICENSE"));
  assert.equal(checkLicence(dir, "x").scan.passed, false);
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

const osvPackage = (name, dev, groups = [], vulnerabilities = []) => ({
  package: { name, version: "1.0.0", ecosystem: "npm" },
  ...(dev ? { dependency_groups: ["dev"] } : {}),
  ...(groups.length ? { groups, vulnerabilities } : {}),
});

test("fails on a high or critical advisory for a shipped package, not a dev dependency", () => {
  const report = { results: [{ packages: [
    osvPackage("react", false),
    osvPackage("lodash", false, [{ ids: ["GHSA-a"], max_severity: "7.4" }, { ids: ["GHSA-b"], max_severity: "5.3" }]),
    osvPackage("minimist", true, [{ ids: ["GHSA-c"], max_severity: "9.8" }]),
  ] }] };
  const { scan, problems } = readOsv(report);
  assert.equal(scan.passed, false);
  assert.deepEqual(scan.packages, { shipped: 2, dev: 1 });
  assert.deepEqual(scan.advisories.shipped, { critical: 0, high: 1, lower: 1, unknown: 0 });
  assert.deepEqual(scan.advisories.dev, { critical: 1, high: 0, lower: 0, unknown: 0 });
  assert.deepEqual(problems, ["lodash@1.0.0: GHSA-a (high)."]);
  report.results[0].packages.splice(1, 1);
  assert.equal(readOsv(report).scan.passed, true);
});

test("rates an advisory with no score by its own rating, and a malicious package as critical", () => {
  const { scan, problems } = readOsv({ results: [{ packages: [
    osvPackage("a", false, [{ ids: ["MAL-2026-1"], max_severity: "" }]),
    osvPackage("b", false, [{ ids: ["GHSA-d"], aliases: ["CVE-1"], max_severity: "" }], [{ id: "CVE-1", database_specific: { severity: "HIGH" } }]),
    osvPackage("c", false, [{ ids: ["OSV-e"], max_severity: "" }], [{ id: "OSV-e" }]),
  ] }] });
  assert.deepEqual(scan.advisories.shipped, { critical: 1, high: 1, lower: 0, unknown: 1 });
  assert.equal(problems.length, 2);
});

test("reads Gitleaks' findings", () => {
  assert.equal(readGitleaks([]).scan.passed, true);
  const { scan, problems } = readGitleaks([{ RuleID: "github-pat", File: "/src/src/key.ts", StartLine: 3, Secret: "REDACTED" }]);
  assert.equal(scan.found, 1);
  assert.equal(scan.passed, false);
  assert.deepEqual(problems, ["src/key.ts:3: github-pat."]);
});

test("fails on a high or critical CodeQL security alert, suppressed or not", () => {
  const sarif = (results) => ({ runs: [{
    tool: {
      driver: { name: "CodeQL", rules: [{ id: "js/quality" }] },
      extensions: [{ rules: [{ id: "js/code-injection", properties: { "security-severity": "9.3" } }, { id: "js/xss", properties: { "security-severity": "6.1" } }] }],
    },
    results,
  }] });
  const at = (ruleId, extra = {}) => ({ ruleId, locations: [{ physicalLocation: { artifactLocation: { uri: "src/run.ts" }, region: { startLine: 2 } } }], ...extra });
  const lower = readCodeql(sarif([at("js/xss"), at("js/quality")]));
  assert.equal(lower.scan.passed, true);
  assert.deepEqual(lower.scan.alerts, { critical: 0, high: 0, lower: 1 });
  assert.equal(lower.scan.other, 1);
  const critical = readCodeql(sarif([at("js/code-injection", { suppressions: [{ kind: "inSource" }] })]));
  assert.equal(critical.scan.passed, false);
  assert.deepEqual(critical.problems, ["src/run.ts:2: js/code-injection (critical, 9.3)."]);
});
