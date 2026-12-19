// Tests for publish_release.mjs. Run: node --test tools/
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publish, sha256, verify } from "./publish_release.mjs";

function build(files) {
  const dir = mkdtempSync(join(tmpdir(), "build-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, ...path.split("/").slice(0, -1)), { recursive: true });
    writeFileSync(join(dir, ...path.split("/")), text);
  }
  return dir;
}

test("publishes releases newest first, with a hash for every file", () => {
  const site = mkdtempSync(join(tmpdir(), "site-"));
  const one = publish({ build: build({ "index.html": "<p>1</p>", "assets/app.js": "1", "cirro-app.json": '{"network":["https://a.example"]}' }), site, tag: "v1", commit: "abc", repository: "o/r", published: "2026-01-01T00:00:00Z" });
  publish({ build: build({ "index.html": "<p>2</p>" }), site, tag: "v2" });
  const versions = JSON.parse(readFileSync(join(site, "versions.json"), "utf8"));
  assert.equal(versions.format, 1);
  assert.deepEqual(versions.releases.map((r) => [r.tag, r.path]), [["v2", "releases/v2/"], ["v1", "releases/v1/"]]);
  assert.equal(versions.releases[1].commit, "abc");
  const manifestBytes = readFileSync(join(site, "releases/v1/cirro-app.json"));
  const manifest = JSON.parse(manifestBytes);
  assert.deepEqual(manifest.network, ["https://a.example"]);
  assert.deepEqual(manifest.files, { "assets/app.js": sha256("1"), "index.html": sha256("<p>1</p>") });
  assert.equal(manifest.release.tag, "v1");
  assert.equal(one.fingerprint, sha256(manifestBytes));
  assert.equal(readFileSync(join(site, "releases/v1/assets/app.js"), "utf8"), "1");
  assert.deepEqual(verify({ site }), []);
});

test("never changes a published release", () => {
  const site = mkdtempSync(join(tmpdir(), "site-"));
  publish({ build: build({ "index.html": "a" }), site, tag: "v1" });
  assert.throws(() => publish({ build: build({ "index.html": "b" }), site, tag: "v1" }), /already published/);
  assert.equal(readFileSync(join(site, "releases/v1/index.html"), "utf8"), "a");
});

test("refuses what the gallery would refuse", () => {
  const site = mkdtempSync(join(tmpdir(), "site-"));
  for (const tag of ["../x", "", "v 1", ".hidden"]) assert.throws(() => publish({ build: build({ "index.html": "a" }), site, tag }), /cannot be a release tag/);
  assert.throws(() => publish({ build: build({ "app.js": "a" }), site, tag: "v1" }), /no index.html/);
  assert.throws(() => publish({ build: build({ "index.html": "a", "cirro-app.json": '{"source":{"url":"https://x/"}}' }), site, tag: "v1" }), /pointer/);
  const linked = build({ "index.html": "a" });
  symlinkSync("/etc/hostname", join(linked, "link"));
  assert.throws(() => publish({ build: linked, site, tag: "v1" }), /symbolic link/);
});

test("verify finds files changed after publishing", () => {
  const site = mkdtempSync(join(tmpdir(), "site-"));
  publish({ build: build({ "index.html": "a" }), site, tag: "v1" });
  writeFileSync(join(site, "releases/v1/index.html"), "changed");
  writeFileSync(join(site, "releases/v1/extra.js"), "added");
  const problems = verify({ site });
  assert.equal(problems.length, 2);
  assert.match(problems.join("\n"), /index.html does not match/);
  assert.match(problems.join("\n"), /extra.js is not in its list/);
});

test("verify refuses files outside the layout and unlisted releases", () => {
  const site = mkdtempSync(join(tmpdir(), "site-"));
  publish({ build: build({ "index.html": "a" }), site, tag: "v1" });
  mkdirSync(join(site, "releases/v0"));
  writeFileSync(join(site, "releases/v0/index.html"), "old");
  writeFileSync(join(site, "extra.html"), "x");
  const problems = verify({ site }).join("\n");
  assert.match(problems, /releases\/v0 is not listed/);
  assert.match(problems, /extra.html is not part of the site's layout/);
});

test("verify finds a list of releases rolled back from an earlier one", () => {
  const site = mkdtempSync(join(tmpdir(), "site-"));
  publish({ build: build({ "index.html": "a" }), site, tag: "v1" });
  publish({ build: build({ "index.html": "b" }), site, tag: "v2" });
  const earlier = join(mkdtempSync(join(tmpdir(), "previous-")), "versions.json");
  writeFileSync(earlier, readFileSync(join(site, "versions.json")));
  publish({ build: build({ "index.html": "c" }), site, tag: "v3" });
  assert.deepEqual(verify({ site, previous: earlier }), []);

  const rolledBack = mkdtempSync(join(tmpdir(), "site-"));
  publish({ build: build({ "index.html": "a" }), site: rolledBack, tag: "v1" });
  assert.match(verify({ site: rolledBack, previous: earlier }).join(), /doesn't keep the earlier list/);
});
