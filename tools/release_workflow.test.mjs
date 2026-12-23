// Checks on .github/workflows/release-gallery-app.yml. Run: node --test tools/
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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
// made from those when installing reads no configuration from the repository and runs no
// package's scripts, and the build has no network. The build gets a read-only copy of the
// repository without .git, and only its output folder is used afterwards.
test("the build job installs without scripts and builds with no network, from a read-only copy", () => {
  const build = jobLines("build").filter((line) => !/^\s*#/.test(line)).join("\n").replace(/\\\n\s*/g, "");
  assert.match(build, /tar -C app --exclude=\.\/\.git -cf - \. \| tar -C build-src -xf -/);
  assert.match(build, /rm -f build-src\/\.npmrc/);
  assert.match(build, /npm ci --ignore-scripts --no-audit --no-fund --registry=https:\/\/registry\.npmjs\.org\/ --replace-registry-host=never --userconfig="\$RUNNER_TEMP\/empty\.npmrc"/);
  assert.equal(build.match(/npm (ci|install|i) /g).length, 1);
  assert.match(build, /docker run --rm --network none [^\n]*-v "\$PWD\/build-src:\/src:ro" -v "\$PWD\/build-out:\/out" "\$BUILD_IMAGE"/);
  assert.equal(build.match(/BUILD_IMAGE: (\S+)/)[1], TOOLS.codeql.image);
  // After the build, only build-out/ is read.
  const after = build.slice(build.indexOf("- name: Refuse symbolic links and special files in the build"));
  assert.doesNotMatch(after.replace(/kit\/tools\/scan\.py app\b/, ""), /build-src|\bapp\//);
  // The installed packages are compared with the lockfile before the build runs any of their code.
  const installed = build.indexOf("scan_release.mjs installed --source build-src");
  assert.ok(installed > build.indexOf("npm ci ") && installed < build.indexOf("docker run "));
  assert.match(after, /path: build-out\n/);
});

// npm ci follows symbolic links, so one in the repository could make it write or delete outside
// the copy. The upload follows them too, and a FIFO could hang a step.
test("the build job refuses links and special files in the copy before installing, and in the build", () => {
  const build = jobLines("build").filter((line) => !/^\s*#/.test(line)).join("\n");
  const check = build.indexOf('odd=$(find build-src ! -type f ! -type d)');
  assert.notEqual(check, -1);
  assert.ok(check < build.indexOf("npm ci "), "checked before npm ci");
  assert.match(build, /odd=\$\(find build-out ! -type f ! -type d\)\n\s*if \[\[ -n "\$odd" \]\]; then\n[^\n]*\n\s*exit 1/);
  assert.ok(build.indexOf("find build-out") < build.indexOf("uses: actions/upload-artifact"));
});

// The repository's Actions cache is written by its own workflows, on any branch, and restoring
// it unpacks an archive anywhere on the runner.
test("no job restores a cache", () => {
  for (const job of ["build", "publish", "deploy"]) {
    const lines = jobLines(job).filter((line) => !/^\s*#/.test(line)).join("\n");
    assert.doesNotMatch(lines, /actions\/cache|^\s*cache(-dependency-path)?:/m, job);
  }
});

// The calling workflow can upload another artifact named gallery-build from a job of its own, so
// publish downloads the build job's upload by id and checks its files against the build job's
// digest of build-out, made the same way.
test("publish downloads the build job's artifact by id and checks it against the build job's digest", () => {
  const build = jobLines("build").filter((line) => !/^\s*#/.test(line)).join("\n");
  const publish = jobLines("publish").filter((line) => !/^\s*#/.test(line)).join("\n");
  assert.match(build, /outputs:\n\s+artifact-id: \$\{\{ steps\.upload\.outputs\.artifact-id \}\}\n\s+build-digest: \$\{\{ steps\.digest\.outputs\.digest \}\}/);
  assert.match(build, /uses: actions\/upload-artifact@\S+ # v[\d.]+\n\s+id: upload\n/);
  const digest = (text, dir) => text.match(new RegExp(`digest=\\$\\(cd ${dir} && (.*)\\)\\n`))?.[1];
  assert.equal(digest(build, "build-out"), "find . -type f -print0 | LC_ALL=C sort -z | xargs -0 -r sha256sum | sha256sum | cut -d' ' -f1");
  assert.equal(digest(publish, "build"), digest(build, "build-out"));
  assert.ok(build.indexOf("id: digest") > build.indexOf("find build-out ! -type f ! -type d"), "digest after the special-file check");
  assert.match(publish, /uses: actions\/download-artifact@\S+ # v[\d.]+\n\s+with:\n\s+artifact-ids: \$\{\{ needs\.build\.outputs\.artifact-id \}\}\n\s+merge-multiple: true\n\s+path: build\n/);
  assert.doesNotMatch(publish, /name: gallery-build/);
  assert.match(publish, /BUILD_DIGEST: \$\{\{ needs\.build\.outputs\.build-digest \}\}/);
  assert.match(publish, /if \[\[ -z "\$BUILD_DIGEST" \|\| "\$digest" != "\$BUILD_DIGEST" \]\]; then\n[^\n]*\n\s*exit 1/);
  assert.ok(publish.indexOf('"$digest" != "$BUILD_DIGEST"') < publish.indexOf("scan_release.mjs --source"), "checked before the scans");
});

test("the build job checks the lockfile before npm ci reads it", () => {
  const build = jobLines("build").filter((line) => !/^\s*#/.test(line)).join("\n");
  const check = build.indexOf("node kit/tools/scan_release.mjs lockfile --source build-src");
  assert.notEqual(check, -1);
  assert.ok(check < build.indexOf("npm ci "));
});

// publish_release.mjs writes into the gh-pages checkout, so a link there could redirect a write.
test("publish refuses links on gh-pages before writing to it", () => {
  const publish = jobLines("publish").filter((line) => !/^\s*#/.test(line)).join("\n");
  const check = publish.indexOf("odd=$(find site -path site/.git -prune -o ! -type f ! -type d -print)");
  assert.notEqual(check, -1);
  assert.ok(check > publish.indexOf("git worktree add ../site") && check < publish.indexOf("publish_release.mjs publish"));
});

// Any other command could carry the app itself, and no scan reads the command.
test("the build command and the tag take only the forms the scans and the gallery expect", () => {
  const build = jobLines("build").join("\n");
  const command = new RegExp(build.match(/command='(.*)'\n/)[1]);
  for (const ok of ["npm run build", "npm run build:gallery"]) assert.match(ok, command);
  for (const bad of ["npm run build; curl x", "npm run build && x", "echo x", "npm run build\nx", "npm run $(x)", "npm run -s x"]) assert.doesNotMatch(bad, command);
  assert.match(build, /if \[\[ ! "\$BUILD_COMMAND" =~ \$command \]\]; then\n[^\n]*\n\s*exit 1/);
  const tag = new RegExp(build.match(/"\$TAG" =~ (\S+) \]\]/)[1]);
  assert.match("v1.10.0", tag);
  for (const bad of ["v1.2", "v1.0.0-rc.1", "1.0.0", "v01.0.0"]) assert.doesNotMatch(bad, tag);
  assert.match(build, /if \[\[ "\$GITHUB_REF_TYPE" != tag \|\| ! "\$TAG" =~/);
});

// The steps that decide whether a release is signed and what is deployed, and their order.
test("publish checks its runners, commit and scans, then signs the release's cirro-app.json, then pushes", () => {
  const lines = jobLines("publish").filter((line) => !/^\s*#/.test(line)).join("\n");
  assert.match(lines, /^ {4}needs: build$/m);
  const steps = [
    'if [[ "$status" != ahead && "$status" != identical ]]; then',
    `if [[ $(grep -c '^hosted$' <<< "$jobs") -lt 2 ]] || grep -q '^other$' <<< "$jobs"; then`,
    "node kit/tools/check_gallery_app.mjs build",
    "node kit/tools/scan_release.mjs --source repo --build build --out scans",
    "publish_release.mjs publish",
    'publish_release.mjs verify --site "../$CHECKED_DIR"',
    "subject-path: ${{ env.CHECKED_DIR }}/releases/${{ env.TAG }}/cirro-app.json",
    "git push origin HEAD:refs/heads/gh-pages",
  ].map((step) => [step, lines.indexOf(step)]);
  for (const [i, [step, at]] of steps.entries()) assert.ok(at > (steps[i - 1]?.[1] ?? 0), step);
  assert.equal(permissions("publish").actions, "read");
});

// Runs the step's own filter on answers shaped as GitHub's.
test("publish refuses a run with a job on another runner, and accepts a re-run of failed jobs", () => {
  const lines = jobLines("publish").join("\n");
  const ran = lines.match(/ran='(.*)'\n/)[1];
  const filter = lines.match(/--jq "(\$ran .*)"\)\n/)[1].replace("$ran", () => ran).replaceAll('\\"', '"');
  const kinds = (...jobs) => execFileSync("jq", ["-r", filter], { input: JSON.stringify({ jobs }), encoding: "utf8" }).trim().split("\n");
  const hosted = { status: "completed", conclusion: "success", runner_group_id: 0, runner_group_name: "GitHub Actions" };
  const publishing = { ...hosted, status: "in_progress", conclusion: null };
  const waiting = { status: "queued", conclusion: null, runner_group_id: null, runner_group_name: null };
  const own = { ...hosted, runner_group_id: 1, runner_group_name: "Default" };
  const carriedOver = { ...hosted, runner_group_id: null };
  assert.deepEqual(kinds(hosted, publishing, waiting), ["hosted", "hosted"]);
  assert.deepEqual(kinds(hosted, { ...hosted, conclusion: "failure" }, carriedOver, publishing), ["hosted", "hosted"]);
  assert.deepEqual(kinds(own, carriedOver, publishing), ["other", "hosted"]);
  assert.deepEqual(kinds(hosted, { ...own, runner_group_id: null }, publishing), ["hosted", "other", "hosted"]);
  assert.deepEqual(kinds({ ...own, runner_group_name: "GitHub Actions" }, publishing), ["other", "hosted"]);
});

test("deploy checks every release against the live site and its signature before uploading", () => {
  const lines = jobLines("deploy").filter((line) => !/^\s*#/.test(line)).join("\n").replace(/\\\n\s*/g, "");
  assert.match(lines, /^ {4}needs: publish$/m);
  const upload = lines.indexOf("uses: actions/upload-pages-artifact");
  for (const step of [
    'verify --site "$SITE_DIR" --earlier live',
    '--repo "$GITHUB_REPOSITORY" --signer-workflow "$SIGNER" --source-ref "refs/tags/$tag" --deny-self-hosted-runners',
    'if [[ "$status" == ahead || "$status" == identical ]]; then on_main=$digest; fi',
    'if [[ -z "$on_main" ]]; then',
    "links=$(find site -path site/.git -prune -o -type l -print)",
  ]) assert.ok(lines.indexOf(step) !== -1 && lines.indexOf(step) < upload, step);
  // A re-run of the job in the same run needs an artifact name of its own.
  assert.equal(lines.match(/continue-on-error/g).length, 1, "a failed second try fails the job");
  assert.equal(lines.match(/name: github-pages-\$\{\{ github\.run_attempt \}\}/g).length, 3);
});
