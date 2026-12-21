# Publishing gallery apps

A Cirro gallery app can be kept in its own public GitHub repository and released to that repository's GitHub Pages site by pushing a tag. Each release is built, checked and signed by the App Kit's release workflow, and never changes once published. The public app catalog lists apps whose releases pass its listing rule, and the Cirro App Gallery opens a release through the catalog or through a **pointer**: a small app dataset in a Cirro project that names the published site.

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

## Setting up a repository

1. **Start from the template.** Copy the contents of [`templates/gallery-app/repository/`](../templates/gallery-app/README.md) into the app's repository. It holds the release workflow's caller, an MIT `LICENSE`, a README in the sections the catalog expects, a `CLAUDE.md`, a `reviews/` folder, Dependabot settings and a Scorecard workflow. Fill in the year and owner in `LICENSE` and set `package.json`'s `license` to `MIT`, or keep the repository's own open-source licence in its place. Either way a release needs a licence file at the top of the repository, holding that licence's text and nothing else, and `package.json`'s `license` naming it (see [the scans](#the-scans)).
2. **Commit a `package-lock.json` resolved from the public npm registry.** Every package in it must come from `https://registry.npmjs.org/`, with exactly the registry's integrity (one hash): no git, `file:`, workspace or other registry sources, and no `npm-shrinkwrap.json`, `yarn.lock`, `pnpm-lock.yaml` or `bun.lock`. The repository's `.npmrc` isn't used by the release, and every package must be at a `node_modules/<name>` path in the lockfile, with a name by npm's rules (no `%`) and no `name` of its own other than that one, so aliases (`"foo": "npm:bar@1"`) can't be used. The repository may not hold symbolic links, FIFOs or other special files: npm follows links when it installs. A lockfile written through a mirror or proxy names the mirror; write it again with `npm install --registry=https://registry.npmjs.org/` after deleting it and `node_modules`. The release installs with `npm ci --ignore-scripts` and builds with no network from a read-only copy of the repository (see [releasing](#releasing)), so the build can't download anything, and a package that needs its install script to work can't be used. A build that writes outside its build folder works, since it builds in a copy, but only the build folder is kept.
3. **Build with relative paths.** The gallery serves the app from a folder of its own, so links between the build's files must be relative. In Vite, set `base: "./"`. The build goes to `dist/` unless `release.yml` says otherwise. It can't contain symbolic links, or any file or folder whose name starts with `.git` (such as `.gitignore` or `.github/`): git would act on those on the `gh-pages` branch, and Pages leaves `.git` and `.github` folders out.
4. **Write `cirro-app.json`** in the build's root (in Vite, `public/cirro-app.json`). Besides what the gallery reads (`entry`, `protocol`, `network`, `cirroApi`), a release needs:

   | Key | Rule |
   | --- | --- |
   | `name` | Required. At most 40 characters. The title of the app's card |
   | `description` | Required. One or two sentences, at most 200 characters, plain text |
   | `icon` | Required. An SVG, PNG or WebP file in the build, at most 100 kB |
   | `keywords` | Optional. At most 8, each lowercase and at most 30 characters |
   | `scope` | Optional. `"project"` (the default), or `"source"` for an app that works on a whole data source, so the gallery doesn't ask for a project |

   `entry` and `icon` are plain relative paths, such as `index.html`, with no leading `/` or `./`. The release workflow writes `files` and `release`; the app's own manifest never has them. To check a build before tagging: `node tools/check_gallery_app.mjs dist`, from a checkout of the App Kit.
5. **Turn on the settings** in the next section.

The repository can be any public GitHub repository. It must be public: signing is free only for public repositories, and the gallery runs in the browser, with no way to hold a GitHub token.

## Settings to turn on

A repository owner turns these on once; the release workflow can't. The listing rule doesn't read the repository's own alerts: the release's scans decide it. CodeQL, secret scanning and Dependabot find problems between releases, before the next release's scans would stop it.

| Setting | Where | Why |
| --- | --- | --- |
| **Pages source: GitHub Actions** | Settings → Pages → Build and deployment → Source | The release workflow deploys the site itself |
| **`github-pages` environment: deploy from tags `v*` only** | Settings → Environments → `github-pages` → Deployment branches and tags → Selected, add the tag rule `v*` | Only a release can change the site. An app whose own site deploys from `main` adds a rule for `main` as well |
| **CodeQL default setup** | Settings → Advanced Security (Code security on some accounts) → Code scanning → CodeQL analysis → Set up → Default | Recommended. Alerts on the default branch between releases |
| **Secret scanning, with push protection** | Settings → Advanced Security → Secret Protection | Recommended. Push protection stops most secrets before they are committed |
| **Dependabot alerts and security updates** | Settings → Advanced Security → Dependabot | Recommended. Pull requests for vulnerable dependencies, which would otherwise fail the next release's dependency scan. Version updates come from the template's `.github/dependabot.yml` |
| **Ruleset for `gh-pages`: restrict deletions, block force pushes** | Settings → Rules → Rulesets → New branch ruleset, target `gh-pages` | Published releases can't be erased by rewriting the branch. Ordinary pushes, which the release workflow makes, still work |
| **Ruleset for tags `v*`: restrict updates and deletions** | Settings → Rules → Rulesets → New tag ruleset, target `v*` | A released tag can't be moved to other code. Add "Restrict creations", with a bypass for the people who release, to limit who can release |
| **Workflow permissions: read** | Settings → Actions → General → Workflow permissions | The default token is read-only; `release.yml` asks for what the release needs |

**OpenSSF Scorecard** runs from the template's `.github/workflows/scorecard.yml`, as a report only. Its results go to the public Scorecard API, where the catalog shows them. They aren't uploaded to code scanning, and they don't decide listing.

**Limit who can write.** Anyone who can push a `v*` tag, or change the `gh-pages` branch, controls what the app does for every user who opens it. Limit write access and require review on the default branch.

## Releasing

Push a tag `v<semver>`, such as `v1.4.0`, on a reviewed commit:

```bash
git tag v1.4.0
git push origin v1.4.0
```

The app's `release.yml` calls the App Kit's [`release-gallery-app.yml`](../.github/workflows/release-gallery-app.yml) at its pinned commit, which must be on the App Kit's `main` branch. The workflow runs three jobs:

1. **Build**, with a read-only token and no Actions cache, on a copy of the repository without `.git` or `.npmrc`, which is refused if it has a symbolic link or special file. The lockfile check (below) runs before anything is installed. Then `npm ci --ignore-scripts` from the public registry, so installing runs no package's code and reads no configuration from the repository. Then the build command, in a Node 22 container with no network that gets the copy read-only, builds in a copy of its own, and hands back only the build folder, which is refused if it has a symbolic link or special file. The build is made only from the repository and the packages its lockfile names, which are what the publish job scans, and nothing else it writes reaches a later step. Then early runs of the checks below, so a failing release stops quickly. These early checks are advisory: the app's own code runs in this job and could change them.
2. **Publish**, which runs only App Kit code. It refuses to sign from an App Kit commit that isn't on `main`. It downloads the build job's upload by its artifact id, not by name, and refuses it unless its files' digest (over their sorted paths and contents) is the one the build job computed, so another job of the calling workflow can't put a different build in its place. It then makes the checks that decide the release: [`tools/scan.py`](../tools/scan.py) on the repository and on the build (stops on any HIGH finding), and [`tools/check_gallery_app.mjs`](../tools/check_gallery_app.mjs) on the build (stops on a `cirro-app.json` the gallery would refuse or the catalog couldn't list). It runs [the scans](#the-scans) with [`tools/scan_release.mjs`](../tools/scan_release.mjs) and writes the bill of materials; a failed scan stops the release before anything is signed. After refusing a `gh-pages` branch that holds a symbolic link, it adds the build to it as `releases/<tag>/` with [`tools/publish_release.mjs`](../tools/publish_release.mjs), with the scan results in its `cirro-app.json` and the bill of materials beside it, and commits it. It checks a fresh checkout of that commit against every release's file list, signs the release's `cirro-app.json` with [`actions/attest`](https://github.com/actions/attest) (SLSA build provenance, one subject), and pushes the branch. The repository's write token is used only to fetch and push `gh-pages`, never kept on disk. The release's fingerprint is in the run's summary.
3. **Deploy**: checks the whole `gh-pages` site (below), then deploys it to GitHub Pages.

A tag that is already published is refused, and the run fails. To change a release, push a new tag. A tag that isn't `v<semver>` is refused before anything is built.

If the push to `gh-pages` fails after the release was signed, the run fails and nothing is published. The signature stays: it names a `cirro-app.json` that was never served, so the catalog can't list it, but it can't be deleted either. Re-running the run builds and signs a second `cirro-app.json` for the same tag, and that one is published. Rather than re-running, you can push a new tag.

Releases publish one at a time. If a third tag is pushed while one release is publishing and another is waiting, GitHub cancels the waiting run; re-run it from the Actions tab.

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

Releases published another way, including with an earlier App Kit template that ran in the app's own workflow, aren't signed by the release workflow. The deploy job stops on them. Before the first release with this workflow, start a fresh `gh-pages` branch, holding only the app's own site if it has one, and release again under new tags. Pointers pinned to an old release stop working once it is gone, so update them to the new release.

## The scans

The publish job runs these before it signs, on the build and on the repository at the tag. Each tool runs in a container image pinned by digest (CodeQL from a bundle pinned by SHA-256), with the files mounted read-only and no network, apart from ClamAV's database update and OSV-Scanner's queries. None runs anything from the app's repository: no npm scripts, no build. The pins are at the top of [`tools/scan_release.mjs`](../tools/scan_release.mjs).

| Scan | Tool | On | Fails the release when |
| --- | --- | --- | --- |
| `malware` | ClamAV 1.5.5, its database updated just before | the build | anything is found, including an encrypted archive, or the database can't be updated |
| `dependencies` | the App Kit's lockfile check, then OSV-Scanner 2.8.0 | `package-lock.json` | a package isn't the registry's (see [setting up](#setting-up-a-repository)), or any package, dev dependencies included, has a high or critical advisory (CVSS 7.0 or more, or rated high or critical by an advisory with no score) or is reported malicious |
| `secrets` | Gitleaks 8.30.1, its default rules | the repository and the build | anything is found |
| `code` | CodeQL 2.27.7, the `javascript-code-scanning` suite, no build | the repository | an alert has a security severity of 7.0 or more (high or critical), or a code file wasn't analysed |
| `license` | the App Kit's licence check | the repository's top folder | a licence file isn't an open-source licence's text, or there is none |

- **Every package counts.** A bundler copies whatever the app imports into the build, whether `package.json` lists it under `dependencies` or `devDependencies`, so an advisory for a dev dependency fails the release too. The results count packages and advisories for production and dev dependencies separately; an advisory with no rating at all is counted as `unknown` and doesn't fail the release.
- **The lockfile check** ties the installed packages to the ones OSV-Scanner checks by name and version. Each package's `resolved` must be the registry's address for that name and version, and its `integrity` must be exactly the one hash the registry gives, looked up at release time: npm accepts a tarball that matches any of several hashes. A package bundled inside another (`inBundle`) must have no `resolved` or `integrity` of its own, and must sit inside a package from the registry whose manifest lists it in `bundleDependencies` (or inside such a bundled package), so it can only come out of that package's tarball.
- **The app's own settings for the tools are ignored**: `osv-scanner.toml`, `.gitleaks.toml`, `.gitleaksignore`, `gitleaks:allow` comments, CodeQL's suppression comments, and any CodeQL pack in the repository: the suite comes from the bundle only. A false positive has to be changed in the code.
- **Every code file must be analysed.** Code is found by file extension, and only JavaScript and TypeScript are analysed: a file with an unknown or missing extension isn't, whatever it holds. Each `.js`, `.jsx`, `.mjs`, `.cjs`, `.es`, `.es6`, `.ts`, `.tsx`, `.mts`, `.cts`, `.vue`, `.html`, `.htm`, `.xhtml`, `.ejs`, `.hbs` and `.njk` file must be extracted by CodeQL without errors. A file with a syntax error fails the release, and so does a file CodeQL skips, such as a minified file (`*.min.js`) or a `.js` file beside a `.ts` file of the same name: install third-party code from npm instead of committing it. Code CodeQL can't read at all fails the release as an unsupported code file: `.svelte`, `.astro`, `.coffee`, `.litcoffee`, `.handlebars`, `.pug`, `.jade`, `.mdx`, `.marko`, `.erb`, `.liquid`, `.jsm`, `.elm` and `.wasm` (a WebAssembly module belongs in an npm package, not the repository). So does a symbolic link or special file, which CodeQL doesn't follow, and a `node_modules` folder anywhere but the top of the repository, or a `bower_components` folder anywhere, since CodeQL skips them.
- **Licence files.** Every file at the top of the repository whose name contains `licen`, `copying`, `copyright`, `legal`, `notice`, `patent`, `eula` or `terms`, such as `LICENSE`, `LICENSE-MIT`, `COPYING.txt`, `LICENSING.md`, `LEGAL.md`, `PATENTS` or `TERMS`, must be a regular file holding one of these licences: 0BSD, AGPL-3.0, Apache-2.0, BSD-2-Clause, BSD-3-Clause, BSL-1.0, EPL-2.0, GPL-2.0, GPL-3.0, ISC, LGPL-2.1, LGPL-3.0, MIT, MPL-2.0, Unlicense or Zlib. The one exception is a NOTICE file (any name containing `notice`) beside an Apache-2.0 licence: it may hold attribution lines, without words such as "not", "only", "may" or "requires". A COPYRIGHT file (any name containing `copyright`) may instead hold copyright notices only, one to a line.
  - The check compares the file word for word with the licence's SPDX template: case, punctuation and layout don't count. A template's variable parts, such as the holder named in a disclaimer, take a few words that add no condition.
  - A line is skipped only when it is a copyright notice and nothing else: `Copyright`, `(c)` or `©`, years, a holder, and an optional `All rights reserved`. The holder is a name of at most 12 words, then optionally a comma and `Inc.`, `LLC`, `Ltd.`, `Corp.`, `GmbH` or `S.A.`, or `and contributors`, `and others` or `and affiliates`, then optionally an `<email or web address>`. Any other line, including a copyright line with more in it, is compared, so it fails.
  - A licence file may not have letters outside ASCII, apart from in copyright notices: look-alike letters, such as small capitals, would be invisible to the comparison.
  - Anything else added, such as a "Commons Clause", a sentence restricting sale, or a preface before the licence, fails the check; so does a file holding several licences, such as notices for bundled code.
  - `package.json`'s `license` must name the licence found, as its SPDX id (such as `"MIT"` or `"GPL-3.0-only"`), or `"(A OR B)"` for a repository with two licence files.
  - What a README says about the licence isn't checked. The templates are in [`tools/licences/`](../tools/licences/README.md).
- **The bill of materials** is written by Syft 1.58.0 from `package-lock.json`, as SPDX 2.3 JSON listing every package, dev dependencies included, and published in the release as `sbom.spdx.json`. Its SHA-256 is in `files`, so the signature covers it. The catalog checks it against OSV again at every build, since new advisories appear every day.

**What "passed" covers.** Dependencies are checked only against known advisories (OSV-Scanner) and malware signatures (ClamAV); CodeQL looks only at the app's own source, not at its packages' code. A package the contributor publishes to npm themselves, with no advisory against it, passes every scan, whatever it does. Code hidden in files that aren't code by extension (such as a `.txt` or `.json` file the app reads and runs), code the app builds at run time, and secrets inside archives in the build aren't analysed.

The results go in the release's `cirro-app.json` as `release.scans`, which the signature covers. Each scan says what it ran on in `on`: `build`, `source` (the repository at the tag) or `lockfile`. A failed scan stops the release, so a published release's scans have all passed. For example:

```json
"release": {
  "tag": "v1.4.0", "published": "2026-12-20T09:00:00.000Z", "commit": "<sha>", "repository": "<owner>/<repository>",
  "scans": {
    "malware": { "tool": "ClamAV", "version": "1.5.5", "image": "docker.io/clamav/clamav@sha256:…", "database": 28217, "on": ["build"], "passed": true, "files": 12, "found": 0 },
    "dependencies": { "tool": "OSV-Scanner", "version": "2.8.0", "image": "ghcr.io/google/osv-scanner@sha256:…", "on": ["lockfile"], "passed": true,
      "lockfile": "package-lock.json", "registry": "https://registry.npmjs.org/",
      "packages": { "production": 46, "dev": 68 },
      "advisories": { "production": { "critical": 0, "high": 0, "lower": 0, "unknown": 0 }, "dev": { "critical": 0, "high": 0, "lower": 2, "unknown": 0 } } },
    "secrets": { "tool": "Gitleaks", "version": "8.30.1", "image": "ghcr.io/gitleaks/gitleaks@sha256:…", "on": ["source", "build"], "passed": true, "found": { "source": 0, "build": 0 } },
    "code": { "tool": "CodeQL", "version": "2.27.7", "bundle": "https://github.com/github/codeql-action/releases/download/…", "sha256": "…", "suite": "javascript-code-scanning",
      "on": ["source"], "passed": true, "files": { "code": 8, "extracted": 8 }, "alerts": { "critical": 0, "high": 0, "lower": 1 }, "other": 0 },
    "license": { "tool": "App Kit license check", "version": "<App Kit commit>", "on": ["source"], "passed": true, "files": { "LICENSE": "MIT" } }
  },
  "sbom": "sbom.spdx.json"
}
```

To run the scans before tagging, from a checkout of the App Kit, with Docker: point `--source` at a clean clone of the app's repository, without `node_modules` or the build, and `--build` at the build.

```bash
node tools/scan_release.mjs --source ../my-app --build ../my-app-build --out scan-results \
  --name <owner>/<repository> --version v1.4.0 --kit-commit local
```

## The listing rule

The public app catalog lists a release only when all of these hold:

1. The repository is public on GitHub.
2. The release's `cirro-app.json` on the site has a valid attestation: from the app's own repository, signed by `CirroBio/Cirro-app-kit/.github/workflows/release-gallery-app.yml` at a commit on the App Kit's `main` branch, with source ref `refs/tags/v<x.y.z>`, built on a GitHub-hosted runner.
3. Every file that `cirro-app.json` lists is served with its SHA-256.
4. Its `release.scans` shows that every scan above ran and passed.
5. Its bill of materials has no high or critical advisory in OSV, checked again at each catalog build.
6. `cirro-app.json` has `name`, `description` and `icon`.
7. The catalog hasn't blocked the app.

The catalog lists the newest release that passes, and pins it by tag and fingerprint: the gallery opens exactly that release. Nothing is listed with a warning.
- Items 2, 3, 4 and 6 belong to one release. If a newer release fails them, the one before it stays listed, and the app's page says why.
- Items 1, 5 and 7 can change after listing. If any fails, the app comes off the list until a release passes. So does a listed release whose served files no longer match.

OpenSSF Scorecard is shown on the app's page and doesn't decide listing.

**What the scans can't do.** They find known malware, known vulnerable dependencies, committed secrets and some unsafe code patterns. They check the source and the packages; the build is checked only for malware and secrets, and is trusted to be made from them because it is built with no network. An app written to misuse the data it is given looks like ordinary code and passes them. The signature proves where a release came from and that it hasn't changed, not that it is harmless. What protects users is the gallery: an app reaches only the data and network hosts the user approved, and every new release asks again.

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
