#!/usr/bin/env node
// Scans a gallery app's release before it is signed: the results go into the release's
// cirro-app.json as "release.scans", with an SPDX bill of materials beside it. Run by the publish
// job of .github/workflows/release-gallery-app.yml; see docs/publishing-gallery-apps.md.
//
//   node scan_release.mjs --source <the repository at the tag> --build <build folder> \
//        --out <folder> --name <owner/repo> --version <tag> --license <GitHub's answer, as JSON>
//   node scan_release.mjs lockfile --source <repository>    (the lockfile check alone)
//   node scan_release.mjs installed --source <repository>   (node_modules against the lockfile)
//
// Writes <out>/scans.json and <out>/sbom.spdx.json, prints a summary, and exits 1 if any scan fails.
//
//   malware        ClamAV on the build, with a database updated just before
//   dependencies   package-lock.json: every package must be a folder of the repository, or come from
//                  the public npm registry with exactly the registry's integrity, and OSV-Scanner
//                  fails on a high or critical advisory, or a malicious-package report, for any
//                  package in it, dev dependencies too
//   secrets        Gitleaks on the source and on the build
//   code           CodeQL on the source (javascript-typescript, no build): fails on a high or
//                  critical security alert, and when a code file wasn't analysed or can't be
//   license        GitHub's licence detection for the repository at the tag must name an accepted
//                  open-source licence
//
// Each tool runs in a container image pinned by digest (CodeQL from a bundle pinned by sha256),
// with the source and build mounted read-only, and with no network apart from ClamAV's update and
// OSV-Scanner's queries. None of them runs anything from the app: no npm
// scripts, no build. The app's own settings for the tools are ignored: osv-scanner.toml,
// .gitleaks.toml, .gitleaksignore, gitleaks:allow comments, and CodeQL's suppression comments.
//
// Needs Node 18 or later, Docker, and tar with zstd.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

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
// Rules whose alerts are recorded but don't stop a release: they are about a server being kept
// busy, and what an app's repository serves is its own local development server.
const CODEQL_SERVER_RULES = new Set(["js/resource-exhaustion"]);
const CODEQL_QUERIES = "/codeql/qlpacks/codeql/javascript-queries/";

export const BOM = "sbom.spdx.json";
const LOCKFILE = "package-lock.json";
// Lockfiles npm would read instead of package-lock.json, or that say the app installs another way.
const OTHER_LOCKFILES = ["npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml", "bun.lock", "bun.lockb"];
export const REGISTRY = "https://registry.npmjs.org/";
// CVSS thresholds, GitHub's own for security-severity.
const HIGH = 7.0;
const CRITICAL = 9.0;

// The licences accepted as open source, by the SPDX ids GitHub's licence detection gives.
const OPEN_SOURCE = ["0BSD", "AGPL-3.0", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "BSL-1.0", "EPL-2.0", "GPL-2.0", "GPL-3.0", "ISC", "LGPL-2.1", "LGPL-3.0", "MIT", "MPL-2.0", "Unlicense", "Zlib"];
// A copyright line whose year or holder is still a licence template's placeholder.
const UNFILLED_NOTICE = /^\s*copyright\b.*(<(year|owner|copyright holders)>|\[(year|fullname)\])/im;

class Refusal extends Error {}

// GitHub's answer for the repository's licence at the tag (GET /repos/{owner}/{repo}/license?ref=),
// or null when it found no licence file. GitHub compares the file with the known licences' texts;
// "NOASSERTION" means it matched none of them closely.
export function readLicence(answer) {
  const problems = [];
  const id = answer?.license?.spdx_id;
  if (!answer) problems.push("The repository has no licence file GitHub recognises at its top folder. Add a LICENSE file holding an open-source licence's text.");
  else if (id === "NOASSERTION" || !id) problems.push(`${answer.path}: GitHub doesn't recognise its text as a known licence. Use the licence's own text, and put anything else in another file.`);
  else if (!OPEN_SOURCE.includes(id)) problems.push(`${answer.path}: ${id} isn't one of the accepted open-source licences (${OPEN_SOURCE.join(", ")}).`);
  else if (UNFILLED_NOTICE.test(Buffer.from(answer.content ?? "", "base64").toString("utf8"))) problems.push(`${answer.path}: fill in the year and owner in its copyright line.`);
  const scan = { tool: "GitHub license detection", on: ["source"], passed: problems.length === 0 };
  if (answer) Object.assign(scan, { license: id ?? "NOASSERTION", file: answer.path });
  return { scan, problems };
}

