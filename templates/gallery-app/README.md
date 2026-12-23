# Gallery app repository template

Starting files for a Cirro gallery app kept in its own public GitHub repository and listed in the public app catalog. Copy the contents of [`repository/`](repository) into the app's repository, hidden folders included, then follow [publishing gallery apps](../../docs/publishing-gallery-apps.md) for the settings to turn on.

| File | What it is |
| --- | --- |
| [`.github/workflows/release.yml`](repository/.github/workflows/release.yml) | Calls the App Kit's release workflow, pinned to a commit, when a version tag is pushed. Change its inputs if the build command or folder differs, or set `site-folder: gallery` if the app's own site is served from the same Pages |
| [`.github/workflows/scorecard.yml`](repository/.github/workflows/scorecard.yml) | OpenSSF Scorecard, as a report only |
| [`.github/dependabot.yml`](repository/.github/dependabot.yml) | Weekly version updates for npm packages and GitHub Actions |
| [`LICENSE`](repository/LICENSE) | The MIT licence, with `<year>` and `<owner>` to fill in |
| [`README.md`](repository/README.md) | The README, in the sections and order the catalog's app page expects |
| [`CLAUDE.md`](repository/CLAUDE.md) | Standing rules for coding agents working in the repository |
| [`reviews/`](repository/reviews) | Where review records go |
| [`docs/media/screenshot.png`](repository/docs/media/screenshot.png) | A placeholder: replace it with a screenshot of the app |

**Licence.** The template's licence is MIT: fill in the year and owner in `LICENSE`. An app whose repository already has an open-source licence keeps it instead, drops the template's `LICENSE`, and names its own licence in the README's last section. A release needs a licence that GitHub detects and the [licence scan](../../docs/publishing-gallery-apps.md#the-scans) accepts.

**The starter.** These files go on top of an app, such as one made from the gallery's starter; they aren't an app by themselves. `CLAUDE.md` replaces the starter's and still loads its `AGENTS.md`. Remove that line if the app has no `AGENTS.md`.

**The pin.** Replace `APP_KIT_COMMIT` in `release.yml` with the full SHA of an App Kit commit you have reviewed, which must be on the App Kit's `main` branch. The release workflow refuses to sign from any other commit, and the catalog lists only releases signed at a commit on `main`. Move the pin only after reviewing what changed in [`release-gallery-app.yml`](../../.github/workflows/release-gallery-app.yml) and the tools it runs.
