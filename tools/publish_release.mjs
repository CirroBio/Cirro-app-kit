#!/usr/bin/env node
// Publishes a gallery app's build as a release on a static site, such as the gh-pages branch of
// the app's repository served by GitHub Pages, for the Cirro App Gallery to open through a
// pointer dataset. See docs/publishing-gallery-apps.md.
//
//   node publish_release.mjs publish --build dist --site site --tag v1.4 \
//        [--commit <sha>] [--repository owner/repo] [--published <ISO date>] \
//        [--scans scans.json] [--sbom sbom.spdx.json]
//   node publish_release.mjs verify --site site [--earlier <folder>]
//   node publish_release.mjs fetch-live --url https://owner.github.io/repo/ --to <folder>
//
// The site layout (format 1), which the gallery reads:
//
//   .nojekyll                      so GitHub Pages serves every file as it is
//   versions.json                  { "format": 1, "releases": [ { "tag", "path", "published",
//                                    "commit", "repository" }, … ] }, newest first
//   releases/<tag>/cirro-app.json  the build's own cirro-app.json, plus "files": { "<path>":
//                                  "<sha256>" } for every other file, and "release": { … },
//                                  which holds the scan results (scan_release.mjs) as "scans"
//   releases/<tag>/sbom.spdx.json  the bill of materials, when one is given, listed in "files"
//   releases/<tag>/…               the build, as it was
//
// A release is never changed or replaced: publishing a tag that is already on the site fails.
// The release's fingerprint, which a pointer can pin, is the SHA-256 of its cirro-app.json.
//
// Needs Node 18 or later, and nothing else.

import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync, copyFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";

export const FORMAT = 1;
export const TAG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const MANIFEST = "cirro-app.json";
const VERSIONS = "versions.json";
const BOM = "sbom.spdx.json";
const MAX_FILES = 5000;

// A release version the release workflow accepts. The gallery opens the newest entry of
// versions.json as "latest", so a version is only ever added above the ones before it.
const VERSION_TAG = /^v(\d+)\.(\d+)\.(\d+)$/;

function newestVersion(releases) {
  const versions = releases.map((r) => VERSION_TAG.exec(r.tag)).filter(Boolean);
  return versions.reduce((a, b) => (a && !isNewer(b, a) ? a : b), null);
}

function isNewer(a, b) {
  const i = [1, 2, 3].find((n) => Number(a[n]) !== Number(b[n]));
  return i !== undefined && Number(a[i]) > Number(b[i]);
}

export const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

class Refusal extends Error {}

// Every file under a folder, as forward-slash paths relative to it, sorted.
//
// Refuses names starting with ".git" at any depth. On the gh-pages branch git would act on them
// (a .gitignore drops files from the commit, a .gitattributes rewrites line endings), and GitHub
// Pages' upload leaves out every .git and .github folder, so the site would not match the release.
function filesUnder(root) {
  const found = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (name.startsWith(".git")) throw new Refusal(`${relative(root, full)}: a name starting with ".git" can't be published.`);
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) throw new Refusal(`${relative(root, full)} is a symbolic link; publish the files themselves.`);
      if (stat.isDirectory()) walk(full);
      else found.push(relative(root, full).split(sep).join("/"));
    }
  };
  walk(root);
  return found.sort();
}

function readVersions(site) {
  const file = join(site, VERSIONS);
  return existsSync(file) ? readVersionsFile(file) : { format: FORMAT, releases: [] };
}

function readVersionsFile(file) {
  const versions = JSON.parse(readFileSync(file, "utf8"));
  if (versions.format !== FORMAT || !Array.isArray(versions.releases)) {
    throw new Refusal(`${file} is not a format ${FORMAT} list of releases.`);
  }
  return versions;
}

