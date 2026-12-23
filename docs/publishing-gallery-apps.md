# Publishing gallery apps

> **Not open yet.** The release workflow hasn't had its first full run on GitHub, and the public catalog hasn't launched. Until then, save the app to a Cirro project from the gallery's builder, with "Save to Cirro…".

A Cirro gallery app can be kept in its own public GitHub repository and released to that repository's GitHub Pages site by pushing a tag. Each release is built, checked and signed by the App Kit's release workflow, which never changes one it has published. The public app catalog lists apps whose releases pass its listing rule, and the Cirro App Gallery opens a release through the catalog or through a **pointer**: a small app dataset in a Cirro project that names the published site.

This page covers apps for the gallery, which talk to Cirro only through the gallery. Standalone apps that sign users in themselves are deployed as described in [deployment](deployment.md).

## How it fits together

```
app repository ── tag v1.4.0 ──► App Kit release workflow: build, scan, check, sign
                                        │
                                        ▼
                     gh-pages branch: releases/v1.4.0/…, versions.json
                                        │ deployed with every earlier release
                                        ▼
                     https://<owner>.github.io/<repository>/
                          │                                  │
       app catalog: checks the signature and scans,     Cirro project: pointer dataset
       pins the release                                  { "source": { "url": "…" } }
                          │                                  │
                          └──────► gallery: reads the release, checks every file, runs it
```

- **Each release gets its own folder** on the site, `releases/<tag>/`, and is never changed after it is published. `versions.json` lists the releases, newest first.
- **Each release's `cirro-app.json` lists a SHA-256 hash of every file.** The SHA-256 of that `cirro-app.json` is the release's **fingerprint**, and it is the one file the release workflow signs.
- **The gallery checks every file against the list** before the app sees it, and refuses files that were changed after publishing. An approval in the gallery covers one fingerprint, so a new release asks the user again.

## Check first

