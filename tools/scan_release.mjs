#!/usr/bin/env node
// Scans a gallery app's release before it is signed: the results go into the release's
// cirro-app.json as "release.scans", with an SPDX bill of materials beside it. Run by the publish
// job of .github/workflows/release-gallery-app.yml; see docs/publishing-gallery-apps.md.
//
//   node scan_release.mjs --source <the repository at the tag> --build <build folder> \
//        --out <folder> --name <owner/repo> --version <tag> --kit-commit <App Kit sha>
//
// Writes <out>/scans.json and <out>/sbom.spdx.json, prints a summary, and exits 1 if any scan fails.
//
//   malware        ClamAV on the build, with a database updated at the start
//   dependencies   OSV-Scanner on package-lock.json: fails on a high or critical advisory, or a
//                  malicious-package report, for a package the build ships (not a dev dependency)
//   secrets        Gitleaks on the source
//   code           CodeQL on the source (javascript-typescript, no build): fails on a high or
//                  critical security alert
//   licence        the source's licence file must match an open-source licence's text
//
// Each tool runs in a container image pinned by digest (CodeQL from a bundle pinned by sha256),
// with the source and build mounted read-only. None of them runs anything from the app: no npm
// scripts, no build. The app's own settings for the tools are ignored: osv-scanner.toml,
// .gitleaks.toml, .gitleaksignore, gitleaks:allow comments, and CodeQL's suppression comments.
//
// Needs Node 18 or later, Docker, and tar with zstd.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Images are pinned by their linux/amd64 manifest digest, the image GitHub's hosted runners run.
export const TOOLS = {
  clamav: { tool: "ClamAV", version: "1.5.5", image: "docker.io/clamav/clamav@sha256:8681c5ff4167d092926bf9a677d55a52d495850b64284407292f75b81d79c78e" },
  osv: { tool: "OSV-Scanner", version: "2.8.0", image: "ghcr.io/google/osv-scanner@sha256:50fc3820dc8119bb4475c8d2ae4a0c9483b66335595a9e0efa4dad230faa5b90" },
  gitleaks: { tool: "Gitleaks", version: "8.30.1", image: "ghcr.io/gitleaks/gitleaks@sha256:b109bc5f8f76a38196a3e413704fc5b9e3c32360bce4e4b603bd6f45b3721dbb" },
  syft: { tool: "Syft", version: "1.58.0", image: "docker.io/anchore/syft@sha256:e96d72ce7bc45d33395174ad37c1569433ec07e8aa162c2f36f94f51a8b2f42f" },
  codeql: {
    tool: "CodeQL",
    version: "2.27.7",
    bundle: "https://github.com/github/codeql-action/releases/download/codeql-bundle-v2.27.7/codeql-bundle-javascript-linux64.tar.zst",
    sha256: "89ebdf1db6e4ef18e0e7a0112e04f085b5e01b75ac5341121ce75caab654b680",
    // Node 22 on Debian, to run the bundle in: CodeQL's TypeScript extractor needs Node.
    image: "docker.io/library/node@sha256:3f85f6ebae3420802287ac84c5d8f12390b5b594d1348c23940151ea59a2e3e6",
    suite: "codeql/javascript-queries:codeql-suites/javascript-code-scanning.qls",
  },
};

// The licences accepted as open source, by the SPDX file each is matched against, and texts that
// are close copies of one but aren't open source, so a near-copy matches them instead.
const OPEN_SOURCE = ["0BSD", "AGPL-3.0-only", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "BSL-1.0", "EPL-2.0", "GPL-2.0-only", "GPL-3.0-only", "ISC", "LGPL-2.1-only", "LGPL-3.0-only", "MIT", "MPL-2.0", "Unlicense", "Zlib"];
const NOT_OPEN_SOURCE = ["BUSL-1.1", "Elastic-2.0", "SSPL-1.0"];
const LICENCES = join(dirname(fileURLToPath(import.meta.url)), "licences");
const LICENCE_FILE = /^(licen[cs]e|copying|unlicense)([.-].*)?$/i;
export const MIN_SIMILARITY = 0.9;

export const BOM = "sbom.spdx.json";
const HIGH = 7.0;
const CRITICAL = 9.0;

class Refusal extends Error {}

// The words of a licence text, as a set: case, punctuation, URLs and copyright lines (whose
// holders and years vary) left out, so the same licence matches however it was laid out.
function licenceWords(text) {
  return new Set(text.toLowerCase()
    .replace(/^\s*(copyright\b|\(c\)|©).*$/gm, " ")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/licence/g, "license")
    .split(/[^a-z0-9]+/)
    .filter(Boolean));
}

