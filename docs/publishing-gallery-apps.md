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

1. **Start from the template.** Copy the contents of [`templates/gallery-app/repository/`](../templates/gallery-app/README.md) into the app's repository. It holds the release workflow's caller, a README in the sections the catalog expects, a `CLAUDE.md`, a `reviews/` folder, Dependabot settings and a Scorecard workflow. Keep the repository's own licence.
2. **Build with relative paths.** The gallery serves the app from a folder of its own, so links between the build's files must be relative. In Vite, set `base: "./"`. The build goes to `dist/` unless `release.yml` says otherwise. It can't contain symbolic links, or any file or folder whose name starts with `.git` (such as `.gitignore` or `.github/`): git would act on those on the `gh-pages` branch, and Pages leaves `.git` and `.github` folders out.
3. **Write `cirro-app.json`** in the build's root (in Vite, `public/cirro-app.json`). Besides what the gallery reads (`entry`, `protocol`, `network`, `cirroApi`), a release needs:

   | Key | Rule |
   | --- | --- |
   | `name` | Required. At most 40 characters. The title of the app's card |
   | `description` | Required. One or two sentences, at most 200 characters, plain text |
   | `icon` | Required. An SVG, PNG or WebP file in the build, at most 100 kB |
   | `keywords` | Optional. At most 8, each lowercase and at most 30 characters |
   | `scope` | Optional. `"project"` (the default), or `"source"` for an app that works on a whole data source, so the gallery doesn't ask for a project |

   `entry` and `icon` are plain relative paths, such as `index.html`, with no leading `/` or `./`. The release workflow writes `files` and `release`; the app's own manifest never has them. To check a build before tagging: `node tools/check_gallery_app.mjs dist`, from a checkout of the App Kit.
4. **Turn on the settings** in the next section.

The repository must be public. Signing and code scanning are free only for public repositories, and the gallery runs in the browser, with no way to hold a GitHub token.

## Settings to turn on

A repository owner turns these on once. The release workflow can't, and the listing rule checks several of them.

| Setting | Where | Why |
| --- | --- | --- |
| **Pages source: GitHub Actions** | Settings → Pages → Build and deployment → Source | The release workflow deploys the site itself |
| **`github-pages` environment: deploy from tags `v*` only** | Settings → Environments → `github-pages` → Deployment branches and tags → Selected, add the tag rule `v*` | Only a release can change the site. An app whose own site deploys from `main` adds a rule for `main` as well |
| **CodeQL default setup** | Settings → Advanced Security (Code security on some accounts) → Code scanning → CodeQL analysis → Set up → Default | Listing rule. Use the default setup, not a workflow of your own: the catalog checks for it |
| **Secret scanning, with push protection** | Settings → Advanced Security → Secret Protection | Listing rule |
| **Dependabot alerts and security updates** | Settings → Advanced Security → Dependabot | Shown on the catalog's app page. Version updates come from the template's `.github/dependabot.yml` |
| **Ruleset for `gh-pages`: restrict deletions, block force pushes** | Settings → Rules → Rulesets → New branch ruleset, target `gh-pages` | Published releases can't be erased by rewriting the branch. Ordinary pushes, which the release workflow makes, still work |
| **Ruleset for tags `v*`: restrict updates and deletions** | Settings → Rules → Rulesets → New tag ruleset, target `v*` | A released tag can't be moved to other code. Add "Restrict creations", with a bypass for the people who release, to limit who can release |
| **Workflow permissions: read** | Settings → Actions → General → Workflow permissions | The default token is read-only; `release.yml` asks for what the release needs |

**OpenSSF Scorecard** runs from the template's `.github/workflows/scorecard.yml`, as a report only. Its results go to the public Scorecard API, where the catalog shows them. They aren't uploaded to code scanning, so they never open code-scanning alerts, which decide listing.

**Limit who can write.** Anyone who can push a `v*` tag, or change the `gh-pages` branch, controls what the app does for every user who opens it. Limit write access and require review on the default branch.

## Releasing

Push a tag `v<semver>`, such as `v1.4.0`, on a reviewed commit:

```bash
git tag v1.4.0
git push origin v1.4.0
```