// clamscan's output: its --version line, the files it found something in, and its summary.
// ClamAV counts every file it opened, and leaves out empty ones, so fewer than the build's
// non-empty files means some went unscanned.
export function readClamav(text, expected) {
  const version = text.match(/^ClamAV ([\d.]+)\/(\d+)\//m);
  // The summary is the last thing clamscan prints; a file name with a line break in it can't stand in for it.
  const scanned = [...text.matchAll(/^Scanned files: (\d+)$/gm)].at(-1);
  const infected = [...text.matchAll(/^Infected files: (\d+)$/gm)].at(-1);
  if (!version || !scanned || !infected) throw new Error(`ClamAV's output wasn't understood:\n${text}`);
  const problems = text.split("\n").filter((l) => l.endsWith(" FOUND")).map((l) => l.replace(/^\/scan\//, ""));
  const found = Number(infected[1]);
  if (Number(scanned[1]) < expected) problems.push(`ClamAV scanned ${scanned[1]} of the build's ${expected} files.`);
  return {
    scan: { ...TOOLS.clamav, version: version[1], database: Number(version[2]), on: ["build"], passed: found === 0 && problems.length === 0, files: Number(scanned[1]), found },
    problems,
  };
}

// The registry's manifest of a package version: its dist (integrity, or for an old package only
// its sha1 as hex) and its bundleDependencies.
async function registryManifest(name, version) {
  if (!PACKAGE_NAME.test(name) || !VERSION.test(version)) throw new Error(`not a package name and version: ${name}@${version}`);
  const response = await fetch(`${REGISTRY}${name.replace("/", "%2f")}/${version}`);
  if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
  return response.json();
}

// A package name by npm's rules (upper case allowed, as old packages have it). Nothing in it needs
// encoding in a registry URL, so a name like "lod%61sh", which the registry decodes to "lodash"
// while OSV-Scanner looks up the name as written, can't pass. Neither the scope nor the name may
// be "node_modules", so a key can't be read as two different packages.
const NAME = String.raw`(?:@(?!node_modules\/)[a-zA-Z0-9~-][a-zA-Z0-9._~-]*\/)?(?!node_modules(?![a-zA-Z0-9._~-]))[a-zA-Z0-9~-][a-zA-Z0-9._~-]*`;
const PACKAGE_NAME = new RegExp(`^${NAME}$`);
const VERSION = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;
// A lockfile key npm ci installs from the registry: node_modules/<name>, nested any depth. npm
// installs a key as a path and follows links in it, so any other key could write elsewhere; a
// name can't be "." or "..".
const LOCKFILE_KEY = new RegExp(`^node_modules/${NAME}(/node_modules/${NAME})*$`);
// The name a key installs, as npm and OSV-Scanner read it: the whole name at the end of the key,
// scope included.
const INSTALLED_NAME = new RegExp(`(?:^|/)node_modules/(${NAME})$`);
const installedName = (path) => path.match(INSTALLED_NAME)[1];
// The lockfile path of the package an installed package sits inside: "node_modules/a" for
// "node_modules/a/node_modules/@s/b", and "" (the app itself) for "node_modules/@s/b".
const parentPath = (path) => path.slice(0, Math.max(0, path.length - `/node_modules/${installedName(path)}`.length));

// A folder of the repository that a package is kept in, such as "vendor/gallery-client".
const FOLDER_PART = String.raw`(?!node_modules(?:/|$))[a-zA-Z0-9@_-][a-zA-Z0-9@._-]*`;
const FOLDER = new RegExp(`^${FOLDER_PART}(/${FOLDER_PART})*$`);

// The fields npm writes in the entry of an unchanged package. Any other is refused: npm also reads
// some it never writes, such as "_resolved" and "_hasShrinkwrap", which install packages from other addresses.
const ENTRY_FIELDS = new Set(["name", "version", "resolved", "integrity", "link", "dev", "optional", "devOptional", "peer", "inBundle",
  "dependencies", "devDependencies", "optionalDependencies", "peerDependencies", "peerDependenciesMeta", "bundleDependencies", "acceptDependencies",
  "bin", "engines", "os", "cpu", "libc", "license", "funding", "deprecated", "hasInstallScript", "workspaces"]);

// Ties every package the build installs to the package OSV-Scanner checks under its name and
// version. Each comes from the public npm registry at the address for that name and version, with
// exactly the integrity the registry gives it: npm accepts a tarball matching any one of several
// hashes, so a second hash would let another tarball in. A package bundled inside another
// (inBundle) has no address or integrity of its own, and must sit in a package from the registry
// whose own manifest bundles it, so it can only come out of that package's tarball. A package may
// also be a folder of the repository (a "file:" dependency on a folder), which npm links to: its
// code is scanned with the rest of the source.
//
// Returns the lockfile's accepted entries, rewritten with only the fields the scans need. The
// scanners read that copy: they match JSON keys whatever their case, so a "Version" beside a
// "version" would show them another package than the one npm installs.
export async function checkLockfile(source, lookup = registryManifest) {
  const problems = [];
  for (const other of OTHER_LOCKFILES) {
    if (existsSync(join(source, other))) problems.push(`${other}: only package-lock.json is read by the scans; remove ${other}.`);
  }
  const accepted = new Map(); // lockfile path -> the fields the scans need
  const folders = [];
  let mirrored = false;
  const result = (packages) => ({
    problems: problems.sort(), packages, folders: folders.sort(),
    names: new Set([...accepted].map(([path, e]) => `${installedName(path)}@${e.version}`)),
    lock: { name: "app", version: "0.0.0", lockfileVersion: 3, requires: true, packages: { "": { name: "app", version: "0.0.0" }, ...Object.fromEntries(accepted) } },
  });
  if (!existsSync(join(source, LOCKFILE))) {
    problems.push(`The repository has no ${LOCKFILE} at its top folder. Run npm install there and commit it. A release is built with npm, so a yarn, pnpm or bun project needs npm's lockfile, and an app in a subfolder needs its own repository.`);
    return result(0);
  }
  const lock = JSON.parse(readFileSync(join(source, LOCKFILE), "utf8"));
  if (!(lock.lockfileVersion >= 2) || typeof lock.packages !== "object") {
    problems.push(`${LOCKFILE} is lockfileVersion ${lock.lockfileVersion}; run npm install with npm 7 or later to write version 2 or 3.`);
    return result(0);
  }
  const registryPaths = new Map(); // lockfile path -> name@version, for packages from the registry
  const bundled = [];
  const linked = new Set(Object.values(lock.packages).filter((e) => e.link === true).map((e) => e.resolved));
  for (const [path, entry] of Object.entries(lock.packages)) {
    // npm installs what a package's own npm-shrinkwrap.json names, from any address, when its
    // entry has this.
    if (entry.hasShrinkwrap !== undefined) { problems.push(`${path}: carries its own npm-shrinkwrap.json, whose packages this lockfile doesn't list. Use a version of the package without one.`); continue; }
    const unknown = Object.keys(entry).filter((field) => !ENTRY_FIELDS.has(field));
    if (unknown.length) { problems.push(`${path || "the app itself"}: has ${unknown.join(", ")}, which a release doesn't accept: such fields can change which package npm installs.`); continue; }
    if (path === "") continue;
    if (FOLDER.test(path)) {
      const folder = join(source, path);
      if (!linked.has(path)) problems.push(`${path}: a folder no dependency links to; remove it from ${LOCKFILE} by running npm install.`);
      else if (entry.resolved !== undefined || entry.integrity !== undefined || entry.link !== undefined) problems.push(`${path}: a folder of the repository, but has its own resolved, integrity or link.`);
      else if (!existsSync(join(folder, "package.json"))) problems.push(`${path}: the repository has no package.json there. Commit the whole folder; a .gitignore rule may leave part of it out.`);
      else folders.push(path);
      continue;
    }
    if (!LOCKFILE_KEY.test(path)) { problems.push(`${path}: not a node_modules/<package name> path, with a name by npm's rules, which is the only kind npm ci installs from the registry.`); continue; }
    if (entry.link) {
      if (!FOLDER.test(entry.resolved ?? "") || !Object.hasOwn(lock.packages, entry.resolved)) problems.push(`${path}: links to ${entry.resolved}, which isn't a plain folder of this repository.`);
      continue;
    }
    if (typeof entry.version !== "string" || !VERSION.test(entry.version)) { problems.push(`${path}: its version isn't a plain semantic version.`); continue; }
    // The name OSV-Scanner and the bill of materials record must be the one npm installs, so an
    // alias (a "name" other than the key's) isn't accepted.
    const name = installedName(path);
    if (entry.name !== undefined && entry.name !== name) { problems.push(`${path}: named ${entry.name}, not ${name} as its path says; aliases aren't accepted. "npm ls ${name} --package-lock-only" shows which package brings it in; upgrade or replace that one.`); continue; }
    if (entry.inBundle) {
      if (entry.resolved !== undefined || entry.integrity !== undefined) { problems.push(`${path}: bundled in another package, but has its own resolved or integrity, so npm would download it.`); continue; }
      let top = path;
      while (parentPath(top) && lock.packages[parentPath(top)].inBundle) top = parentPath(top);
      bundled.push({ path, bundler: parentPath(top), name: installedName(top) });
      accepted.set(path, { version: entry.version, inBundle: true, ...(entry.dev === true && { dev: true }) });
      continue;
    }
    const expected = `${REGISTRY}${name}/-/${name.split("/").pop()}-${entry.version}.tgz`;
    if (entry.resolved !== expected) {
      const tarball = /^(file:|https:\/\/gallery\.apps\.cirro\.bio\/).*\.tgz$/.test(entry.resolved) ? " Unpack the tarball into a folder of the repository and depend on the folder: see \"The gallery client\" in docs/publishing-gallery-apps.md." : "";
      problems.push(`${path}: resolved from ${entry.resolved ?? "nowhere"}, not ${expected}.${tarball}`);
      if (!tarball && entry.resolved?.startsWith?.("https:")) mirrored = true;
      continue;
    }
    if (typeof entry.integrity !== "string" || /\s/.test(entry.integrity)) { problems.push(`${path}: its integrity must be one hash.`); continue; }
    registryPaths.set(path, { name, version: entry.version, integrity: entry.integrity });
    accepted.set(path, { version: entry.version, resolved: entry.resolved, integrity: entry.integrity, ...(entry.dev === true && { dev: true }) });
  }

  const manifests = new Map(); // name@version -> the registry's manifest, once its integrity matched
  const unique = new Map([...registryPaths.entries()].map(([path, p]) => [`${p.name}@${p.version}`, { path, ...p }]));
  const queue = [...unique.entries()];
  const worker = async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const [id, p] = next;
      let manifest;
      try {
        manifest = await lookup(p.name, p.version);
      } catch (e) {
        problems.push(`${p.path}: ${id} couldn't be looked up on the registry (${e.message}).`);
        continue;
      }
      const dist = manifest.dist ?? {};
      const registry = dist.integrity ?? (dist.shasum && `sha1-${Buffer.from(dist.shasum, "hex").toString("base64")}`);
      if (registry && p.integrity === registry) manifests.set(id, manifest);
      else problems.push(`${p.path}: its integrity isn't the registry's for ${id}.`);
    }
  };
  await Promise.all(Array.from({ length: 16 }, worker));

  for (const b of bundled) {
    const bundler = registryPaths.get(b.bundler);
    const manifest = bundler && manifests.get(`${bundler.name}@${bundler.version}`);
    const list = manifest && (manifest.bundleDependencies ?? manifest.bundledDependencies);
    const names = list === true ? Object.keys(manifest.dependencies ?? {}) : Array.isArray(list) ? list : [];
    // Without this on the parent's own entry, npm fetches the package from the registry instead.
    const listed = b.bundler && lock.packages[b.bundler].bundleDependencies;
    if (names.includes(b.name) && !(Array.isArray(listed) && listed.includes(b.name))) problems.push(`${b.path}: marked as bundled, but ${LOCKFILE} doesn't list ${b.name} in ${b.bundler}'s bundleDependencies. Delete ${LOCKFILE} and run npm install.`);
    if (!names.includes(b.name)) problems.push(`${b.path}: marked as bundled, but ${b.bundler ? `${b.bundler} doesn't bundle ${b.name} in the registry's manifest` : "the app itself bundles nothing"}.`);
  }
  if (mirrored) problems.push(`If these addresses are a mirror's, delete ${LOCKFILE} and node_modules and run npm install --registry=${REGISTRY}`);
  return result(unique.size);
}

// Compares what npm ci put in node_modules with the lockfile: every package installed must be one
// the lockfile lists at that path, with that version. A package's tarball can bundle others, whose
// versions only its files show. A folder of the repository gets no packages of its own. Packages listed but not installed are other platforms' or optional.
export function checkInstalled(source) {
  const { packages } = JSON.parse(readFileSync(join(source, LOCKFILE), "utf8"));
  const problems = [];
  const visit = (folder) => {
    if (!existsSync(join(source, folder))) return;
    for (const entry of readdirSync(join(source, folder), { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue; // npm's own .bin and .package-lock.json
      const path = `${folder}/${entry.name}`;
      if (entry.name.startsWith("@") && entry.isDirectory()) { visit(path); continue; }
      const listed = Object.hasOwn(packages, path) ? packages[path] : undefined;
      if (entry.isSymbolicLink()) {
        const target = resolve(dirname(join(source, path)), readlinkSync(join(source, path)));
        if (!listed?.link || target !== resolve(source, listed.resolved)) problems.push(`${path}: a link the lockfile doesn't list.`);
        continue;
      }
      const manifest = join(source, path, "package.json");
      const { name, version } = existsSync(manifest) ? JSON.parse(readFileSync(manifest, "utf8")) : {};
      if (!listed || listed.link || version !== listed.version || name !== installedName(path)) {
        problems.push(`${path}: ${name}@${version} is installed, and the lockfile lists ${listed ? `${installedName(path)}@${listed.version}` : "nothing there"}.`);
      }
      visit(`${path}/node_modules`);
    }
  };
  visit("node_modules");
  for (const { link, resolved } of Object.values(packages)) {
    if (link && existsSync(join(source, resolved, "node_modules"))) problems.push(`${resolved}/node_modules: packages were installed in a folder of the repository, which the lockfile doesn't list.`);
  }
  return problems.sort();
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

// osv-scanner's JSON (with --all-packages). Every package in the lockfile counts, dev
// dependencies too: a bundler copies whatever the app imports into the build, wherever
// package.json lists it. Packages and advisories are counted by group, but none is exempt.
// `names` holds the name@version of every package checkLockfile accepted: the scan fails unless
// OSV-Scanner looked at exactly those.
export function readOsv(report, names) {
  const packages = { production: 0, dev: 0 };
  const advisories = { production: noSeverities(), dev: noSeverities() };
  const problems = [];
  const scanned = new Set();
  for (const result of report.results ?? []) {
    for (const p of result.packages ?? []) {
      const group = (p.dependency_groups ?? []).includes("dev") ? "dev" : "production";
      packages[group] += 1;
      scanned.add(`${p.package.name}@${p.package.version}`);
      for (const advisory of p.groups ?? []) {
        const severity = advisorySeverity(advisory, p.vulnerabilities ?? []);
        advisories[group][severity] += 1;
        if (severity === "critical" || severity === "high") {
          problems.push(`${p.package.name}@${p.package.version}: ${advisory.ids.join(", ")} (${severity}).`);
        }
      }
    }
  }
  for (const id of names) if (!scanned.has(id)) problems.push(`${id}: OSV-Scanner didn't check it.`);
  for (const id of scanned) if (!names.has(id)) problems.push(`${id}: OSV-Scanner checked it, but the lockfile check didn't accept it.`);
  return { scan: { ...TOOLS.osv, on: ["lockfile"], passed: problems.length === 0, lockfile: LOCKFILE, packages, advisories }, problems };
}

// Gitleaks' JSON findings, for the source and for the build.
export function readGitleaks(findings) {
  const problems = [];
  const found = {};
  for (const [on, list] of Object.entries(findings)) {
    found[on] = list.length;
    for (const f of list) problems.push(`${on}: ${String(f.File).replace(/^\/scan\//, "")}:${f.StartLine}: ${f.RuleID}.`);
  }
  return { scan: { ...TOOLS.gitleaks, on: Object.keys(findings), passed: problems.length === 0, found }, problems };
}

// The files CodeQL's JavaScript extractor reads, by extension, and code it can't read at all.
// CodeQL also skips node_modules and bower_components folders, so the source may have neither,
// apart from the top-level node_modules, which npm ci replaces. A WebAssembly binary isn't
// analysed by any scan, so it counts as code CodeQL can't read; one inside an npm package is
// installed by npm ci, not committed.
const CODE_FILE = /\.([cm]?jsx?|es6?|[cm]?ts|tsx|vue|html?|xhtml|ejs|hbs|njk)$/i;
const UNSUPPORTED_CODE_FILE = /\.(svelte|astro|coffee|litcoffee|handlebars|pug|jade|mdx|marko|erb|liquid|jsm|elm|wasm)$/i;

export function sourceFiles(dir, prefix = "", found = { code: [], unsupported: [], vendored: [], odd: [] }) {
  for (const entry of readdirSync(join(dir, prefix), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.name === ".git") continue;
    // CodeQL doesn't follow a symbolic link, so a link to code hides it.
    if (!entry.isDirectory() && !entry.isFile()) found.odd.push(path);
    else if (entry.isDirectory()) {
      if (path === "node_modules") continue;
      if (entry.name === "node_modules" || entry.name === "bower_components") found.vendored.push(path);
      else sourceFiles(dir, path, found);
    } else if (CODE_FILE.test(entry.name)) found.code.push(path);
    else if (UNSUPPORTED_CODE_FILE.test(entry.name)) found.unsupported.push(path);
  }
  return found;
}

// CodeQL's SARIF, the queries the suite resolved to, and the source's code files. A result is a
// security alert when its rule has a security-severity, which GitHub rates critical from 9.0 and
// high from 7.0. Results are counted whether or not the source marks them suppressed. The scan
// also fails when a query came from anywhere but the bundle, when a file failed to extract, when a
// code file wasn't extracted at all (CodeQL skips minified files, for one), or when the source has
// code CodeQL can't read or a folder of packages it skips, since then no alerts would mean
// nothing was checked.
export function readCodeql(sarif, queries, { code: files, unsupported, vendored, odd }) {
  const alerts = { critical: 0, high: 0, lower: 0 };
  let other = 0;
  let allowed = 0;
  const problems = [];
  const outside = queries.filter((q) => !q.startsWith(CODEQL_QUERIES));
  if (outside.length || queries.length === 0) problems.push(`The suite resolved to ${queries.length} queries, ${outside.length} of them outside the CodeQL bundle: ${outside.slice(0, 3).join(", ")}.`);
  const extracted = new Set();
  for (const run of sarif.runs ?? []) {
    for (const n of run.invocations?.flatMap((i) => i.toolExecutionNotifications ?? []) ?? []) {
      const id = n.descriptor?.id;
      const uri = n.locations?.[0]?.physicalLocation?.artifactLocation?.uri ?? "?";
      if (id === "js/diagnostics/successfully-extracted-files") extracted.add(uri);
      else if (id === "js/diagnostics/extraction-errors" || id === "js/parse-error" || n.level === "error") problems.push(`${uri}: CodeQL couldn't extract it: ${n.message?.text ?? id}`);
    }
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
      if (CODEQL_SERVER_RULES.has(id)) { allowed += 1; continue; }
      const level = s >= CRITICAL ? "critical" : s >= HIGH ? "high" : "lower";
      alerts[level] += 1;
      if (level !== "lower") {
        const where = result.locations?.[0]?.physicalLocation;
        problems.push(`${where?.artifactLocation?.uri ?? "?"}:${where?.region?.startLine ?? "?"}: ${id} (${level}, ${s}).`);
      }
    }
  }
  const skipped = files.filter((f) => !extracted.has(f));
  for (const f of skipped) problems.push(`${f}: CodeQL didn't analyse it.`);
  for (const f of unsupported) problems.push(`${f}: an unsupported code file, which CodeQL can't analyse.`);
  for (const f of odd) problems.push(`${f}: a symbolic link or special file, which CodeQL doesn't follow.`);
  for (const f of vendored) problems.push(`${f}: a folder of installed packages in the source, which CodeQL skips.`);
  if (files.length === 0) problems.push("The source has no JavaScript or TypeScript for CodeQL to analyse.");
  const { tool, version, bundle, sha256, suite } = TOOLS.codeql;
  return {
    scan: { tool, version, bundle, sha256, suite: basename(suite, ".qls"), on: ["source"], passed: problems.length === 0, files: { code: files.length, extracted: files.length - skipped.length }, alerts, allowed, other },
    problems,
  };
}

function docker(args, allowed = [0]) {
  const run = spawnSync("docker", ["run", "--rm", "--quiet", "--platform", "linux/amd64", ...args], { encoding: "utf8", maxBuffer: 1 << 30, stdio: ["ignore", "pipe", "pipe"] });
  if (run.error) throw run.error;
  // The tools' messages name the app's files, so each line is prefixed: a line can't then start
  // with "::" and be read as a workflow command.
  if (run.stderr) process.stderr.write(run.stderr.replace(/^/gm, "  | "));
  if (!allowed.includes(run.status)) throw new Error(`${args.find((a) => a.includes("@sha256:"))} exited with ${run.status}.`);
  return run.stdout;
}

// The database is updated first, with the network; freshclam must succeed, since a scan with the
// image's own database would miss everything since it was built. The scan itself has no network.
function runClamav(build, work) {
  const db = join(work, "clamav");
  mkdirSync(db, { mode: 0o777 });
  chmodSync(db, 0o777);
  docker(["--entrypoint", "sh", "-v", `${db}:/db`, TOOLS.clamav.image, "-c", "cp /var/lib/clamav/*.cvd /db/ && freshclam --datadir=/db --quiet --stdout"]);
  return docker(["--network", "none", "--entrypoint", "sh", "-v", `${db}:/db:ro`, "-v", `${build}:/scan:ro`, TOOLS.clamav.image, "-c",
    "clamscan --database=/db --version; clamscan --database=/db --recursive --infected --alert-exceeds-max=yes --alert-encrypted=yes --max-dir-recursion=10000 --stdout /scan"], [0, 1]);
}

const nonEmptyFiles = (dir) => readdirSync(dir, { withFileTypes: true, recursive: true })
  .filter((e) => e.isFile() && statSync(join(e.parentPath ?? e.path, e.name)).size > 0).length;

function runOsv(lockfile, config) {
  return docker(["-v", `${lockfile}:/src:ro`, "-v", `${config}:/config:ro`, TOOLS.osv.image,
    "scan", "source", "--config", "/config/osv-scanner.toml", "--lockfile", `/src/${LOCKFILE}`, "--format", "json", "--all-packages", "--verbosity", "error"], [0, 1]);
}

function runGitleaks(dir, config) {
  return docker(["--network", "none", "-v", `${dir}:/scan:ro`, "-v", `${config}:/config:ro`, TOOLS.gitleaks.image,
    "dir", "/scan", "--config", "/config/gitleaks.toml", "--gitleaks-ignore-path", "/config/empty", "--ignore-gitleaks-allow",
    "--redact", "--no-banner", "--log-level", "error", "--exit-code", "0", "--report-format", "json", "--report-path", "-"]);
}

function runSyft(lockfile, config, name, version) {
  return docker(["--network", "none", "-e", "SYFT_CHECK_FOR_APP_UPDATE=false", "-v", `${lockfile}:/src:ro`, "-v", `${config}:/config:ro`, TOOLS.syft.image,
    "scan", `file:/src/${LOCKFILE}`, "--config", "/config/syft.yaml", "--output", "spdx-json", "--source-name", name, "--source-version", version, "--quiet"]);
}

// The suite is resolved and run with the bundle's packs as the only search path, and the working
// folder outside the source, so no qlpack in the app's repository can stand in for the bundle's.
async function runCodeql(source, work) {
  const response = await fetch(TOOLS.codeql.bundle);
  if (!response.ok) throw new Error(`Downloading CodeQL failed: ${response.status} ${response.statusText}.`);
  const bundle = Buffer.from(await response.arrayBuffer());
  const digest = createHash("sha256").update(bundle).digest("hex");
  if (digest !== TOOLS.codeql.sha256) throw new Error(`The CodeQL bundle's sha256 is ${digest}, not ${TOOLS.codeql.sha256}.`);
  writeFileSync(join(work, "codeql.tar.zst"), bundle);
  const untar = spawnSync("tar", ["--zstd", "-xf", "codeql.tar.zst"], { cwd: work, stdio: "inherit" });
  if (untar.status !== 0) throw new Error("Unpacking the CodeQL bundle failed.");
  const results = join(work, "codeql-results");
  mkdirSync(results, { mode: 0o777 });
  chmodSync(results, 0o777);
  const packs = "--search-path=/codeql/qlpacks";
  docker(["--network", "none", "-w", "/tmp", "-e", "HOME=/tmp", "-e", "CODEQL_ALLOW_INSTALLATION_ANYWHERE=true", "-v", `${join(work, "codeql")}:/codeql:ro`, "-v", `${source}:/src:ro`, "-v", `${results}:/out`, TOOLS.codeql.image, "sh", "-c",
    `/codeql/codeql resolve queries ${packs} --format=json ${TOOLS.codeql.suite} > /out/queries.json && /codeql/codeql database create /tmp/db --language=javascript-typescript --build-mode=none --source-root=/src --quiet >&2 && /codeql/codeql database analyze /tmp/db ${packs} ${TOOLS.codeql.suite} --format=sarif-latest --output=/out/results.sarif --quiet >&2`]);
  return { sarif: JSON.parse(readFileSync(join(results, "results.sarif"), "utf8")), queries: JSON.parse(readFileSync(join(results, "queries.json"), "utf8")) };
}

const CONFIG = {
  // The tools' own rules, and nothing the app's repository says.
  "gitleaks.toml": "[extend]\nuseDefault = true\n",
  "osv-scanner.toml": "",
  "syft.yaml": "check-for-app-update: false\njavascript:\n  include-dev-dependencies: true\n  search-remote-licenses: false\n",
};

export async function scanRelease({ source, build, out, name, version, license }) {
  for (const [flag, value] of Object.entries({ source, build, out, name, version, license })) {
    if (!value) throw new Refusal(`--${flag} is required.`);
  }
  source = resolve(source);
  build = resolve(build);
  mkdirSync(out, { recursive: true });
  const work = mkdtempSync(join(tmpdir(), "scan-release-"));
  const config = join(work, "config");
  mkdirSync(join(config, "empty"), { recursive: true });
  for (const [file, text] of Object.entries(CONFIG)) writeFileSync(join(config, file), text);

  let results;
  try {
    const lockfile = await checkLockfile(source);
    const accepted = join(work, "lockfile");
    mkdirSync(accepted);
    writeFileSync(join(accepted, LOCKFILE), JSON.stringify(lockfile.lock, null, 2));
    // OSV-Scanner exits with an error when a lockfile names no packages.
    const dependencies = readOsv(lockfile.names.size ? JSON.parse(runOsv(accepted, config)) : {}, lockfile.names);
    dependencies.problems.unshift(...lockfile.problems);
    Object.assign(dependencies.scan, { registry: REGISTRY, folders: lockfile.folders, passed: dependencies.problems.length === 0 });
    const codeql = await runCodeql(source, work);
    results = {
      malware: readClamav(runClamav(build, work), nonEmptyFiles(build)),
      dependencies,
      secrets: readGitleaks({ source: JSON.parse(runGitleaks(source, config)), build: JSON.parse(runGitleaks(build, config)) }),
      code: readCodeql(codeql.sarif, codeql.queries, sourceFiles(source)),
      license: readLicence(JSON.parse(readFileSync(license, "utf8"))),
    };
    const bom = runSyft(accepted, config, name, version);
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
    const argv = process.argv.slice(2);
    if (argv[0] === "lockfile" || argv[0] === "installed") {
      const { source } = parseArgs(argv.slice(1));
      if (!source) throw new Refusal(`Usage: scan_release.mjs ${argv[0]} --source <repository>`);
      const { problems, packages, folders } = argv[0] === "lockfile" ? await checkLockfile(source) : { problems: checkInstalled(source) };
      for (const p of problems) console.log(`- ${p.replace(/[\u0000-\u001f\u007f]/g, "?")}`);
      if (problems.length) console.log(`${problems.length} problems.`);
      else if (argv[0] === "installed") console.log(`node_modules holds only what ${LOCKFILE} lists.`);
      else console.log(`${LOCKFILE}: ${packages} packages from the registry, ${folders.length} from folders of the repository.`);
      process.exit(problems.length ? 1 : 0);
    }
    const results = await scanRelease(parseArgs(argv));
    console.log("| Scan | Tool | Result |\n| --- | --- | --- |");
    for (const [key, r] of Object.entries(results)) console.log(`| ${key} | ${[r.scan.tool, r.scan.version].filter(Boolean).join(" ")} | ${r.scan.passed ? "passed" : "failed"} |`);
    const failed = Object.entries(results).filter(([, r]) => !r.scan.passed);
    for (const [key, r] of failed) {
      console.log(`\n${key}:`);
      // File names come from the app's repository: control characters are shown as "?", so a name
      // can't start a new line of the log.
      for (const p of r.problems) console.log(`- ${p.replace(/[\u0000-\u001f\u007f]/g, "?")}`);
    }
    if (failed.length) process.exit(1);
  } catch (e) {
    console.error(e instanceof Refusal ? e.message : e);
    process.exit(1);
  }
}

// Run as a command, also when reached through a symbolic link; not when imported by the tests.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) main();
