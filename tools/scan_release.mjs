#!/usr/bin/env node
// Scans a gallery app's release before it is signed: the results go into the release's
// cirro-app.json as "release.scans", with an SPDX bill of materials beside it. Run by the publish
// job of .github/workflows/release-gallery-app.yml; see docs/publishing-gallery-apps.md.
//
//   node scan_release.mjs --source <the repository at the tag> --build <build folder> \
//        --out <folder> --name <owner/repo> --version <tag> --kit-commit <App Kit sha>
//   node scan_release.mjs lockfile --source <repository>    (the lockfile check alone)
//
// Writes <out>/scans.json and <out>/sbom.spdx.json, prints a summary, and exits 1 if any scan fails.
//
//   malware        ClamAV on the build, with a database updated just before
//   dependencies   package-lock.json: every package must come from the public npm registry with
//                  exactly the registry's integrity, and OSV-Scanner fails on a high or critical advisory,
//                  or a malicious-package report, for any package in it, dev dependencies too
//   secrets        Gitleaks on the source and on the build
//   code           CodeQL on the source (javascript-typescript, no build): fails on a high or
//                  critical security alert, and when a code file wasn't analysed or can't be
//   license        every file at the top of the source whose name says it may hold licence terms
//                  must be an open-source licence's text, word for word apart from copyright
//                  notices, and package.json's "license" must name it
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
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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
const CODEQL_QUERIES = "/codeql/qlpacks/codeql/javascript-queries/";

// The licences accepted as open source, each matched against its SPDX template.
const OPEN_SOURCE = ["0BSD", "AGPL-3.0-only", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "BSL-1.0", "EPL-2.0", "GPL-2.0-only", "GPL-3.0-only", "ISC", "LGPL-2.1-only", "LGPL-3.0-only", "MIT", "MPL-2.0", "Unlicense", "Zlib"];
const LICENCES = join(dirname(fileURLToPath(import.meta.url)), "licences");
// Every file at the top of the repository whose name says it may hold licence terms must be one of
// them, word for word. A NOTICE file, which Apache-2.0 asks to be kept with the code, may instead
// hold attribution lines.
const LICENCE_FILE = /licen|copying|copyright|legal|notice|patent|eula|terms/i;
const NOTICE_FILE = /notice/i;
// A COPYRIGHT file may instead hold copyright notices only.
const COPYRIGHT_FILE = /copyright/i;

export const BOM = "sbom.spdx.json";
const LOCKFILE = "package-lock.json";
// Lockfiles npm ci would read instead of package-lock.json, or that other installers read: the
// scans read package-lock.json only, so a repository with one of these is refused.
const OTHER_LOCKFILES = ["npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml", "bun.lock", "bun.lockb"];
export const REGISTRY = "https://registry.npmjs.org/";
const HIGH = 7.0;
const CRITICAL = 9.0;

class Refusal extends Error {}

// The licence check compares word sequences: case, punctuation, layout and the spelling "licence"
// don't count, and nothing else may differ from an SPDX template, apart from three things. Lines
// that are only a copyright notice (see COPYRIGHT_NOTICE) are skipped. A template's variable parts (see
// https://spdx.github.io/spdx-spec/v2.3/license-matching-guidelines-and-templates/) match the
// alternatives they list; where one allows any text, such as the holder named in a disclaimer, it
// matches at most a few words, none of them a word that could add a condition. And the heading
// "END OF TERMS AND CONDITIONS", which some copies of a licence have and others don't, is ignored.
const CONDITION_WORDS = new Set(["not", "no", "never", "except", "unless", "only", "may", "must", "shall", "provided", "without", "use", "sell", "resale", "commercial", "permission", "permitted", "forbid", "forbids", "prohibit", "prohibits", "prohibited"]);
// Words that a copyright notice's holder can't contain, on top of CONDITION_WORDS.
const NOT_A_HOLDER = new Set(["requires", "require", "required", "paid", "payment", "fee", "fees", "agreement", "reserved", "restricted", "restriction", "license", "licensed", "terms",
  "noncommercial", "exclusively", "solely", "forbidden", "research", "academic", "evaluation", "personal", "internal", "redistribution", "distribution", "deployment", "deploy"]);
