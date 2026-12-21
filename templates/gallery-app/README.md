# Gallery app repository template

Starting files for a Cirro gallery app kept in its own public GitHub repository and listed in the public app catalog. Copy the contents of [`repository/`](repository) into the app's repository, hidden folders included, then follow [publishing gallery apps](../../docs/publishing-gallery-apps.md) for the settings to turn on.

| File | What it is |
| --- | --- |
| [`.github/workflows/release.yml`](repository/.github/workflows/release.yml) | Calls the App Kit's release workflow, pinned to a commit, when a tag `v<semver>` is pushed. Change its inputs if the build command or folder differs, or set `site-folder: gallery` if the app's own site is served from the same Pages |
| [`.github/workflows/scorecard.yml`](repository/.github/workflows/scorecard.yml) | OpenSSF Scorecard, as a report only |
| [`.github/dependabot.yml`](repository/.github/dependabot.yml) | Weekly version updates for npm packages and GitHub Actions |
| [`LICENSE`](repository/LICENSE) | The MIT licence, with `<year>` and `<owner>` to fill in |
| [`README.md`](repository/README.md) | The README, in the sections and order the catalog's app page expects |
| [`CLAUDE.md`](repository/CLAUDE.md) | Standing rules for coding agents working in the repository |
| [`reviews/`](repository/reviews) | Where review records go |
| [`docs/media/screenshot.png`](repository/docs/media/screenshot.png) | A placeholder: replace it with a screenshot of the app |

**Licence.** The template's licence is MIT: fill in the year and owner in `LICENSE`, and set `package.json`'s `license` to `MIT`. An app whose repository already has an open-source licence keeps it instead, drops the template's `LICENSE`, and names its own licence in the README's last section. A release needs an open-source licence in a `LICENSE` (or `LICENCE`, `COPYING`) file at the top of the repository, holding that licence's text alone, every other file at the top whose name contains "licen", "copying", "copyright", "legal", "notice", "patent", "eula" or "terms" must be one too (or a COPYRIGHT file of copyright notices, or, with Apache-2.0, a NOTICE file of attribution lines), and `package.json`'s `license` must name it by its SPDX id: the release workflow's licence scan fails otherwise.

**The pin.** `release.yml` names an App Kit commit, which must be on the App Kit's `main` branch. The release workflow refuses to sign from any other commit, and the catalog lists only releases signed at a commit on `main`. Move the pin only after reviewing what changed in [`release-gallery-app.yml`](../../.github/workflows/release-gallery-app.yml) and the tools it runs.
