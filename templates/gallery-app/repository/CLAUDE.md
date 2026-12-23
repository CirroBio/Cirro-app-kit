# Working in this repository

@AGENTS.md

This is a public repository for one Cirro gallery app. Everything here, including commit messages, pull requests and review records, is public.

- **Nothing internal.** No customer or tenant names, project IDs, internal repository names, costs or plans, in code, docs, commits or pull requests.
- **The gallery is the runtime.** The app runs in the Cirro App Gallery's sandbox and reaches Cirro only through the gallery. It never signs users in itself and holds no tokens. Outside addresses it calls are listed in `network` in `cirro-app.json`.
- **`cirro-app.json`** carries `name` (at most 40 characters), `description` (at most 200, plain text) and `icon` (an SVG, PNG or WebP in the build, at most 100 kB). The release workflow refuses a release without them, and writes `files` and `release` itself.
- **Own lockfile.** `package-lock.json` is committed, resolved from `https://registry.npmjs.org/` (no git, tarball or workspace dependencies, and no other lockfile), and builds use `npm ci --ignore-scripts` with no network. Add a dependency only when a few lines of code won't do; one that needs its install script can't be used.
- **Packages that aren't on npm**, such as the gallery client, are unpacked whole into a folder under `vendor/` and installed from it (`npm install ./vendor/<folder>`). Don't edit a file there; replace the folder with the new version.
- **Reviews** go in `reviews/`, one Markdown file per review, named `YYYY-MM-DD-<topic>.md`: what was reviewed, at which commit, the findings and what was done about each.
- **Releasing** is pushing a tag `v<major>.<minor>.<patch>` on a reviewed commit of the default branch. A published release is never changed; to fix one, release a new version.
- **The README** follows its sections in order: name and purpose, screenshot, optional video, Data, Running it, Licence. Screenshots go in `docs/media/`, at most 1 MB each, with alt text.
