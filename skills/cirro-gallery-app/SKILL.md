---
name: cirro-gallery-app
description: Build an app that runs in the Cirro App Gallery, a static web app saved in a Cirro project that works on that project's data through the gallery, with no sign-in of its own. Use this whenever someone wants to build, start, change or test a gallery app, an app "for the gallery", or an app for a Cirro project that runs in the gallery, and to drive the gallery's builder tab while building it. Not for standalone apps with their own Cirro OAuth sign-in: those are cirro-app-scaffold.
---

# Building a Cirro App Gallery app

The gallery's published docs are the source of truth; this skill is the short version: the start, the loop and the hard rules. Before writing any code, read the agent reference in full:

- `https://gallery.apps.cirro.bio/docs/llms.txt`: the index
- `https://gallery.apps.cirro.bio/docs/agent/v1.md`: the agent reference for protocol 1, with everything an app can do

Anything the reference doesn't list, an app cannot do. Where this skill and the reference disagree, the reference wins.

## Gallery or standalone

A gallery app never signs in and never holds a token: it asks the gallery, which asks the person when it should, and calls Cirro as them. It needs no registration in the tenant. If the app needs its own address, its own sign-in, or something the gallery refuses (the reference's sections 5 and 7 to 9 list what it allows), use cirro-app-scaffold instead. An existing App Kit app written on `@cirrobio/sdk` can also run in the gallery through the gallery's SDK adapter (`"cirroApi": true`); the reference's section 9 covers it.

## 1. Start

- Node 20.19+ or 22.12+ (Vite 8). On an older Node, `npm install` stops with EBADENGINE and names the versions it needs.
- Download the starter and install:

  ```sh
  curl -L https://gallery.apps.cirro.bio/docs/starter/starter.tar.gz | tar xz
  cd cirro-gallery-app && npm install
  ```

  The starter carries the client library in `vendor/`; it is not on npm. An app that doesn't start from the starter installs it from the gallery, with the version the reference's section 3 names: `npm install https://gallery.apps.cirro.bio/docs/client/<version>/cirrobio-gallery-client-<version>.tgz`.
- Run `npm run dev` in the background and keep it running. It rebuilds `dist/` on every change, serves it at `http://127.0.0.1:4321/`, and prints the builder's link, `https://gallery.apps.cirro.bio/#/build?source=http://127.0.0.1:4321/&agent=<key>`. It writes its key to `.gallery/`, which stays out of git.
- Give the person that link. They open it and sign in; the tab then says a coding agent is linked, and has "Unlink".
- Ask which project to run the app in.

## 2. The loop

Drive the person's tab from the app's folder with `node serve.mjs <command>` (add `--json` for raw output). The same commands are MCP tools in `gallery-mcp.mjs`, registered by the starter's `.mcp.json`. Claude Code picks them up only in a session started in the app's folder, and asks once to allow them.

| Command | Does |
| --- | --- |
| `status` | The builder form with the person's projects, or the running app and its page; "WAITING for the person: …" when a gallery prompt is open |
| `open "<project>"` | Opens the build in the project the person named |
| `wait "<text>" [--gone] [--timeout ms]` | Waits for text to appear or go, through a new build loading |
| `snapshot` | The page's text, plus one line per usable element with a ref, such as `e4 button "Go"` |
| `click`, `fill`, `select`, `check`, `uncheck`, `press` | Act on an element by its ref |
| `navigate <page>` | Another page of the build, such as `smoke.html` |
| `log [--since N]` | Problems, console lines and requests since the app loaded |
| `reload`, `exit` | Load the build again; go back to the builder |

A new build loads by itself once `npm run dev` has rewritten `dist/`. The usual round: `open`, `wait`, `snapshot`, act, `wait`, `log`. Run `navigate smoke.html` once early: its last check is a block the log lists on purpose.

## 3. Hard rules

- A static build with relative paths: Vite `base: "./"`. A Vite dev server does not work in the gallery; always build.
- Call Cirro only through `@cirrobio/gallery-client` (`gallery.*`). Never call Cirro, its storage or its sign-in directly.
- No outside addresses unless declared in `network` in `public/cirro-app.json`. Bundle libraries, fonts and icons instead.
- Keep settings with `gallery.storage`, not `localStorage` or IndexedDB.

## 4. What stays with the person

- **Signing in.** Never type their password or a sign-in code.
- **The gallery's prompts.** No command answers them. When `status` or `log` says WAITING for the person, tell them what the app asked and why.
- **Saving to Cirro.** There is no command for it. Tell the person when the app is ready; they save it from the builder with "Save to Cirro…".

For an app kept in its own GitHub repository and used in more than one project, publishing each release to GitHub Pages and listing it through a pointer dataset can replace saving builds: see `${CLAUDE_PLUGIN_ROOT}/docs/publishing-gallery-apps.md`. Read its "Check first" list before choosing packages. A release also needs `name`, `description` and `icon` in `cirro-app.json`, an open-source `LICENSE`, and the client unpacked into a folder instead of the starter's tarball ("The gallery client" in that guide).

## 5. Troubleshooting

The reference's section 14 has the full table. The ones the loop runs into most:

| You see | Do |
| --- | --- |
| "No builder tab is connected" | Ask the person to open the link `npm run dev` printed and sign in |
| The tab refuses the link's key | The server restarted with a new key: ask the person to open the newly printed link |
| "… take a new snapshot" | The page changed since the snapshot: `snapshot` again and use the new refs |
| "WAITING for the person" | Tell them what the app asked; only they answer |
