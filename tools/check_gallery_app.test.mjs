// Tests for check_gallery_app.mjs. Run: node --test tools/
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check } from "./check_gallery_app.mjs";

const READY = { entry: "index.html", protocol: [1], name: "Plate viewer", description: "Shows the wells of a plate and the samples in each.", icon: "icon.svg" };

function build(manifest, files = { "index.html": "<p>app</p>", "icon.svg": "<svg/>" }) {
  const dir = mkdtempSync(join(tmpdir(), "build-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, ...path.split("/").slice(0, -1)), { recursive: true });
    writeFileSync(join(dir, ...path.split("/")), text);
  }
  if (manifest !== undefined) writeFileSync(join(dir, "cirro-app.json"), typeof manifest === "string" ? manifest : JSON.stringify(manifest));
  return dir;
}

test("passes a manifest with what the catalog lists", () => {
  assert.deepEqual(check(build(READY)), []);
  assert.deepEqual(check(build({ ...READY, keywords: ["flow cytometry", "qc"], scope: "source", network: ["https://api.example.org"], cirroApi: true })), []);
});

test("needs name, description and icon", () => {
  assert.match(check(build(undefined))[0], /no cirro-app.json/);
  const problems = check(build({ entry: "index.html" })).join("\n");
  assert.match(problems, /name is missing/);
  assert.match(problems, /description is missing/);
  assert.match(problems, /icon is missing/);
});

test("holds the catalog's limits", () => {
  const problems = check(build({ ...READY, name: "x".repeat(41), description: "See [the docs](https://x.example).", keywords: ["QC"], scope: "tenant" })).join("\n");
  assert.match(problems, /name is 41 characters/);
  assert.match(problems, /looks like Markdown/);
  assert.match(problems, /keyword "QC"/);
  assert.match(problems, /scope must be/);
});

test("refuses what the gallery would ignore or refuse", () => {
  assert.match(check(build({ ...READY, icon: "icon.gif" }, { "index.html": "", "icon.gif": "" })).join(), /SVG, PNG or WebP/);
  assert.match(check(build({ ...READY, icon: "missing.svg" })).join(), /not in the build/);
  assert.match(check(build(READY, { "index.html": "", "icon.svg": "x".repeat(100_001) })).join(), /at most 100 kB/);
  for (const entry of ["../index.html", "./index.html", "/index.html", "a//index.html"]) {
    assert.match(check(build({ ...READY, entry })).join(), /plain relative path/, entry);
  }
  assert.match(check(build({ ...READY, icon: "/icon.svg" })).join(), /plain relative path/);
  assert.match(check(build({ ...READY, entry: "app.html" })).join(), /no app.html/);
  assert.match(check(build({ ...READY, protocol: [2] })).join(), /no version the gallery speaks/);
  assert.match(check(build({ ...READY, network: ["https://*.example.org", "http://a.example"] })).join("\n"), /\*\.example\.org[\s\S]*http:\/\/a\.example/);
  assert.match(check(build({ ...READY, source: { url: "https://x.example/" } })).join(), /pointer/);
  assert.match(check(build({ ...READY, files: {} })).join(), /release workflow writes/);
  assert.match(check(build("{not json")).join(), /not valid JSON/);
});
