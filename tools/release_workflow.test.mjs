// Checks on .github/workflows/release-gallery-app.yml. Run: node --test tools/
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { TOOLS } from "./scan_release.mjs";

const workflow = readFileSync(new URL("../.github/workflows/release-gallery-app.yml", import.meta.url), "utf8").split("\n");

// The lines of one job, from its "  <name>:" line to the next job's.
function jobLines(name) {
  const start = workflow.indexOf(`  ${name}:`);
  assert.notEqual(start, -1, `no job ${name}`);
  const end = workflow.findIndex((line, i) => i > start && /^ {0,2}\S/.test(line));
  return workflow.slice(start + 1, end === -1 ? undefined : end);
}

// A job's permissions, as written: a map, or the string of an inline value such as write-all.
function permissions(name) {
  const lines = jobLines(name);
  const at = lines.findIndex((line) => /^ {4}permissions:/.test(line));
  if (at === -1) return undefined;
  const inline = lines[at].replace(/^ {4}permissions:/, "").replace(/#.*/, "").trim();
  if (inline) return inline;
  const map = {};
  for (const line of lines.slice(at + 1)) {
    if (!/^ {6}\S/.test(line)) break;
    const [key, value] = line.replace(/#.*/, "").split(":").map((s) => s.trim());
    map[key] = value;
  }
  return map;
}

// The build job runs the contributor's own code (npm ci and the build command), so it must never
// be able to sign. Without a permissions key it would get everything the caller grants, which
// includes id-token and attestations.
test("the build job can read the repository and nothing else", () => {
  assert.deepEqual(permissions("build"), { contents: "read" });
});

test("only the publish job can sign", () => {
  assert.equal(permissions("publish")["id-token"], "write");
  assert.equal(permissions("publish").attestations, "write");
  assert.equal(workflow.some((line) => /^permissions:/.test(line)), false, "a workflow-level permissions key");
});

// The publish job scans the repository and the packages its lockfile names; the build can only be
// made from those when installing runs no package's scripts and the build has no network.
test("the build job installs without scripts and builds with no network", () => {
  const build = jobLines("build").join("\n").replace(/\\\n\s*/g, "");
  assert.match(build, /npm ci --ignore-scripts /);
  assert.doesNotMatch(build.replace(/npm ci --ignore-scripts /, ""), /npm (ci|install|i) /);
  assert.match(build, /docker run --rm --network none [^\n]*"\$BUILD_IMAGE" bash -c "\$BUILD_COMMAND"/);
  assert.equal(build.match(/BUILD_IMAGE: (\S+)/)[1], TOOLS.codeql.image);
});
