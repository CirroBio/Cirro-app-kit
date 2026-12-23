// Tests for publish_release.mjs. Run: node --test tools/
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { fetchLive, publish, sha256, verify } from "./publish_release.mjs";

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

test("adds the scan results to release, and the bill of materials as a listed file", () => {
  const site = mkdtempSync(join(tmpdir(), "site-"));
  const results = build({ "scans.json": '{"secrets":{"tool":"Gitleaks","passed":true}}', "sbom.spdx.json": '{"spdxVersion":"SPDX-2.3"}' });
  publish({ build: build({ "index.html": "a" }), site, tag: "v1", scans: join(results, "scans.json"), sbom: join(results, "sbom.spdx.json") });
  const manifest = JSON.parse(readFileSync(join(site, "releases/v1/cirro-app.json"), "utf8"));
  assert.deepEqual(manifest.release.scans, { secrets: { tool: "Gitleaks", passed: true } });
  assert.equal(manifest.release.sbom, "sbom.spdx.json");
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(site, "versions.json"), "utf8")).releases[0]), ["tag", "path", "published"]);
  assert.equal(manifest.files["sbom.spdx.json"], sha256('{"spdxVersion":"SPDX-2.3"}'));
  assert.deepEqual(verify({ site }), []);
  assert.throws(() => publish({ build: build({ "index.html": "a", "sbom.spdx.json": "{}" }), site, tag: "v2", sbom: join(results, "sbom.spdx.json") }), /bill of materials/);
});

test("never changes a published release", () => {
  const site = mkdtempSync(join(tmpdir(), "site-"));
  publish({ build: build({ "index.html": "a" }), site, tag: "v1" });
  assert.throws(() => publish({ build: build({ "index.html": "b" }), site, tag: "v1" }), /already published/);
  assert.equal(readFileSync(join(site, "releases/v1/index.html"), "utf8"), "a");
});