// A copyright notice and nothing else: "Copyright", "(c)" or "©", years, and a holder, then an
// optional "All rights reserved". It must have "(c)", "©" or a year, so a wrapped line of a
// licence that starts with "copyright notice" isn't taken for one. The holder is at most 12 name
// words; then optionally a comma and a company suffix, "and contributors", "and others" or "and
// affiliates"; then optionally an <email or address>. A comma followed by anything else isn't a
// plain notice. The templates' own placeholders, such as Apache-2.0's appendix's "[name of
// copyright owner]", are holders too.
const YEARS = String.raw`(?:\d{4}(?:\s*[-–]\s*(?:\d{4}|present))?(?:\s*,\s*\d{4}(?:\s*[-–]\s*\d{4})?)*|\[yyyy\]|<year>)`;
const COPYRIGHT_NOTICE = new RegExp(String.raw`^\s*(?:copyright\s*(?:\(c\)|©)\s*(?:${YEARS},?(?:\s+|$))?|(?:copyright\s+)?(?:\(c\)|©)?\s*${YEARS},?(?:\s+|$)|(?:\(c\)|©)\s*)(.*?)\.?(?:\s+all rights reserved\.?)?\s*$`, "i");
const HOLDER = /^(?:\[name of copyright owner\]|<(?:copyright holders|name of author|owner)>)$|^(?:[\p{L}\p{N}&'’.-]+(?:\s+[\p{L}\p{N}&'’.-]+)*)?(?:\s*,\s*(?:(?:inc|llc|ltd|corp|gmbh|s\.a)\.?(?:\s+and\s+(?:affiliates|contributors|others))?|and\s+(?:affiliates|contributors|others)))?(?:\s*<[^<>\s]+>)?$/iu;
const ABBREVIATION = /\b(inc|ltd|co|corp|llc|jr|sr|st|bros|e\.v|b\.v|s\.a)\./gi;
function isCopyrightNotice(line) {
  const holder = line.match(COPYRIGHT_NOTICE)?.[1];
  if (holder === undefined || !HOLDER.test(holder)) return false;
  if (/[.;:!?]\s+\S/.test(holder.replace(ABBREVIATION, "$1"))) return false;
  const words = licenceWords(holder);
  return words.length <= 12 && !words.some((w) => CONDITION_WORDS.has(w) || NOT_A_HOLDER.has(w));
}
// The templates' own copyright lines, such as GPL-2.0's "Copyright (C) <year> <name of author>",
// which are optional when matching.
const TEMPLATE_COPYRIGHT_LINE = /^[^a-z0-9©]*(copyright\s*(\(c\)|©)|copyright\s+[[<{]?(\d|yyyy|year)|(\(c\)|©)\s*[[<{]?(\d|yyyy|year))/i;

function licenceWords(text) {
  return text.normalize("NFKC").toLowerCase().replace(/licence/g, "license").replace(/https/g, "http").split(/[^a-z0-9]+/).filter(Boolean);
}

// A template is a sequence of nodes: { word }, { alt: [sequence, ...] } (one of), { name: n } (one
// to n words, none of them CONDITION_WORDS), and { bullet: n } (up to n short words, such as "1"
// or "a" from "1." or "(a)").
const words = (text) => licenceWords(text).map((word) => ({ word }));
const sequence = (...items) => items.flatMap((i) => (typeof i === "string" ? words(i) : [i]));
const oneOf = (...choices) => ({ alt: choices.map((c) => (typeof c === "string" ? words(c) : c)) });
const optional = (...items) => ({ alt: [sequence(...items), []] });
const holder = { name: 10 };
// The variable parts the templates use, by their "match" pattern; any other stops the check, so a
// new template has to be looked at before it is used.
const VARIABLES = {
  ".+": [holder],
  ".*": [optional(holder)],
  ".{0,20}": [{ bullet: 3 }],
  ".{54,64}": [{ name: 14 }],
  "()|( of the theme)": [optional("of the theme")],
  "(BSD Zero[ -]Clause|Zero[ -]Clause BSD)( License)?( \\(0BSD\\))?": [oneOf("bsd zero clause", "zero clause bsd"), optional("license"), optional("0bsd")],
  "(SOFTWARE)|(THEME)": [oneOf("software", "theme")],
  "(The )?ISC License( \\(ISC[L]?\\))?:?": [optional("the"), ...words("isc license"), optional(oneOf("isc", "iscl"))],
  "(To obtain permission, contact .*)?": [optional("to obtain permission contact", holder)],
  ",|": [],
  "EXPRESS(ED)?": [oneOf("express", "expressed")],
};
const BSD_CLAUSE_3 = [oneOf(
  sequence("the name of", holder, "may not"),
  sequence("neither the", oneOf("name", "names"), "of", holder, "nor the names of", oneOf("its", "their", "any"), "contributors may"),
  sequence("neither the name of", holder, "nor the names of its authors and contributors may"),
  sequence("neither the name of", holder, "nor the names of", optional("specific"), "contributors may"),
  sequence("neither the name", holder, "nor the names of contributors may"),
  sequence("the names of", oneOf("its", "any", "the"), "contributors may not"),
  sequence("none of the names of", holder, "and any contributors may"),
  sequence("neither my name", holder, "nor the names of contributors to this code may"),
  sequence("neither name of copyright holders nor the names of its contributors may"),
)];
const END_OF_TERMS = licenceWords("end of terms and conditions");

function withoutEndOfTerms(nodes) {
  const out = [];
  for (const node of nodes) {
    out.push(node.alt ? { alt: node.alt.map(withoutEndOfTerms) } : node);
    const tail = out.slice(-END_OF_TERMS.length);
    if (tail.length === END_OF_TERMS.length && tail.every((n, i) => n.word === END_OF_TERMS[i])) out.length -= END_OF_TERMS.length;
  }
  return out;
}

function variable(name, match) {
  if (name === "organizationClause3") return BSD_CLAUSE_3;
  if (match in VARIABLES) return VARIABLES[match];
  const choices = match.replace(/\\s\+/g, " ");
  if (/^[A-Za-z ]*(\|[A-Za-z ]*)+$/.test(choices)) return [oneOf(...choices.split("|"))];
  throw new Error(`The licence templates have a variable part not handled here: ${name}, ${match}`);
}

function parseTemplate(template) {
  const stack = [[]];
  // The template's own copyright lines are optional, as a copy's are skipped.
  const lines = template.split("\n").map((l) => (TEMPLATE_COPYRIGHT_LINE.test(l) ? `<<beginOptional>>${l}<<endOptional>>` : l));
  for (const part of lines.join("\n").split(/(<<beginOptional>>|<<endOptional>>|<<var;.*?">>)/)) {
    if (part === "<<beginOptional>>") stack.push([]);
    else if (part === "<<endOptional>>") stack.at(-2).push({ alt: [stack.pop(), []] });
    else if (part.startsWith("<<var;")) {
      const name = part.match(/name="([^"]*)"/)[1];
      // A copyright notice, with the word "Copyright" before it when there is one: skipped.
      if (name === "copyright") { if (stack.at(-1).at(-1)?.word === "copyright") stack.at(-1).pop(); }
      else stack.at(-1).push(...variable(name, part.match(/match="(.*)">>$/)[1]));
    } else stack.at(-1).push(...words(part));
  }
  if (stack.length !== 1) throw new Error("A licence template's optional parts don't balance.");
  return withoutEndOfTerms(stack[0]);
}

function licenceTokens(text) {
  const kept = text.split("\n").filter((l) => !isCopyrightNotice(l)).join("\n");
  return withoutEndOfTerms(words(kept)).map((n) => n.word);
}

// Walks the template once, keeping every position in the text that the nodes so far can end at,
// so a long licence is checked in linear time.
function advance(nodes, positions, tokens) {
  for (const node of nodes) {
    if (positions.size === 0) break;
    const next = new Set();
    if (node.word) {
      for (const p of positions) if (tokens[p] === node.word) next.add(p + 1);
    } else if (node.alt) {
      for (const choice of node.alt) for (const p of advance(choice, positions, tokens)) next.add(p);
    } else if (node.name) {
      for (const p of positions) {
        for (let k = 0; k < node.name && p + k < tokens.length && !CONDITION_WORDS.has(tokens[p + k]); k++) next.add(p + k + 1);
      }
    } else {
      for (const p of positions) {
        next.add(p);
        for (let k = 0; k < node.bullet && /^[a-z0-9]{1,4}$/.test(tokens[p + k] ?? ""); k++) next.add(p + k + 1);
      }
    }
    positions = next;
  }
  return positions;
}

const matchesTemplate = (nodes, tokens) => advance(nodes, new Set([0]), tokens).has(tokens.length);

let templates;
function licenceTemplates() {
  templates ??= OPEN_SOURCE.map((id) => ({ id, nodes: parseTemplate(readFileSync(join(LICENCES, `${id}.template.txt`), "utf8")) }));
  return templates;
}

// Letters outside ASCII, outside copyright notices: small capitals and other look-alikes aren't
// letters to the word comparison, so a sentence written in them would be invisible to it.
const hasForeignLetters = (text) => /[^\x00-\x7f]/.test(text.split("\n").filter((l) => !isCopyrightNotice(l)).join("\n").replace(/[^\p{L}\p{N}\p{M}]/gu, ""));

// package.json's "license": one SPDX id, or several joined by OR, optionally in parentheses.
function declaredLicences(source) {
  const path = join(source, "package.json");
  const declared = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")).license : undefined;
  return typeof declared === "string" ? declared.replace(/^\((.*)\)$/, "$1").split(/\s+OR\s+/).map((id) => id.trim()) : [];
}

export function checkLicence(dir, kitCommit) {
  const files = {};
  const notices = [];
  const problems = [];
  for (const name of readdirSync(dir).sort()) {
    if (!LICENCE_FILE.test(name)) continue;
    const path = join(dir, name);
    if (!lstatSync(path).isFile()) {
      problems.push(`${name}: a licence must be a file, not a folder or a symbolic link.`);
      continue;
    }
    const text = readFileSync(path, "utf8");
    if (hasForeignLetters(text)) {
      problems.push(`${name}: has letters outside ASCII, which the licence check can't compare.`);
      continue;
    }
    const tokens = licenceTokens(text);
    const match = licenceTemplates().find((t) => matchesTemplate(t.nodes, tokens));
    if (match) files[name] = match.id;
    else if (COPYRIGHT_FILE.test(name)) {
      if (text.split("\n").every((l) => !l.trim() || isCopyrightNotice(l))) files[name] = "COPYRIGHT";
      else problems.push(`${name}: a COPYRIGHT file holds copyright notices only, one to a line.`);
    } else if (NOTICE_FILE.test(name)) notices.push({ name, text });
    else problems.push(`${name}: not the text of an accepted open-source licence (${OPEN_SOURCE.join(", ")}), word for word, apart from copyright notices.`);
  }
  const ids = [...new Set(Object.values(files))].filter((id) => id !== "COPYRIGHT").sort();
  for (const { name, text } of notices) {
    if (!ids.includes("Apache-2.0")) problems.push(`${name}: a NOTICE file is kept only with an Apache-2.0 licence; it isn't a licence text either.`);
    else if (licenceWords(text).some((w) => CONDITION_WORDS.has(w) || NOT_A_HOLDER.has(w))) problems.push(`${name}: a NOTICE file holds attribution only, without words such as "not", "only" or "requires".`);
    else files[name] = "NOTICE";
  }
  if (ids.length === 0 && problems.length === 0) problems.push("No licence file (such as LICENSE, LICENCE or COPYING) at the top of the repository.");
  const declared = declaredLicences(dir);
  if (ids.length && declared.sort().join() !== ids.join()) {
    problems.push(`package.json's "license" must be ${ids.length === 1 ? `"${ids[0]}"` : `"(${ids.join(" OR ")})"`}, the licence${ids.length === 1 ? "" : "s"} found, not ${declared.length ? `"${declared.join(" OR ")}"` : "missing"}.`);
  }
  return { scan: { tool: "App Kit license check", version: kitCommit, on: ["source"], passed: problems.length === 0, files }, problems };
}

// clamscan's output: its --version line, the files it found something in, and its summary.
export function readClamav(text) {
  const version = text.match(/^ClamAV ([\d.]+)\/(\d+)\//m);
  // The summary is the last thing clamscan prints; a file name with a line break in it can't stand in for it.
  const scanned = [...text.matchAll(/^Scanned files: (\d+)$/gm)].at(-1);
  const infected = [...text.matchAll(/^Infected files: (\d+)$/gm)].at(-1);
  if (!version || !scanned || !infected) throw new Error(`ClamAV's output wasn't understood:\n${text}`);
  const problems = text.split("\n").filter((l) => l.endsWith(" FOUND")).map((l) => l.replace(/^\/scan\//, ""));
  const found = Number(infected[1]);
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

// Ties every package the build installs to the package OSV-Scanner checks under its name and
// version. Each comes from the public npm registry at the address for that name and version, with
// exactly the integrity the registry gives it: npm accepts a tarball matching any one of several
// hashes, so a second hash would let another tarball in. A package bundled inside another
// (inBundle) has no address or integrity of its own, and must sit in a package from the registry
// whose own manifest bundles it, so it can only come out of that package's tarball.
export async function checkLockfile(source, lookup = registryManifest) {
  const problems = [];
  for (const other of OTHER_LOCKFILES) {
    if (existsSync(join(source, other))) problems.push(`${other}: only package-lock.json is read by the scans; remove ${other}.`);
  }
  const lock = JSON.parse(readFileSync(join(source, LOCKFILE), "utf8"));
  if (!(lock.lockfileVersion >= 2) || typeof lock.packages !== "object") {
    return { problems: [...problems, `${LOCKFILE} is lockfileVersion ${lock.lockfileVersion}; run npm install with npm 7 or later to write version 2 or 3.`], packages: 0 };
  }
  const registryPaths = new Map(); // lockfile path -> name@version, for packages from the registry
  const bundled = [];
  for (const [path, entry] of Object.entries(lock.packages)) {
    if (path === "") continue;
    if (!LOCKFILE_KEY.test(path)) { problems.push(`${path}: not a node_modules/<package name> path, with a name by npm's rules, which is the only kind npm ci installs from the registry.`); continue; }
    if (entry.link) { problems.push(`${path}: a link to a folder (a workspace or file: dependency), not a package from the registry.`); continue; }
    if (entry.inBundle) {
      if (entry.resolved !== undefined || entry.integrity !== undefined) { problems.push(`${path}: bundled in another package, but has its own resolved or integrity, so npm would download it.`); continue; }
      let top = path;
      while (parentPath(top) && lock.packages[parentPath(top)].inBundle) top = parentPath(top);
      bundled.push({ path, bundler: parentPath(top), name: installedName(top) });
      continue;
    }
    // The name OSV-Scanner and the bill of materials record must be the one npm installs, so an
    // alias (a "name" other than the key's) isn't accepted.
    const name = installedName(path);
    if (entry.name !== undefined && entry.name !== name) { problems.push(`${path}: named ${entry.name}, not ${name} as its path says; aliases aren't accepted.`); continue; }
    if (typeof entry.version !== "string" || !VERSION.test(entry.version)) { problems.push(`${path}: its version isn't a plain semantic version.`); continue; }
    const expected = `${REGISTRY}${name}/-/${name.split("/").pop()}-${entry.version}.tgz`;
    if (entry.resolved !== expected) { problems.push(`${path}: resolved from ${entry.resolved ?? "nowhere"}, not ${expected}.`); continue; }
    if (typeof entry.integrity !== "string" || /\s/.test(entry.integrity)) { problems.push(`${path}: its integrity must be one hash.`); continue; }
    registryPaths.set(path, { name, version: entry.version, integrity: entry.integrity });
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
    if (!names.includes(b.name)) problems.push(`${b.path}: marked as bundled, but ${b.bundler ? `${b.bundler} doesn't bundle ${b.name} in the registry's manifest` : "the app itself bundles nothing"}.`);
  }
  return { problems: problems.sort(), packages: unique.size };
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
export function readOsv(report) {
  const packages = { production: 0, dev: 0 };
  const advisories = { production: noSeverities(), dev: noSeverities() };
  const problems = [];
  for (const result of report.results ?? []) {
    for (const p of result.packages ?? []) {
      const group = (p.dependency_groups ?? []).includes("dev") ? "dev" : "production";
      packages[group] += 1;
      for (const advisory of p.groups ?? []) {
        const severity = advisorySeverity(advisory, p.vulnerabilities ?? []);
        advisories[group][severity] += 1;
        if (severity === "critical" || severity === "high") {
          problems.push(`${p.package.name}@${p.package.version}: ${advisory.ids.join(", ")} (${severity}).`);
        }
      }
    }
  }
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
    scan: { tool, version, bundle, sha256, suite: basename(suite, ".qls"), on: ["source"], passed: problems.length === 0, files: { code: files.length, extracted: files.length - skipped.length }, alerts, other },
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
    "clamscan --database=/db --version; clamscan --database=/db --recursive --infected --alert-exceeds-max=yes --alert-encrypted=yes --stdout /scan"], [0, 1]);
}

function runOsv(source, config) {
  return docker(["-v", `${source}:/src:ro`, "-v", `${config}:/config:ro`, TOOLS.osv.image,
    "scan", "source", "--config", "/config/osv-scanner.toml", "--lockfile", `/src/${LOCKFILE}`, "--format", "json", "--all-packages", "--verbosity", "error"], [0, 1]);
}

function runGitleaks(dir, config) {
  return docker(["--network", "none", "-v", `${dir}:/scan:ro`, "-v", `${config}:/config:ro`, TOOLS.gitleaks.image,
    "dir", "/scan", "--config", "/config/gitleaks.toml", "--gitleaks-ignore-path", "/config/empty", "--ignore-gitleaks-allow",
    "--redact", "--no-banner", "--log-level", "error", "--exit-code", "0", "--report-format", "json", "--report-path", "-"]);
}

function runSyft(source, config, name, version) {
  return docker(["--network", "none", "-e", "SYFT_CHECK_FOR_APP_UPDATE=false", "-v", `${source}:/src:ro`, "-v", `${config}:/config:ro`, TOOLS.syft.image,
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
    const lockfile = await checkLockfile(source);
    const dependencies = readOsv(JSON.parse(runOsv(source, config)));
    dependencies.problems.unshift(...lockfile.problems);
    Object.assign(dependencies.scan, { registry: REGISTRY, passed: dependencies.problems.length === 0 });
    const codeql = await runCodeql(source, work);
    results = {
      malware: readClamav(runClamav(build, work)),
      dependencies,
      secrets: readGitleaks({ source: JSON.parse(runGitleaks(source, config)), build: JSON.parse(runGitleaks(build, config)) }),
      code: readCodeql(codeql.sarif, codeql.queries, sourceFiles(source)),
      license: checkLicence(source, kitCommit),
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
    const argv = process.argv.slice(2);
    if (argv[0] === "lockfile") {
      const { source } = parseArgs(argv.slice(1));
      if (!source) throw new Refusal("Usage: scan_release.mjs lockfile --source <repository>");
      const { problems, packages } = await checkLockfile(source);
      for (const p of problems) console.log(`- ${p.replace(/[\u0000-\u001f\u007f]/g, "?")}`);
      console.log(problems.length ? `${LOCKFILE}: ${problems.length} problems.` : `${LOCKFILE}: ${packages} packages, all from the registry.`);
      process.exit(problems.length ? 1 : 0);
    }
    const results = await scanRelease(parseArgs(argv));
    console.log("| Scan | Tool | Result |\n| --- | --- | --- |");
    for (const [key, r] of Object.entries(results)) console.log(`| ${key} | ${r.scan.tool} ${r.scan.version} | ${r.scan.passed ? "passed" : "failed"} |`);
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