The app's `release.yml` calls the App Kit's [`release-gallery-app.yml`](../.github/workflows/release-gallery-app.yml) at its pinned commit, which must be on the App Kit's `main` branch. The workflow runs three jobs:

1. **Build**, with a read-only token: `npm ci` and the build command, then early runs of the checks below, so a failing release stops quickly. These early checks are advisory: the app's own code runs in this job and could change them.
2. **Publish**, which runs only App Kit code. It refuses to sign from an App Kit commit that isn't on `main`. It then makes the checks that decide the release: [`tools/scan.py`](../tools/scan.py) on the repository and on the build (stops on any HIGH finding), and [`tools/check_gallery_app.mjs`](../tools/check_gallery_app.mjs) on the build (stops on a `cirro-app.json` the gallery would refuse or the catalog couldn't list). It adds the build to the `gh-pages` branch as `releases/<tag>/` with [`tools/publish_release.mjs`](../tools/publish_release.mjs) and commits it. It checks a fresh checkout of that commit against every release's file list, signs the release's `cirro-app.json` with [`actions/attest`](https://github.com/actions/attest) (SLSA build provenance, one subject), and pushes the branch. The repository's write token is used only to fetch and push `gh-pages`, never kept on disk. The release's fingerprint is in the run's summary.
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

## The listing rule

The public app catalog lists a release only when all of these hold:

1. The repository is public in the CirroBio organization.
2. The release's `cirro-app.json` on the site has a valid attestation: from the app's own repository, signed by `CirroBio/Cirro-app-kit/.github/workflows/release-gallery-app.yml` at a commit on the App Kit's `main` branch, with source ref `refs/tags/v<x.y.z>`, built on a GitHub-hosted runner.
3. Every file that `cirro-app.json` lists is served with its SHA-256.
4. CodeQL default setup is on, and its last analysis of the default branch is under 30 days old. Scheduled scans stop after six months without activity, so a quiet repository needs a push now and then.
5. There are no open code-scanning alerts of high or critical security severity.
6. Secret scanning is on, with no open alerts.
7. `cirro-app.json` has `name`, `description` and `icon`.

The catalog lists the newest release that passes, and pins it by tag and fingerprint: the gallery opens exactly that release.
- Items 2, 3 and 7 belong to one release. If a newer release fails them, the one before it stays listed, and the app's page says why.
- Items 1, 4, 5 and 6 belong to the repository as it is now. If any fails, the app comes off the list until it passes again. So does a listed release whose served files no longer match.

 OpenSSF Scorecard and Dependabot results are shown on the app's page and don't decide listing.

## Verifying a release

Anyone can check a release the way the catalog does. Download its `cirro-app.json` (for an app with `site-folder: gallery`, the path starts `gallery/releases/`), verify the signature, and read the App Kit commit that signed it:

```bash
curl -sO https://cirrobio.github.io/<repository>/releases/v1.4.0/cirro-app.json
gh attestation verify cirro-app.json --repo CirroBio/<repository> \
  --signer-workflow CirroBio/Cirro-app-kit/.github/workflows/release-gallery-app.yml \
  --source-ref refs/tags/v1.4.0 \
  --deny-self-hosted-runners \
  --format json --jq '.[].verificationResult.signature.certificate.buildSignerDigest'
```

`--signer-workflow` matches the workflow's path at any commit, including a branch or a fork with the checks removed. So check that the commit printed is on the App Kit's `main`: this prints `ahead` or `identical` for a commit on `main`, and `behind` or `diverged` for any other.

```bash
gh api repos/CirroBio/Cirro-app-kit/compare/<commit>...main --jq .status
```

Then check each file it lists: its `files` maps each path in the release to its SHA-256. `node tools/publish_release.mjs verify --site <folder>` does this for a copy of the whole site.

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
| `releases/<tag>/cirro-app.json` | The build's own `cirro-app.json`, plus `files` (path → SHA-256 of every other file) and `release` (`tag`, `published`, `commit`, `repository`) |
| `releases/<tag>/…` | The build, unchanged |

Another static host works too, as long as it serves this layout over `https` and sends `Access-Control-Allow-Origin: *`, as GitHub Pages does. Releases there aren't signed by the release workflow, so the catalog doesn't list them.
