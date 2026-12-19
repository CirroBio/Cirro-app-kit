#!/usr/bin/env node
// Checks a gallery app's build before it is released: its cirro-app.json must be one the Cirro App
// Gallery reads without problems, and must carry what the public app catalog lists. Used by
// .github/workflows/release-gallery-app.yml; see docs/publishing-gallery-apps.md.
//
//   node check_gallery_app.mjs <build folder>
//
// Prints each problem and exits 1 if there are any. Needs Node 18 or later, and nothing else.

import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const MANIFEST = "cirro-app.json";

// The gallery's own limits.
const PROTOCOL_VERSIONS = [1];
const ICON_EXTENSIONS = ["svg", "png", "webp"];
const MAX_ICON_BYTES = 100_000;
const MAX_OUTSIDE_ADDRESSES = 20;
// An https origin with a plain DNS name (no IP addresses, no wildcards) and an optional port.
const OUTSIDE_ORIGIN = /^https:\/\/([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?(:[0-9]{1,5})?$/;

// The catalog's limits on what it lists.
const MAX_NAME = 40;
const MAX_DESCRIPTION = 200;
const MAX_KEYWORDS = 8;
const MAX_KEYWORD = 30;
const SCOPES = ["project", "source"];
// Markdown the card would show as raw characters: links, emphasis, code and headings.
const MARKDOWN = /\]\(|\*\*|__|`|^\s*#/m;

// The path itself if it is a plain relative path inside the build (no leading "/", no empty, "."
// or ".." parts), else null. The release tools compare paths as written, so "./index.html" is
// refused rather than tidied.
function cleanPath(path) {
  const parts = path.split("/");
  return parts.every((p) => p && p !== "." && p !== "..") ? path : null;
}

function fileSize(build, path) {
  const full = join(build, ...path.split("/"));
  return existsSync(full) && lstatSync(full).isFile() ? statSync(full).size : undefined;
}

const isText = (v) => typeof v === "string" && v.trim() !== "";

export function check(build) {
  const file = join(build, MANIFEST);
  if (!existsSync(file)) return [`The build has no ${MANIFEST}. A released app needs one, with at least name, description and icon.`];
  let m;
  try {
    m = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    return [`${MANIFEST} is not valid JSON: ${e.message}`];
  }
  if (!m || typeof m !== "object" || Array.isArray(m)) return [`${MANIFEST} is not a JSON object.`];

  const problems = [];
  if (m.source !== undefined) problems.push(`${MANIFEST} is a pointer ("source"), not an app.`);
  for (const key of ["files", "release"]) {
    if (m[key] !== undefined) problems.push(`${MANIFEST} has "${key}", which the release workflow writes. Remove it from the app's own manifest.`);
  }

  const entry = m.entry === undefined ? "index.html" : typeof m.entry === "string" ? cleanPath(m.entry) : null;
  if (!entry) problems.push(`entry ${JSON.stringify(m.entry)} must be a plain relative path inside the build, such as "index.html".`);
  else if (fileSize(build, entry) === undefined) problems.push(`The build has no ${entry}, the page the gallery opens.`);

  if (m.protocol !== undefined) {
    if (!Array.isArray(m.protocol) || !m.protocol.length || !m.protocol.every(Number.isInteger)) {
      problems.push(`protocol must be a list of protocol versions, such as [1].`);
    } else if (!m.protocol.some((v) => PROTOCOL_VERSIONS.includes(v))) {
      problems.push(`protocol ${JSON.stringify(m.protocol)} names no version the gallery speaks (${PROTOCOL_VERSIONS.join(", ")}).`);
    }
  }

  if (m.network !== undefined) {
    if (!Array.isArray(m.network)) problems.push(`network must be a list of https addresses.`);
    else {
      for (const address of m.network) {
        if (typeof address !== "string" || !OUTSIDE_ORIGIN.test(address)) {
          problems.push(`network address ${JSON.stringify(address)} must be an https origin with a plain host name, such as "https://api.example.org". Wildcards, IP addresses and paths are not accepted.`);
        }
      }
      if (m.network.length > MAX_OUTSIDE_ADDRESSES) problems.push(`network lists ${m.network.length} addresses; the gallery accepts at most ${MAX_OUTSIDE_ADDRESSES}.`);
    }
  }
  if (m.cirroApi !== undefined && typeof m.cirroApi !== "boolean") problems.push(`cirroApi must be true or false.`);

  if (!isText(m.name)) problems.push(`name is missing: the app's name, at most ${MAX_NAME} characters, is the title of its card.`);
  else if (m.name.length > MAX_NAME) problems.push(`name is ${m.name.length} characters; at most ${MAX_NAME}.`);

  if (!isText(m.description)) problems.push(`description is missing: one or two sentences, at most ${MAX_DESCRIPTION} characters, saying what the app is for.`);
  else {
    if (m.description.length > MAX_DESCRIPTION) problems.push(`description is ${m.description.length} characters; at most ${MAX_DESCRIPTION}.`);
    if (MARKDOWN.test(m.description)) problems.push(`description looks like Markdown; it is shown as plain text.`);
  }

  if (!isText(m.icon)) problems.push(`icon is missing: the path of an SVG, PNG or WebP image in the build.`);
  else {
    const icon = cleanPath(m.icon);
    const extension = icon?.slice(icon.lastIndexOf(".") + 1).toLowerCase();
    const size = icon ? fileSize(build, icon) : undefined;
    if (!icon || !ICON_EXTENSIONS.includes(extension)) problems.push(`icon ${JSON.stringify(m.icon)} must be the plain relative path of an SVG, PNG or WebP file in the build, such as "icon.svg".`);
    else if (size === undefined) problems.push(`The icon ${icon} is not in the build.`);
    else if (size > MAX_ICON_BYTES) problems.push(`The icon ${icon} is ${Math.ceil(size / 1000)} kB; an icon may be at most ${MAX_ICON_BYTES / 1000} kB.`);
  }

  if (m.keywords !== undefined) {
    if (!Array.isArray(m.keywords)) problems.push(`keywords must be a list of words.`);
    else {
      if (m.keywords.length > MAX_KEYWORDS) problems.push(`keywords has ${m.keywords.length} entries; at most ${MAX_KEYWORDS}.`);
      for (const k of m.keywords) {
        if (!isText(k) || k !== k.toLowerCase() || k.length > MAX_KEYWORD) problems.push(`keyword ${JSON.stringify(k)} must be lowercase text of at most ${MAX_KEYWORD} characters.`);
      }
    }
  }
  if (m.scope !== undefined && !SCOPES.includes(m.scope)) problems.push(`scope must be "project" or "source".`);
  return problems;
}

function main() {
  const build = process.argv[2];
  if (!build) {
    console.log("Usage: check_gallery_app.mjs <build folder>");
    process.exit(2);
  }
  if (!existsSync(build) || !lstatSync(build).isDirectory()) {
    console.error(`No build folder at ${build}. Build the app first.`);
    process.exit(1);
  }
  const problems = check(build);
  for (const p of problems) console.log(p);
  if (problems.length) process.exit(1);
  console.log(`${MANIFEST} is ready to release.`);
}

// Run as a command, also when reached through a symbolic link; not when imported by the tests.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) main();