// The gallery opens the first release listed as "latest".
test("refuses a version below the newest one published", () => {
  const site = mkdtempSync(join(tmpdir(), "site-"));
  for (const tag of ["v1.9.0", "v1.10.0"]) publish({ build: build({ "index.html": tag }), site, tag });
  for (const tag of ["v1.9.1", "v0.99.0"]) assert.throws(() => publish({ build: build({ "index.html": "a" }), site, tag }), /older than v1\.10\.0/);
  publish({ build: build({ "index.html": "a" }), site, tag: "v2.0.0" });
  assert.deepEqual(verify({ site }), []);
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

// An earlier copy of a site, as fetch-live writes it: versions.json and each release's cirro-app.json.
function snapshot(site) {
  const dir = mkdtempSync(join(tmpdir(), "earlier-"));
  writeFileSync(join(dir, "versions.json"), readFileSync(join(site, "versions.json")));
  for (const r of JSON.parse(readFileSync(join(site, "versions.json"), "utf8")).releases) {
    mkdirSync(join(dir, "releases", r.tag), { recursive: true });
    writeFileSync(join(dir, "releases", r.tag, "cirro-app.json"), readFileSync(join(site, "releases", r.tag, "cirro-app.json")));
  }
  return dir;
}

test("verify finds a list of releases rolled back from an earlier one", () => {
  const site = mkdtempSync(join(tmpdir(), "site-"));
  publish({ build: build({ "index.html": "a" }), site, tag: "v1" });
  publish({ build: build({ "index.html": "b" }), site, tag: "v2" });
  const earlier = snapshot(site);
  publish({ build: build({ "index.html": "c" }), site, tag: "v3" });
  assert.deepEqual(verify({ site, earlier }), []);

  const rolledBack = mkdtempSync(join(tmpdir(), "site-"));
  publish({ build: build({ "index.html": "a" }), site: rolledBack, tag: "v1" });
  assert.match(verify({ site: rolledBack, earlier }).join(), /doesn't keep the earlier list/);
});

test("verify finds a release replaced under the same tag", () => {
  const site = mkdtempSync(join(tmpdir(), "site-"));
  publish({ build: build({ "index.html": "a" }), site, tag: "v1", commit: "abc", published: "2026-01-01T00:00:00Z" });
  const earlier = snapshot(site);
  const replaced = mkdtempSync(join(tmpdir(), "site-"));
  publish({ build: build({ "index.html": "other" }), site: replaced, tag: "v1", commit: "def", published: "2026-02-01T00:00:00Z" });
  const problems = verify({ site: replaced, earlier }).join("\n");
  assert.match(problems, /another time or commit/);
  assert.match(problems, /not the one published earlier/);
});

test("verify refuses unlisted files named like Object properties", () => {
  const site = mkdtempSync(join(tmpdir(), "site-"));
  publish({ build: build({ "index.html": "a" }), site, tag: "v1" });
  writeFileSync(join(site, "releases/v1/constructor"), "x");
  writeFileSync(join(site, "releases/v1/toString"), "x");
  assert.equal(verify({ site }).filter((p) => /is not in its list of files/.test(p)).length, 2);
});

test("fetchLive copies the live list and manifests, and reports a site with none", async () => {
  const site = mkdtempSync(join(tmpdir(), "site-"));
  publish({ build: build({ "index.html": "a" }), site, tag: "v1" });
  const server = createServer((request, response) => {
    const file = join(site, decodeURIComponent(new URL(request.url, "http://x").pathname).replace(/^\/live\//, ""));
    if (!request.url.startsWith("/live/") || !existsSync(file)) return response.writeHead(404).end();
    response.end(readFileSync(file));
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const to = mkdtempSync(join(tmpdir(), "earlier-"));
    assert.equal(await fetchLive({ url: `${base}/live/`, to }), true);
    assert.deepEqual(verify({ site, earlier: to }), []);
    assert.equal(await fetchLive({ url: `${base}/none/`, to: mkdtempSync(join(tmpdir(), "earlier-")) }), false);
  } finally {
    server.close();
  }
});

test("refuses names starting with .git anywhere in the build", () => {
  const site = mkdtempSync(join(tmpdir(), "site-"));
  for (const path of [".gitignore", ".gitattributes", ".github/workflows/x.yml", "assets/.git/config", "a/.gitmodules"]) {
    assert.throws(() => publish({ build: build({ "index.html": "a", [path]: "x" }), site, tag: "v1" }), /starting with "\.git"/, path);
  }
});

test("verify leaves a .git at the site's root alone, as the default site folder has", () => {
  const site = mkdtempSync(join(tmpdir(), "site-"));
  publish({ build: build({ "index.html": "a" }), site, tag: "v1.0.0" });
  writeFileSync(join(site, ".git"), "gitdir: /elsewhere\n");
  assert.deepEqual(verify({ site }), []);
  mkdirSync(join(site, "releases/v1.0.0/.git"));
  assert.throws(() => verify({ site }), /starting with "\.git"/);
});

test("verify refuses symbolic links in the layout", () => {
  const linkedVersions = mkdtempSync(join(tmpdir(), "site-"));
  publish({ build: build({ "index.html": "a" }), site: linkedVersions, tag: "v1" });
  const real = join(mkdtempSync(join(tmpdir(), "elsewhere-")), "versions.json");
  writeFileSync(real, readFileSync(join(linkedVersions, "versions.json")));
  rmSync(join(linkedVersions, "versions.json"));
  symlinkSync(real, join(linkedVersions, "versions.json"));
  assert.match(verify({ site: linkedVersions }).join(), /versions.json is a symbolic link/);

  const linkedRelease = mkdtempSync(join(tmpdir(), "site-"));
  publish({ build: build({ "index.html": "a" }), site: linkedRelease, tag: "v1" });
  renameSync(join(linkedRelease, "releases/v1"), join(linkedRelease, "v1-real"));
  symlinkSync(join(linkedRelease, "v1-real"), join(linkedRelease, "releases/v1"));
  assert.match(verify({ site: linkedRelease }).join(), /releases\/v1 is a symbolic link/);
});

test("verify finds versions.json disagreeing with a release's signed cirro-app.json", () => {
  const site = mkdtempSync(join(tmpdir(), "site-"));
  publish({ build: build({ "index.html": "a" }), site, tag: "v1", commit: "abc", repository: "o/r", published: "2026-01-01T00:00:00Z" });
  const versions = JSON.parse(readFileSync(join(site, "versions.json"), "utf8"));
  versions.releases[0].commit = "def";
  versions.releases[0].published = "2027-01-01T00:00:00Z";
  writeFileSync(join(site, "versions.json"), JSON.stringify(versions));
  const problems = verify({ site }).join("\n");
  assert.match(problems, /commit in versions.json doesn't match/);
  assert.match(problems, /published in versions.json doesn't match/);
});
