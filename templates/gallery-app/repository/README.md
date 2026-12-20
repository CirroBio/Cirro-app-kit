# App name

One paragraph: what the app is for, who uses it, and what they get from it. This README is public, and the app catalog shows it as the app's page, so write it for someone who has never seen the app. Nothing internal: no customer or tenant names, project IDs or plans.

![The app's main view, showing ...](docs/media/screenshot.png)

<!-- Optional: one short video, muted, at most 10 MB, or a GIF.
<video src="docs/media/demo.mp4" muted controls></video>
-->

## Data

What the app reads: the data types, files and sheets it expects in a Cirro project, and what it writes, if anything.

Public example data, if any: which public data source and project to open it with.

## Running it

The app runs in the [Cirro App Gallery](https://gallery.apps.cirro.bio). To run it from this folder in the gallery, with your own Cirro sign-in:

```bash
npm ci
npm run dev
```

`npm run dev` rebuilds `dist/` on every change, serves it on `http://127.0.0.1:4321/`, and prints a link to the gallery's builder. Open the link, sign in, and choose a project.

To build it as the release workflow does:

```bash
npm ci
npm run build
```

Releases are made by pushing a tag `v<semver>`, such as `v1.2.0`. Each is published to this repository's GitHub Pages site and signed; see the Cirro App Kit's [guide to publishing gallery apps](https://cirrobio.github.io/Cirro-app-kit/docs/publishing-gallery-apps/).

## Licence

<!-- Keep the repository's existing licence: say which it is here, and keep its LICENSE file. A release needs an open-source licence there; the release workflow's licence scan fails without one. -->
This app is released under the licence in the `LICENSE` file.