// Sørensen–Dice similarity of two word sets: 1 for the same words, 0 for none in common.
function similarity(a, b) {
  let shared = 0;
  for (const w of a) if (b.has(w)) shared += 1;
  return (2 * shared) / (a.size + b.size);
}

let templates;
function licenceTemplates() {
  templates ??= [...OPEN_SOURCE, ...NOT_OPEN_SOURCE].map((id) => ({ id, words: licenceWords(readFileSync(join(LICENCES, `${id}.txt`), "utf8")) }));
  return templates;
}

// The best-matching licence of each licence file at the top of `dir`.
export function detectLicences(dir) {
  const found = [];
  for (const name of readdirSync(dir).sort()) {
    if (!LICENCE_FILE.test(name)) continue;
    const path = join(dir, name);
    if (!lstatSync(path).isFile()) continue;
    const words = licenceWords(readFileSync(path, "utf8"));
    let best = { id: null, similarity: 0 };
    for (const t of licenceTemplates()) {
      const s = similarity(words, t.words);
      if (s > best.similarity) best = { id: t.id, similarity: s };
    }
    found.push({ file: name, ...best });
  }
  return found;
}

export function checkLicence(dir, kitCommit) {
  const found = detectLicences(dir);
  const open = found.find((f) => f.similarity >= MIN_SIMILARITY && OPEN_SOURCE.includes(f.id));
  const scan = { tool: "App Kit licence check", version: kitCommit, passed: Boolean(open) };
  if (open) Object.assign(scan, { licence: open.id, file: open.file, similarity: Number(open.similarity.toFixed(3)) });
  const problems = open ? [] : found.length
    ? found.map((f) => `${f.file}: not an open-source licence (closest: ${f.id}, ${f.similarity.toFixed(2)} similar; at least ${MIN_SIMILARITY} to an open-source licence is needed).`)
    : ["No licence file (LICENSE, LICENCE, COPYING or UNLICENSE) at the top of the repository."];
  return { scan, problems };
}