export function publish({ build, site, tag, commit, repository, scans, sbom, published = new Date().toISOString() }) {
  if (!TAG.test(tag ?? "")) throw new Refusal(`"${tag}" cannot be a release tag: use letters, digits, ".", "_" and "-", starting with a letter or digit.`);
  if (!existsSync(build) || !lstatSync(build).isDirectory()) throw new Refusal(`No build folder at ${build}. Build the app first.`);
  const versions = readVersions(site);
  const target = join(site, "releases", tag);
  if (existsSync(target) || versions.releases.some((r) => r.tag === tag)) {
    throw new Refusal(`Release ${tag} is already published. A published release is never changed; publish a new tag.`);
  }
  const version = VERSION_TAG.exec(tag);
  const newest = newestVersion(versions.releases);
  if (version && newest && !isNewer(version, newest)) {
    throw new Refusal(`${tag} is older than ${newest[0]}, which is already published. The gallery opens the last release published as the latest, so tag a version above ${newest[0]}.`);
  }

  const files = filesUnder(build);
  if (files.length > MAX_FILES) throw new Refusal(`The build has ${files.length} files; the gallery opens at most ${MAX_FILES}.`);
  let own = {};
  if (files.includes(MANIFEST)) {
    own = JSON.parse(readFileSync(join(build, MANIFEST), "utf8"));
    if (!own || typeof own !== "object" || Array.isArray(own)) throw new Refusal(`${MANIFEST} in the build is not a JSON object.`);
    if (own.source) throw new Refusal(`${MANIFEST} in the build is a pointer ("source"), not an app.`);
  }
  const entry = typeof own.entry === "string" ? own.entry : "index.html";
  if (!files.includes(entry)) throw new Refusal(`The build has no ${entry}, the page the gallery opens.`);
  if (sbom && files.includes(BOM)) throw new Refusal(`The build has a ${BOM}, the name the release's bill of materials is published under.`);

  const listed = {};
  mkdirSync(target, { recursive: true });
  for (const path of files) {
    if (path === MANIFEST) continue;
    const from = join(build, ...path.split("/"));
    listed[path] = sha256(readFileSync(from));
    mkdirSync(join(target, ...path.split("/").slice(0, -1)), { recursive: true });
    copyFileSync(from, join(target, ...path.split("/")));
  }
  if (sbom) {
    listed[BOM] = sha256(readFileSync(sbom));
    copyFileSync(sbom, join(target, BOM));
  }
  const release = { tag, published };
  if (commit) release.commit = commit;
  if (repository) release.repository = repository;
  if (scans) release.scans = JSON.parse(readFileSync(scans, "utf8"));
  if (sbom) release.sbom = BOM;
  const manifest = Buffer.from(`${JSON.stringify({ ...own, files: listed, release }, null, 2)}\n`);
  writeFileSync(join(target, MANIFEST), manifest);

  versions.releases = [{ tag, path: `releases/${tag}/`, published, commit: release.commit, repository: release.repository }, ...versions.releases];
  writeFileSync(join(site, VERSIONS), `${JSON.stringify(versions, null, 2)}\n`);
  writeFileSync(join(site, ".nojekyll"), "");
  return { tag, fingerprint: sha256(manifest), files: Object.keys(listed).length };
}

// Checks every release on a site against its own list of files, that versions.json says what each
// release's signed cirro-app.json says, and that the site holds nothing but the layout above, with
// no symbolic links. A .git at the site's root, from checking out the gh-pages branch, is left
// alone. With `earlier`, a folder holding an earlier copy of the site's versions.json and of each
// release's cirro-app.json (as fetch-live writes), also checks that every release it listed is
// still listed, in the same order, with only newer ones before it, and unchanged: the same
// published time, commit and cirro-app.json. Returns the problems found.
export function verify({ site, earlier }) {
  const problems = [];
  for (const name of readdirSync(site)) {
    if (name === ".git") continue;
    if (![".nojekyll", VERSIONS, "releases"].includes(name)) problems.push(`${name} is not part of the site's layout.`);
    else if (lstatSync(join(site, name)).isSymbolicLink()) return [`${name} is a symbolic link.`];
  }
  const versions = readVersions(site);
  if (!versions.releases.length) problems.push(`${VERSIONS} lists no releases.`);
  const tags = versions.releases.map((r) => r.tag);
  if (new Set(tags).size !== tags.length) problems.push(`${VERSIONS} lists a release more than once.`);
  const releases = join(site, "releases");
  if (existsSync(releases)) {
    for (const name of readdirSync(releases)) {
      if (!tags.includes(name)) problems.push(`releases/${name} is not listed in ${VERSIONS}.`);
      else if (lstatSync(join(releases, name)).isSymbolicLink()) return [`releases/${name} is a symbolic link.`];
    }
  }
  if (earlier) {
    const before = readVersionsFile(join(earlier, VERSIONS)).releases;
    const tail = versions.releases.slice(versions.releases.length - before.length);
    if (before.length > tags.length || before.some((r, i) => tail[i].tag !== r.tag)) {
      problems.push(`${VERSIONS} doesn't keep the earlier list of releases (${before.map((r) => r.tag).join(", ")}) in order after the newer ones.`);
    } else {
      before.forEach((r, i) => {
        if (tail[i].published !== r.published || tail[i].commit !== r.commit) problems.push(`Release ${r.tag} was published earlier with another time or commit.`);
        const now = join(site, "releases", r.tag, MANIFEST);
        const then = join(earlier, "releases", r.tag, MANIFEST);
        if (!existsSync(now) || sha256(readFileSync(now)) !== sha256(readFileSync(then))) problems.push(`Release ${r.tag}'s ${MANIFEST} is not the one published earlier.`);
      });
    }
  }
  for (const r of versions.releases) {
    const folder = join(site, ...String(r.path).split("/").filter(Boolean));
    if (!TAG.test(r.tag) || r.path !== `releases/${r.tag}/`) {
      problems.push(`Release ${JSON.stringify(r.tag)} is listed at ${JSON.stringify(r.path)}, not releases/<tag>/.`);
      continue;
    }
    const manifestFile = join(folder, MANIFEST);
    if (!existsSync(manifestFile)) {
      problems.push(`Release ${r.tag} has no ${MANIFEST}.`);
      continue;
    }
    const manifest = JSON.parse(readFileSync(manifestFile, "utf8"));
    for (const key of ["tag", "published", "commit", "repository"]) {
      if (r[key] !== manifest.release?.[key]) problems.push(`Release ${r.tag}: ${key} in ${VERSIONS} doesn't match its ${MANIFEST}.`);
    }
    const listed = manifest.files ?? {};
    for (const [path, hash] of Object.entries(listed)) {
      const file = join(folder, ...path.split("/"));
      if (!existsSync(file)) problems.push(`Release ${r.tag}: ${path} is listed but missing.`);
      else if (sha256(readFileSync(file)) !== hash) problems.push(`Release ${r.tag}: ${path} does not match its hash.`);
    }
    for (const path of filesUnder(folder)) {
      if (path !== MANIFEST && !Object.hasOwn(listed, path)) problems.push(`Release ${r.tag}: ${path} is not in its list of files, so the gallery will not serve it.`);
    }
  }
  return problems;
}