These stop a release, and are easier to deal with before the app is built. [The scans](#the-scans) has the full rules.

- **The app must be at the top of its repository.** `package.json`, `package-lock.json` and the licence are read from there. An app in a subfolder, such as `web/` in a pipeline's repository, or in an npm workspace needs a repository of its own.
- **npm only.** A yarn, pnpm or bun project needs a `package-lock.json`, and no other lockfile.
- **No Svelte, Astro, MDX or other source CodeQL can't read.** React, Vue and plain JavaScript or TypeScript are fine.
- **Some packages can't be used**: those installed from git or a tarball's address, npm aliases (Jest, glob 10 and rimraf 5 bring some in), a package with its own `npm-shrinkwrap.json`, and any version with a high or critical advisory, which the npm release of SheetJS (`xlsx`) has.
- **No symbolic links**, such as a `CLAUDE.md` that links to `AGENTS.md`.
- **No minified files** (`*.min.js`) in the repository: install them from npm.

## Setting up a repository

1. **Start the app, then add the template.** Start from the gallery's starter (see [its docs](https://gallery.apps.cirro.bio/docs/llms.txt)), or from an app you already have. Then copy the contents of [`templates/gallery-app/repository/`](../templates/gallery-app/README.md) over it, hidden folders included. The template replaces the starter's `README.md` and `CLAUDE.md`, and holds the release workflow's caller, an MIT `LICENSE`, a `reviews/` folder, Dependabot settings and a Scorecard workflow. Fill in the year and owner in `LICENSE`, or keep the repository's own open-source licence in its place. In `.github/workflows/release.yml`, replace `APP_KIT_COMMIT` with the full SHA of a commit on the App Kit's `main` that you have reviewed.
2. **Commit a `package-lock.json` resolved from the public npm registry.** Each package must come from `https://registry.npmjs.org/`, with the registry's integrity, or be [a folder of the repository](#the-gallery-client). A lockfile written through a mirror or proxy names the mirror: delete it and `node_modules`, and run `npm install --registry=https://registry.npmjs.org/`. The release ignores the repository's `.npmrc`. It installs with `npm ci --ignore-scripts` and builds with no network, so the build can't download anything, and a package that needs its install script to work can't be used.
3. **Build with relative paths.** The gallery serves the app from a folder of its own, so links between the build's files must be relative. In Vite, set `base: "./"`. The build goes to `dist/` unless `release.yml` says otherwise. It can't contain symbolic links, or any file or folder whose name starts with `.git` (such as `.gitignore` or `.github/`): git would act on those on the `gh-pages` branch, and Pages leaves `.git` and `.github` folders out.
4. **Write `cirro-app.json`** in the build's root (in Vite, `public/cirro-app.json`). Besides what the gallery reads (`entry`, `protocol`, `network`, `cirroApi`), a release needs:

   | Key | Rule |
   | --- | --- |
   | `name` | Required. At most 40 characters. The title of the app's card |
   | `description` | Required. One or two sentences, at most 200 characters, plain text |
   | `icon` | Required. An SVG, PNG or WebP file in the build, at most 100 kB |
   | `keywords` | Optional. At most 8, each lowercase and at most 30 characters |
   | `scope` | Optional. `"project"` (the default), or `"source"` for an app that works on a whole data source, so the gallery doesn't ask for a project |

   `entry` and `icon` are plain relative paths, such as `index.html`, with no leading `/` or `./`. The release workflow writes `files` and `release`; the app's own manifest never has them. To check a build before tagging, from a checkout of the App Kit: `node tools/check_gallery_app.mjs ../my-app/dist`. To check the lockfile: `node tools/scan_release.mjs lockfile --source ../my-app`.
5. **Turn on the settings** in the next section.

The repository can be any public GitHub repository. It must be public: signing is free only for public repositories, and the gallery runs in the browser, with no way to hold a GitHub token.

### The gallery client

The gallery's client library, `@cirrobio/gallery-client`, isn't on npm. The starter carries it as a tarball in `vendor/`, which the scans can't read, so a release refuses it. Before the first release, unpack it into a folder of the repository and depend on the folder:

```bash
mkdir -p vendor/gallery-client
tar -xzf vendor/cirrobio-gallery-client-*.tgz -C vendor/gallery-client --strip-components=1
rm vendor/cirrobio-gallery-client-*.tgz
npm install ./vendor/gallery-client
echo '!vendor/*/dist' >> .gitignore
```

The last line matters: the starter's `.gitignore` leaves out every `dist` folder, the client's included. The app's imports don't change. An app that wasn't made from the starter downloads the tarball from the gallery first, at the address in the gallery's reference.

Any other package can be kept in the repository the same way. Its code is then scanned as the app's own source. OSV-Scanner doesn't look it up, and it isn't in the bill of materials: `release.scans.dependencies.folders` lists such folders.

## Settings to turn on

A repository owner turns these on once; the release workflow can't. The listing rule doesn't read the repository's own alerts: the release's scans decide it. CodeQL, secret scanning and Dependabot find problems between releases, before the next release's scans would stop it.

| Setting | Where | Why |
| --- | --- | --- |
| **Pages source: GitHub Actions** | Settings → Pages → Build and deployment → Source | **Required.** The release workflow deploys the site itself |
| **`github-pages` environment: deploy from tags `v*` only** | Settings → Environments → `github-pages` → Deployment branches and tags → Selected, add the tag rule `v*` | **Required.** By default the environment accepts only the default branch, so the deploy is refused after the release is signed; if that happens, add the rule and re-run the failed job. With it, only a release can change the site. An app whose own site deploys from `main` adds a rule for `main` as well |
| **Enforce HTTPS** | Settings → Pages | **Required.** The deploy reads the live site over `https` |
| **CodeQL default setup** | Settings → Advanced Security (Code security on some accounts) → Code scanning → CodeQL analysis → Set up → Default | Recommended. Alerts on the default branch between releases |
| **Secret scanning, with push protection** | Settings → Advanced Security → Secret Protection | Recommended. Push protection stops most secrets before they are committed |
| **Dependabot alerts and security updates** | Settings → Advanced Security → Dependabot | Recommended. Pull requests for vulnerable dependencies, which would otherwise fail the next release's dependency scan. Version updates come from the template's `.github/dependabot.yml` |
| **Ruleset for `gh-pages`: restrict deletions, block force pushes** | Settings → Rules → Rulesets → New branch ruleset, target `gh-pages` | Published releases can't be erased by rewriting the branch. Ordinary pushes, which the release workflow makes, still work |
| **Ruleset for tags `v*`: restrict updates and deletions** | Settings → Rules → Rulesets → New tag ruleset, target `v*` | A released tag can't be moved to other code. Add "Restrict creations", with a bypass for the people who release, to limit who can release |
| **Workflow permissions: read** | Settings → Actions → General → Workflow permissions | The default token is read-only; `release.yml` asks for what the release needs |

**OpenSSF Scorecard** runs from the template's `.github/workflows/scorecard.yml`, as a report only. Its results go to the public Scorecard API, where the catalog shows them. They aren't uploaded to code scanning, and they don't decide listing.

**Limit who can write.** Anyone who can push a `v*` tag, or change the `gh-pages` branch, controls what the app does for every user who opens it. Limit write access and require review on the default branch.

## Releasing

Push a tag `v<major>.<minor>.<patch>`, such as `v1.4.0`, on a reviewed commit:

```bash
git tag v1.4.0
git push origin v1.4.0
```

The gallery opens the last release published as the latest. So a version must be above every version already published, and a prerelease, such as `v2.0.0-rc.1`, is refused.

The app's `release.yml` calls the App Kit's [`release-gallery-app.yml`](../.github/workflows/release-gallery-app.yml) at its pinned commit, which must be on the App Kit's `main` branch. The workflow runs three jobs:

1. **Build**, with a read-only token and no Actions cache, on a copy of the repository without `.git` or `.npmrc`, which is refused if it has a symbolic link or special file. The lockfile check (below) runs before anything is installed. Then `npm ci --ignore-scripts` from the public registry, so installing runs no package's code and reads no configuration from the repository. The installed packages are compared with the lockfile. Then the build command, which must be `npm run <script>` so that it is in the repository, runs in a Node 22 container with no network that gets the copy read-only, builds in a copy of its own, and hands back only the build folder, which is refused if it has a symbolic link or special file. The build is made only from the repository and the packages its lockfile names, which are what the publish job scans, and nothing else it writes reaches a later step. Then an early run of the `cirro-app.json` check. [`tools/scan.py`](../tools/scan.py) also runs on the repository and prints common mistakes to look at; it never stops a release.
2. **Publish**, which runs only App Kit code. It refuses to sign from an App Kit commit that isn't on `main`, and when any job of the run used a runner that isn't GitHub's. It downloads the build job's upload by its artifact id, not by name, and refuses it unless its files' digest (over their sorted paths and contents) is the one the build job computed, so another job of the calling workflow can't put a different build in its place. It then makes the checks that decide the release: [`tools/check_gallery_app.mjs`](../tools/check_gallery_app.mjs) on the build (stops on a `cirro-app.json` the gallery would refuse or the catalog couldn't list). It runs [the scans](#the-scans) with [`tools/scan_release.mjs`](../tools/scan_release.mjs) and writes the bill of materials; a failed scan stops the release before anything is signed. After refusing a `gh-pages` branch that holds a symbolic link, it adds the build to it as `releases/<tag>/` with [`tools/publish_release.mjs`](../tools/publish_release.mjs), with the scan results in its `cirro-app.json` and the bill of materials beside it, and commits it. It checks a fresh checkout of that commit against every release's file list, signs the release's `cirro-app.json` with [`actions/attest`](https://github.com/actions/attest) (SLSA build provenance, one subject), and pushes the branch. The repository's write token is used only to fetch and push `gh-pages`, never kept on disk. The release's fingerprint is in the run's summary.
3. **Deploy**: checks the whole `gh-pages` site (below), then deploys it to GitHub Pages.

A tag that is already published is refused, and the run fails. To change a release, push a new tag. Any other form of tag is refused before anything is built.

If the deploy job fails, the release is signed and kept but not yet on the site. Use **Re-run failed jobs**, not "Re-run all jobs", which would try to publish the same tag again and be refused.

If the push to `gh-pages` fails after the release was signed, the run fails and nothing is published. The signature stays: it names a `cirro-app.json` that was never served, so the catalog can't list it, but it can't be deleted either. Re-running the run builds and signs a second `cirro-app.json` for the same tag, and that one is published. Rather than re-running, you can push a new tag.

Releases publish one at a time. If a third tag is pushed while one release is publishing and another is waiting, GitHub cancels the waiting run; re-run it from the Actions tab.

### A release with a problem

- **It has a bug:** publish a fixed version. Pointers and the catalog move to it. Pointers pinned to the bad release have to be moved by hand; until the fix is out, a pointer can be pinned to the release before it.
- **It must stop being served** (it holds a secret, for example): replace the secret first, since anything published may have been copied. Then ask the catalog's maintainers to block the app. Unpublish the site (Settings → Pages → Unpublish site), and remove the release's folder and its entry in `versions.json` from `gh-pages`. The next release deploys what is left. The site must be unpublished first, because the deploy refuses to drop a release the live site still lists. The signature stays public, but names only hashes.

### Why the gh-pages branch and the Actions source both

A Pages deploy from GitHub Actions publishes exactly the files it is given, so each deploy has to carry every earlier release. Those releases need a home that doesn't expire: the `gh-pages` branch. The site isn't served from the branch directly, because commits pushed with the workflow's own token don't start a branch-source Pages build. Deploying from Actions also means the `github-pages` environment can be limited to `v*` tags.

Because every deploy republishes every release, the deploy job checks the site again before deploying it, and stops on any problem. Within the releases' folder (the site's root, or `gallery/`), it checks that:

- every listed release's files match its `cirro-app.json`, and its entry in `versions.json` (`published`, `commit`, `repository`) matches that `cirro-app.json`'s `release`;
- that `cirro-app.json` is signed by the release workflow for the release's tag, on a GitHub-hosted runner, at an App Kit commit on `main`;
- the folder holds only `.nojekyll`, `versions.json` and the listed releases under `releases/`, with no symbolic links and no names starting with `.git` (the checkout's own `.git` at the site's root aside);
- `versions.json` still lists every release the live site lists, in the same order, with only newer releases before them, and each with the same published time, commit and `cirro-app.json` as the live site serves.

Across the whole site, the deploy also refuses symbolic links: the Pages upload follows them. Apart from that, anything outside `gallery/`, for an app with its own site, isn't checked.

### An app with its own site on the same Pages

An app whose standalone site uses the same Pages publishes its gallery releases under `gallery/`: set `site-folder: gallery` in `release.yml`. That is the only other value `site-folder` takes. The catalog entry's `site` is then `https://<owner>.github.io/<repository>/gallery/`.

The `gh-pages` branch is then the whole site, and every workflow that changes it deploys all of it:

- The site's own workflow writes its build to `gh-pages`, replacing everything except `gallery/`, and pushes. It runs that job in the concurrency group `gh-pages-publish`, so it never races a release.
- Its deploy job checks out `gh-pages`, uploads it with `actions/upload-pages-artifact`, and deploys it, in the concurrency group `gh-pages-deploy`.

Otherwise the site's deploy would erase the gallery releases, or a release's deploy would erase the site.

### A site published before this workflow

Releases published another way, including with an earlier App Kit template that ran in the app's own workflow, aren't signed by the release workflow. The deploy job stops on them. Before the first release with this workflow, unpublish the site (Settings → Pages → Unpublish site), because the deploy refuses to drop a release the live site still lists. Then start a fresh `gh-pages` branch, holding only the app's own site if it has one, and release again under new tags. Pointers pinned to an old release stop working once it is gone, so update them to the new release.

## The scans

The publish job runs these before it signs, on the build and on the repository at the tag. Each tool runs in a container image pinned by digest (CodeQL from a bundle pinned by SHA-256), with the files mounted read-only and no network, apart from ClamAV's database update and OSV-Scanner's queries. None runs anything from the app's repository: no npm scripts, no build. The pins are at the top of [`tools/scan_release.mjs`](../tools/scan_release.mjs).

| Scan | Tool | On | Fails the release when |
| --- | --- | --- | --- |
| `malware` | ClamAV 1.5.5, its database updated just before | the build | anything is found, including an encrypted archive, a file wasn't scanned, or the database can't be updated |
| `dependencies` | the App Kit's lockfile check, then OSV-Scanner 2.8.0 | `package-lock.json` | a package is neither the registry's nor a folder of the repository (see [setting up](#setting-up-a-repository)), or any package, dev dependencies included, has a high or critical advisory (CVSS 7.0 or more, or rated high or critical by an advisory with no score) or is reported malicious |
| `secrets` | Gitleaks 8.30.1, its default rules | the repository and the build | anything is found |
| `code` | CodeQL 2.27.7, the `javascript-code-scanning` suite, no build | the repository | an alert has a security severity of 7.0 or more (high or critical), or a code file wasn't analysed |
| `license` | GitHub's own licence detection | the repository | GitHub finds no licence, or not one of the accepted ones |

- **Every package counts.** A bundler copies whatever the app imports into the build, whether `package.json` lists it under `dependencies` or `devDependencies`, so an advisory for a dev dependency fails the release too. The results count packages and advisories for production and dev dependencies separately; an advisory with no rating at all is counted as `unknown` and doesn't fail the release.
- **The lockfile check** ties the installed packages to the ones OSV-Scanner checks by name and version. Each package's `resolved` must be the registry's address for that name and version, and its `integrity` must be exactly the one hash the registry gives, looked up at release time: npm accepts a tarball that matches any of several hashes. A package bundled inside another (`inBundle`) must have no `resolved` or `integrity` of its own, and must sit inside a package from the registry whose manifest lists it in `bundleDependencies` (or inside such a bundled package), so it can only come out of that package's tarball. An entry marked `hasShrinkwrap`, or with a field npm doesn't write, is refused: npm could then install packages the lockfile doesn't list. Paths and names follow npm's rules, and aliases aren't accepted. OSV-Scanner and Syft read a copy of the lockfile rewritten from the accepted entries, and the scan fails unless OSV-Scanner checked exactly those packages.
- **The app's own settings for the tools are ignored**: `osv-scanner.toml`, `.gitleaks.toml`, `.gitleaksignore`, `gitleaks:allow` comments, CodeQL's suppression comments, and any CodeQL pack in the repository: the suite comes from the bundle only. If a finding is wrong, change the code so the tool no longer reports it, or [open an App Kit issue](https://github.com/CirroBio/Cirro-app-kit/issues): its maintainers can list a rule that doesn't stop a release. CodeQL's `js/resource-exhaustion` is on that list, because it is about servers and only an app's development server is one; such alerts are counted as `allowed`.
- **Every code file must be analysed.** Code is found by file extension, and only JavaScript and TypeScript are analysed: a file with an unknown or missing extension isn't, whatever it holds. Each `.js`, `.jsx`, `.mjs`, `.cjs`, `.es`, `.es6`, `.ts`, `.tsx`, `.mts`, `.cts`, `.vue`, `.html`, `.htm`, `.xhtml`, `.ejs`, `.hbs` and `.njk` file must be extracted by CodeQL without errors. A file with a syntax error fails the release, and so does a file CodeQL skips, such as a minified file (`*.min.js`) or a `.js` file beside a `.ts` file of the same name: install third-party code from npm instead of committing it. Code CodeQL can't read at all fails the release as an unsupported code file: `.svelte`, `.astro`, `.coffee`, `.litcoffee`, `.handlebars`, `.pug`, `.jade`, `.mdx`, `.marko`, `.erb`, `.liquid`, `.jsm`, `.elm` and `.wasm` (a WebAssembly module belongs in an npm package, not the repository). So does a symbolic link or special file, which CodeQL doesn't follow, and a `node_modules` folder anywhere but the top of the repository, or a `bower_components` folder anywhere, since CodeQL skips them.
- **The licence** is the one GitHub shows on the repository's page, read at the tag. It must be 0BSD, AGPL-3.0, Apache-2.0, BSD-2-Clause, BSD-3-Clause, BSL-1.0, EPL-2.0, GPL-2.0, GPL-3.0, ISC, LGPL-2.1, LGPL-3.0, MIT, MPL-2.0, Unlicense or Zlib, with the copyright line filled in. GitHub compares the licence file with the known texts and accepts small differences, so this says which licence the author means. It doesn't look for extra terms in other files.
- **The bill of materials** is written by Syft 1.58.0 from `package-lock.json`, as SPDX 2.3 JSON listing every package from the registry, dev dependencies included, and published in the release as `sbom.spdx.json`. Its SHA-256 is in `files`, so the signature covers it. The catalog checks it against OSV again at every build, since new advisories appear every day.

**What "passed" covers.** Dependencies are checked only against known advisories (OSV-Scanner) and malware signatures (ClamAV); CodeQL looks only at the app's own source, not at its packages' code. A package the contributor publishes to npm themselves, with no advisory against it, passes every scan, whatever it does. Code hidden in files that aren't code by extension (such as a `.txt` or `.json` file the app reads and runs), code the app builds at run time, and secrets inside archives in the build aren't analysed.

The results go in the release's `cirro-app.json` as `release.scans`, which the signature covers. Each scan says what it ran on in `on`: `build`, `source` (the repository at the tag) or `lockfile`. A failed scan stops the release, so a published release's scans have all passed. For example:

```json
"release": {
  "tag": "v1.4.0", "published": "2026-12-20T09:00:00.000Z", "commit": "<sha>", "repository": "<owner>/<repository>",
  "scans": {
    "malware": { "tool": "ClamAV", "version": "1.5.5", "image": "docker.io/clamav/clamav@sha256:…", "database": 28217, "on": ["build"], "passed": true, "files": 12, "found": 0 },
    "dependencies": { "tool": "OSV-Scanner", "version": "2.8.0", "image": "ghcr.io/google/osv-scanner@sha256:…", "on": ["lockfile"], "passed": true,
      "lockfile": "package-lock.json", "registry": "https://registry.npmjs.org/", "folders": ["vendor/gallery-client"],
      "packages": { "production": 46, "dev": 68 },
      "advisories": { "production": { "critical": 0, "high": 0, "lower": 0, "unknown": 0 }, "dev": { "critical": 0, "high": 0, "lower": 2, "unknown": 0 } } },
    "secrets": { "tool": "Gitleaks", "version": "8.30.1", "image": "ghcr.io/gitleaks/gitleaks@sha256:…", "on": ["source", "build"], "passed": true, "found": { "source": 0, "build": 0 } },
    "code": { "tool": "CodeQL", "version": "2.27.7", "bundle": "https://github.com/github/codeql-action/releases/download/…", "sha256": "…", "suite": "javascript-code-scanning",
      "on": ["source"], "passed": true, "files": { "code": 8, "extracted": 8 }, "alerts": { "critical": 0, "high": 0, "lower": 1 }, "allowed": 1, "other": 0 },
    "license": { "tool": "GitHub license detection", "on": ["source"], "passed": true, "license": "MIT", "file": "LICENSE" }
  },
  "sbom": "sbom.spdx.json"
}
```

To run the scans before tagging, from a checkout of the App Kit, with Docker: point `--source` at a clean clone of the app's repository, without `node_modules` or the build, and `--build` at the build. The first command reads the licence of the default branch on GitHub, so push it first.

```bash
gh api repos/<owner>/<repository>/license > license.json || echo null > license.json
node tools/scan_release.mjs --source ../my-app --build ../my-app-build --out scan-results \
  --name <owner>/<repository> --version v1.4.0 --license license.json
```

## The listing rule

The public app catalog lists a release only when all of these hold:

1. The repository is public on GitHub.
2. The release's `cirro-app.json` on the site has a valid attestation: from the app's own repository, signed by `CirroBio/Cirro-app-kit/.github/workflows/release-gallery-app.yml` at a commit on the App Kit's `main` branch, with source ref `refs/tags/v<x.y.z>`, built on a GitHub-hosted runner. When a fault in the scans is fixed, the catalog can stop accepting App Kit commits from before the fix; apps then move their pin and release again.
3. Every file that `cirro-app.json` lists is served with its SHA-256.
4. Its `release.scans` shows that every scan above ran and passed.
5. Its bill of materials has no high or critical advisory in OSV, checked again at each catalog build.
6. `cirro-app.json` has `name`, `description` and `icon`.
7. The catalog hasn't blocked the app.

The catalog lists the newest release that passes, and pins it by tag and fingerprint: the gallery opens exactly that release. Nothing is listed with a warning.
- Items 2, 3, 4 and 6 belong to one release. If a newer release fails them, the one before it stays listed, and the app's page says why.
- Items 1, 5 and 7 can change after listing. If any fails, the app comes off the list until a release passes. So does a listed release whose served files no longer match.

OpenSSF Scorecard is shown on the app's page and doesn't decide listing.

**What the scans can't do.** They find known malware, known vulnerable dependencies, committed secrets and some unsafe code patterns. They check the source and the packages; the build is checked only for malware and secrets, and is trusted to be made from them because it is built with no network. An app written to misuse the data it is given looks like ordinary code and passes them. The signature proves where a release came from and that it hasn't changed, not that it is harmless. A repository's owner controls its tags and its site: by erasing both they could publish and sign the same tag a second time. A pointer or catalog entry pinned to a fingerprint isn't affected by that; one that follows `latest` is. What protects users is the gallery: an app reaches only the data and network hosts the user approved, and every new release asks again.

## Verifying a release

Anyone can check a release the way the catalog does. Download its `cirro-app.json` (for an app with `site-folder: gallery`, the path starts `gallery/releases/`), verify the signature, and read the App Kit commit that signed it:

```bash
curl -sO https://<owner>.github.io/<repository>/releases/v1.4.0/cirro-app.json
gh attestation verify cirro-app.json --repo <owner>/<repository> \
  --signer-workflow CirroBio/Cirro-app-kit/.github/workflows/release-gallery-app.yml \
  --source-ref refs/tags/v1.4.0 \
  --deny-self-hosted-runners \
  --format json --jq '.[].verificationResult.signature.certificate.buildSignerDigest'
```

`--signer-workflow` matches the workflow's path at any commit, including a branch or a fork with the checks removed. So check that the commit printed is on the App Kit's `main`: this prints `ahead` or `identical` for a commit on `main`, and `behind` or `diverged` for any other.

```bash
gh api repos/CirroBio/Cirro-app-kit/compare/<commit>...main --jq .status
```

Then check each file it lists: its `files` maps each path in the release to its SHA-256. `node tools/publish_release.mjs verify --site <folder>` does this for a copy of the whole site. Its `release.scans` holds the scan results, and `release.sbom` names the bill of materials, which OSV-Scanner can check for advisories published since:

```bash
curl -sO https://<owner>.github.io/<repository>/releases/v1.4.0/sbom.spdx.json
osv-scanner scan source --lockfile sbom.spdx.json
```

## Adding the app to a gallery

Apps listed in the catalog are added from the gallery's "Add from catalog". Any published app, listed or not, can also be added to one Cirro project by a pointer.

Upload a folder holding a single `cirro-app.json` as a dataset in the Cirro project, so that `cirro-app.json` is at the top of the dataset. Give it:

- the tag `cirro-app`;
- a folder tag such as `folder://Apps/Viewers` if you like;
- the app's name as the dataset name.

```json
{ "source": { "url": "https://owner.github.io/my-app/", "release": "latest" } }
```

| Field | Meaning |
| --- | --- |
| `url` | The published site: `https`, or `http://localhost` while developing |
| `release` | `latest` (the default), or a tag such as `v1.4.0` |
| `sha256` | Optional. The release's fingerprint, from the workflow summary. The gallery refuses to open the release if its files no longer match it |

**Follow `latest`, or pin?**
- **`latest`:** every new release reaches users as soon as it is published. Each one shows the confirmation card again.
- **Pinned** to a tag and fingerprint: users get exactly the release that was reviewed, and the gallery says when a newer one is published. To move to it, save a new version of the pointer.

Pin anything that reads sensitive data.

## What the gallery shows

The confirmation card names the site, the release, the repository and commit, and the start of the fingerprint. It also says when a newer release than the one named is published, and the top bar shows the release while the app runs. Everything else is as for an app uploaded to Cirro: the same sandbox, the same prompts, the same outside-address rules from the release's `cirro-app.json`. Data comes from Cirro through the gallery, never from the site.

## The site's layout

Format 1, written by `tools/publish_release.mjs` and read by the gallery and the catalog. With `site-folder: gallery`, it sits under `gallery/`.

| Path | Contents |
| --- | --- |
| `.nojekyll` | Tells GitHub Pages to serve every file as it is |
| `versions.json` | `{ "format": 1, "releases": [ { "tag", "path", "published", "commit", "repository" } ] }`, newest first |
| `releases/<tag>/cirro-app.json` | The build's own `cirro-app.json`, plus `files` (path → SHA-256 of every other file) and `release` (`tag`, `published`, `commit`, `repository`, `scans`, `sbom`) |
| `releases/<tag>/sbom.spdx.json` | The release's bill of materials, listed in `files`. A build can't have a file of this name |
| `releases/<tag>/…` | The build, unchanged |

Another static host works too, as long as it serves this layout over `https` and sends `Access-Control-Allow-Origin: *`, as GitHub Pages does. Releases there aren't signed by the release workflow, so the catalog doesn't list them.
