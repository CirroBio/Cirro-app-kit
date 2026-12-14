# Publishing gallery apps

A Cirro gallery app can be kept in its own GitHub repository and published to GitHub Pages on every release. The Cirro App Gallery opens it through a **pointer**: a small app dataset in a Cirro project that names the published site. You get version control, a review and scanning step before anything is published, and one pointer per app to list it in any project's gallery.

This page covers apps for the gallery, which talk to Cirro only through the gallery. Standalone apps that sign users in themselves are deployed as described in [deployment](deployment.md).

## How it fits together

```
app repository ── release v1.4 ──► GitHub Action: build, scan, attest
                                        │
                                        ▼
                          gh-pages: releases/v1.4/…, versions.json  ──► https://owner.github.io/my-app/
                                                                                │
Cirro project: pointer dataset  { "source": { "url": "https://owner.github.io/my-app/" } }
                                                                                │
                                                     gallery: reads the release, checks every file, runs it
```

- **Each release gets its own folder** on the site, `releases/<tag>/`, and is never changed after it is published. `versions.json` lists the releases, newest first.
- **Each release's `cirro-app.json` lists a SHA-256 hash of every file.** The SHA-256 of that `cirro-app.json` is the release's **fingerprint**.
- **The gallery checks every file against the list** before the app sees it, and refuses files that were changed after publishing. An approval in the gallery covers one fingerprint, so a new release asks the user again.

## Setting up a repository

1. **Build with relative paths.** The gallery serves the app from a folder of its own, so links between the build's files must be relative. In Vite, set `base: "./"`. The build goes to `dist/`.
2. **Copy the workflow.** Copy [`templates/gallery-publish/publish-gallery-app.yml`](../templates/gallery-publish/publish-gallery-app.yml) to `.github/workflows/` in the app's repository. In it, pin the App Kit checkout to a commit you have reviewed instead of `main`. If the build command or folder differs, change `npm run build` and `BUILD_DIR`.
3. **Turn on GitHub Pages:** Settings → Pages → Deploy from a branch → `gh-pages`, `/ (root)`. The branch is created by the first release.
4. **Turn on immutable releases** if GitHub offers them for your repository, so a published release's tag and files can't be changed later. The tool already refuses to replace a published release folder, and pinned pointers catch any change, but this stops it at the source.
5. **Protect who can publish.** Anyone who can publish a release, or push to `gh-pages`, controls what the app does for every user who opens it. Limit write access, and require review on the default branch.

The site must be public. GitHub Pages for private repositories needs GitHub Enterprise, and the gallery runs in the browser, with no way to hold a GitHub token.

## Releasing

Publish a release on GitHub (Releases → Draft a new release) with a new tag, such as `v1.4.0`. The workflow then:

- builds the app;
- runs [`tools/scan.py`](../tools/scan.py), and stops on any HIGH finding;
- records a [build attestation](https://docs.github.com/actions/security-for-github-actions/using-artifact-attestations) for the build, which anyone can check with `gh attestation verify <file> --repo <owner>/<repo>`;
- adds the release to `gh-pages` with [`tools/publish_release.mjs`](../tools/publish_release.mjs), checks the whole site, and pushes it;
- prints the release's fingerprint, and a pointer pinned to it, in the workflow run's summary.

A tag that is already published is refused, and the run fails. To change a release, publish a new tag.

To try the tool by hand: `node tools/publish_release.mjs publish --build dist --site site --tag v1.0.0`, then `node tools/publish_release.mjs verify --site site`.

## Adding the app to a gallery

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

Format 1, written by `tools/publish_release.mjs` and read by the gallery:

| Path | Contents |
| --- | --- |
| `.nojekyll` | Tells GitHub Pages to serve every file as it is |
| `versions.json` | `{ "format": 1, "releases": [ { "tag", "path", "published", "commit", "repository" } ] }`, newest first |
| `releases/<tag>/cirro-app.json` | The build's own `cirro-app.json`, plus `files` (path → SHA-256 of every other file) and `release` (`tag`, `published`, `commit`, `repository`) |
| `releases/<tag>/…` | The build, unchanged |

Another static host works too, as long as it serves this layout over `https` and sends `Access-Control-Allow-Origin: *`, as GitHub Pages does.