// clamscan's output: its --version line, the files it found something in, and its summary.
export function readClamav(text) {
  const version = text.match(/^ClamAV ([\d.]+)\/(\d+)\//m);
  const scanned = text.match(/^Scanned files: (\d+)$/m);
  const infected = text.match(/^Infected files: (\d+)$/m);
  if (!version || !scanned || !infected) throw new Error(`ClamAV's output wasn't understood:\n${text}`);
  const problems = text.split("\n").filter((l) => l.endsWith(" FOUND")).map((l) => l.replace(/^\/scan\//, ""));
  const found = Number(infected[1]);
  return {
    scan: { ...TOOLS.clamav, version: version[1], database: Number(version[2]), passed: found === 0 && problems.length === 0, files: Number(scanned[1]), found },
    problems,
  };
}

const noSeverities = () => ({ critical: 0, high: 0, lower: 0, unknown: 0 });

// One OSV group (an advisory and its aliases): its severity, from the highest CVSS score OSV gives,
// or else the advisory's own rating. A malicious-package report (MAL-) is critical.
function advisorySeverity(group, vulnerabilities) {
  if (group.ids.some((id) => id.startsWith("MAL-"))) return "critical";
  const score = Number.parseFloat(group.max_severity);
  if (Number.isFinite(score)) return score >= CRITICAL ? "critical" : score >= HIGH ? "high" : "lower";
  const ids = new Set([...group.ids, ...(group.aliases ?? [])]);
  const rated = vulnerabilities.filter((v) => ids.has(v.id)).map((v) => String(v.database_specific?.severity ?? "").toUpperCase());
  if (rated.includes("CRITICAL")) return "critical";
  if (rated.includes("HIGH")) return "high";
  return rated.some((r) => r === "MODERATE" || r === "MEDIUM" || r === "LOW") ? "lower" : "unknown";
}

// osv-scanner's JSON (with --all-packages). A package is a dev dependency when the lockfile marks
// it as one; everything else is counted as shipped by the build.
export function readOsv(report) {
  const packages = { shipped: 0, dev: 0 };
  const advisories = { shipped: noSeverities(), dev: noSeverities() };
  const problems = [];
  for (const result of report.results ?? []) {
    for (const p of result.packages ?? []) {
      const kind = (p.dependency_groups ?? []).includes("dev") ? "dev" : "shipped";
      packages[kind] += 1;
      for (const group of p.groups ?? []) {
        const severity = advisorySeverity(group, p.vulnerabilities ?? []);
        advisories[kind][severity] += 1;
        if (kind === "shipped" && (severity === "critical" || severity === "high")) {
          problems.push(`${p.package.name}@${p.package.version}: ${group.ids.join(", ")} (${severity}).`);
        }
      }
    }
  }
  return { scan: { ...TOOLS.osv, passed: problems.length === 0, lockfile: "package-lock.json", packages, advisories }, problems };
}

export function readGitleaks(findings) {
  const problems = findings.map((f) => `${String(f.File).replace(/^\/src\//, "")}:${f.StartLine}: ${f.RuleID}.`);
  return { scan: { ...TOOLS.gitleaks, passed: findings.length === 0, found: findings.length }, problems };
}

// CodeQL's SARIF. A result is a security alert when its rule has a security-severity, which GitHub
// rates critical from 9.0 and high from 7.0. Results are counted whether or not the source marks
// them suppressed.
export function readCodeql(sarif) {
  const alerts = { critical: 0, high: 0, lower: 0 };
  let other = 0;
  const problems = [];
  for (const run of sarif.runs ?? []) {
    const severity = new Map();
    for (const component of [run.tool.driver, ...(run.tool.extensions ?? [])]) {
      for (const rule of component.rules ?? []) {
        const s = Number.parseFloat(rule.properties?.["security-severity"]);
        if (Number.isFinite(s)) severity.set(rule.id, Math.max(s, severity.get(rule.id) ?? 0));
      }
    }
    for (const result of run.results ?? []) {
      const id = result.ruleId ?? result.rule?.id;
      const s = severity.get(id);
      if (s === undefined) { other += 1; continue; }
      const level = s >= CRITICAL ? "critical" : s >= HIGH ? "high" : "lower";
      alerts[level] += 1;
      if (level !== "lower") {
        const where = result.locations?.[0]?.physicalLocation;
        problems.push(`${where?.artifactLocation?.uri ?? "?"}:${where?.region?.startLine ?? "?"}: ${id} (${level}, ${s}).`);
      }
    }
  }
  const { tool, version, bundle, sha256, suite } = TOOLS.codeql;
  return { scan: { tool, version, bundle, sha256, suite: basename(suite, ".qls"), passed: problems.length === 0, alerts, other }, problems };
}

function docker(args, allowed = [0]) {
  const run = spawnSync("docker", ["run", "--rm", "--quiet", "--platform", "linux/amd64", ...args], { encoding: "utf8", maxBuffer: 1 << 30, stdio: ["ignore", "pipe", "inherit"] });
  if (run.error) throw run.error;
  if (!allowed.includes(run.status)) throw new Error(`${args.find((a) => a.includes("@sha256:"))} exited with ${run.status}.`);
  return run.stdout;
}

function runClamav(build) {
  // freshclam must succeed: a scan with the image's own database would miss everything since it was built.
  return docker(["--entrypoint", "sh", "-v", `${build}:/scan:ro`, TOOLS.clamav.image, "-c",
    "freshclam --quiet --stdout || exit 3; clamscan --version; clamscan --recursive --infected --alert-exceeds-max=yes --stdout /scan"], [0, 1]);
}

function runOsv(source, config) {
  return docker(["-v", `${source}:/src:ro`, "-v", `${config}:/config:ro`, TOOLS.osv.image,
    "scan", "source", "--config", "/config/osv-scanner.toml", "--lockfile", "/src/package-lock.json", "--format", "json", "--all-packages", "--verbosity", "error"], [0, 1]);
}

function runGitleaks(source, config) {
  return docker(["--network", "none", "-v", `${source}:/src:ro`, "-v", `${config}:/config:ro`, TOOLS.gitleaks.image,
    "dir", "/src", "--config", "/config/gitleaks.toml", "--gitleaks-ignore-path", "/config/empty", "--ignore-gitleaks-allow",
    "--redact", "--no-banner", "--log-level", "error", "--exit-code", "0", "--report-format", "json", "--report-path", "-"]);
}

function runSyft(source, config, name, version) {
  return docker(["--network", "none", "-e", "SYFT_CHECK_FOR_APP_UPDATE=false", "-v", `${source}:/src:ro`, "-v", `${config}:/config:ro`, TOOLS.syft.image,
    "scan", "file:/src/package-lock.json", "--config", "/config/syft.yaml", "--output", "spdx-json", "--source-name", name, "--source-version", version, "--quiet"]);
}

async function runCodeql(source, work) {
  const response = await fetch(TOOLS.codeql.bundle);
  if (!response.ok) throw new Error(`Downloading CodeQL failed: ${response.status} ${response.statusText}.`);
  const bundle = Buffer.from(await response.arrayBuffer());
  const digest = createHash("sha256").update(bundle).digest("hex");
  if (digest !== TOOLS.codeql.sha256) throw new Error(`The CodeQL bundle's sha256 is ${digest}, not ${TOOLS.codeql.sha256}.`);
  writeFileSync(join(work, "codeql.tar.zst"), bundle);
  const untar = spawnSync("tar", ["--zstd", "-xf", "codeql.tar.zst"], { cwd: work, stdio: "inherit" });
  if (untar.status !== 0) throw new Error("Unpacking the CodeQL bundle failed.");
  return docker(["--network", "none", "-e", "HOME=/tmp", "-e", "CODEQL_ALLOW_INSTALLATION_ANYWHERE=true", "-v", `${join(work, "codeql")}:/codeql:ro`, "-v", `${source}:/src:ro`, TOOLS.codeql.image, "sh", "-c",
    `/codeql/codeql database create /tmp/db --language=javascript-typescript --build-mode=none --source-root=/src --quiet >&2 && /codeql/codeql database analyze /tmp/db ${TOOLS.codeql.suite} --format=sarif-latest --output=/tmp/results.sarif --quiet >&2 && cat /tmp/results.sarif`]);
}

const CONFIG = {
  // The tools' own rules, and nothing the app's repository says.
  "gitleaks.toml": "[extend]\nuseDefault = true\n",
  "osv-scanner.toml": "",
  "syft.yaml": "check-for-app-update: false\njavascript:\n  include-dev-dependencies: false\n  search-remote-licenses: false\n",
};

export async function scanRelease({ source, build, out, name, version, kitCommit }) {
  for (const [flag, value] of Object.entries({ source, build, out, name, version, "kit-commit": kitCommit })) {
    if (!value) throw new Refusal(`--${flag} is required.`);
  }
  source = resolve(source);
  build = resolve(build);
  if (!existsSync(join(source, "package-lock.json"))) throw new Refusal("The repository has no package-lock.json, which npm ci and the dependency scan need.");
  mkdirSync(out, { recursive: true });
  const work = mkdtempSync(join(tmpdir(), "scan-release-"));
  const config = join(work, "config");
  mkdirSync(join(config, "empty"), { recursive: true });
  for (const [file, text] of Object.entries(CONFIG)) writeFileSync(join(config, file), text);

  let results;
  try {
    results = {
      malware: readClamav(runClamav(build)),
      dependencies: readOsv(JSON.parse(runOsv(source, config))),
      secrets: readGitleaks(JSON.parse(runGitleaks(source, config))),
      code: readCodeql(JSON.parse(await runCodeql(source, work))),
      licence: checkLicence(source, kitCommit),
    };
    const bom = runSyft(source, config, name, version);
    JSON.parse(bom);
    writeFileSync(join(out, BOM), bom);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }

  const scans = Object.fromEntries(Object.entries(results).map(([key, r]) => [key, r.scan]));
  writeFileSync(join(out, "scans.json"), `${JSON.stringify(scans, null, 2)}\n`);
  return results;
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 2) {
    if (!argv[i].startsWith("--") || argv[i + 1] === undefined) throw new Refusal(`Expected --name value pairs, got ${argv[i]}`);
    args[argv[i].slice(2).replace(/-(.)/g, (_, c) => c.toUpperCase())] = argv[i + 1];
  }
  return args;
}

async function main() {
  try {
    const results = await scanRelease(parseArgs(process.argv.slice(2)));
    console.log("| Scan | Tool | Result |\n| --- | --- | --- |");
    for (const [key, r] of Object.entries(results)) console.log(`| ${key} | ${r.scan.tool} ${r.scan.version} | ${r.scan.passed ? "passed" : "failed"} |`);
    const failed = Object.entries(results).filter(([, r]) => !r.scan.passed);
    for (const [key, r] of failed) {
      console.log(`\n${key}:`);
      for (const p of r.problems) console.log(`- ${p}`);
    }
    if (failed.length) process.exit(1);
  } catch (e) {
    console.error(e instanceof Refusal ? e.message : e);
    process.exit(1);
  }
}

// Run as a command, also when reached through a symbolic link; not when imported by the tests.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) main();