// Copies a live site's versions.json, and each listed release's cirro-app.json, into `to`, for
// verify's `earlier`. Returns false, copying nothing, if the site has no versions.json yet.
export async function fetchLive({ url, to }) {
  const get = async (path) => {
    const response = await fetch(new URL(path, url), { cache: "no-store" });
    if (response.status === 404 && path === VERSIONS) return null;
    if (!response.ok) throw new Refusal(`Couldn't read ${new URL(path, url)}: HTTP ${response.status}.`);
    return Buffer.from(await response.arrayBuffer());
  };
  const versionsBytes = await get(VERSIONS);
  if (!versionsBytes) return false;
  mkdirSync(to, { recursive: true });
  writeFileSync(join(to, VERSIONS), versionsBytes);
  for (const r of readVersionsFile(join(to, VERSIONS)).releases) {
    if (!TAG.test(r.tag ?? "")) throw new Refusal(`The live ${VERSIONS} lists ${JSON.stringify(r.tag)}, which is not a release tag.`);
    mkdirSync(join(to, "releases", r.tag), { recursive: true });
    writeFileSync(join(to, "releases", r.tag, MANIFEST), await get(`releases/${r.tag}/${MANIFEST}`));
  }
  return true;
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const args = { command };
  for (let i = 0; i < rest.length; i += 2) {
    if (!rest[i].startsWith("--") || rest[i + 1] === undefined) throw new Refusal(`Expected --name value pairs, got ${rest[i]}`);
    args[rest[i].slice(2)] = rest[i + 1];
  }
  return args;
}

async function main() {
  try {
    const args = parseArgs(process.argv.slice(2));
    if (args.command === "publish") {
      const result = publish(args);
      const pointer = { source: { url: "<the site's address>/", release: result.tag, sha256: result.fingerprint } };
      console.log(`Published release ${result.tag}: ${result.files} files.`);
      console.log(`Fingerprint: ${result.fingerprint}`);
      console.log(`A pointer pinned to this release:\n${JSON.stringify(pointer, null, 2)}`);
    } else if (args.command === "verify") {
      const problems = verify(args);
      for (const p of problems) console.log(p);
      if (problems.length) process.exit(1);
      console.log("Every release matches its list of files.");
    } else if (args.command === "fetch-live") {
      if (!/^https:\/\/.+\/$/.test(args.url ?? "")) throw new Refusal(`--url must be the site's https address, ending in "/".`);
      console.log((await fetchLive(args)) ? `Copied the live list of releases from ${args.url}.` : `${args.url} has no ${VERSIONS} yet.`);
    } else {
      console.log("Usage:\n  publish_release.mjs publish --build <dir> --site <dir> --tag <tag> [--commit <sha>] [--repository <owner/repo>] [--published <ISO date>] [--scans <scans.json>] [--sbom <sbom.spdx.json>]\n  publish_release.mjs verify --site <dir> [--earlier <dir>]\n  publish_release.mjs fetch-live --url <https address ending in /> --to <dir>");
      process.exit(2);
    }
  } catch (e) {
    console.error(e instanceof Refusal ? e.message : e);
    process.exit(1);
  }
}

// Run as a command, also when reached through a symbolic link; not when imported by the tests.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) main();
