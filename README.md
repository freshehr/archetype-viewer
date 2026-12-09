# Archetype viewer

A static web page that shows an openEHR archetype (ADL 1.4 or ADL 2) as a simple
tree or as a mind map. Give it a link to an `.adl` file on GitHub or Codeberg and
it fetches, parses and renders the file in the browser. No server code.

```
https://<where-you-host-it>/?url=<link to the .adl file>[&lang=nb][&view=mindmap]
```

Example:

```
?url=https://codeberg.org/openEHR-no/archetypes-wip/src/branch/main/definition/archetypes/openEHR-EHR-EVALUATION.adverse_event.v0.adl
```

## What it shows

- **Header:** concept name and description, archetype id, lifecycle state, author,
  a link back to the source, and a fold-out with purpose, use, misuse, keywords,
  references, translations and licence.
- **Tree:** RM attribute groups (data, state, protocol, activities …), then each
  element with its occurrences, data types (colour-coded), description, local coded
  values, quantity units/ranges, other primitive constraints, slot includes/excludes,
  and ACTION pathway steps with their ISM state. Paths can be shown on demand.
- **Mind map:** the same tree drawn with [Markmap](https://markmap.js.org). It can
  copy the outline as Markdown (for Markmap, Xmind, Obsidian …) or download an SVG.
- **Languages:** every language in the archetype's terminology; the choice goes into
  the shareable URL.

## Accepted links

| Link | Fetched from |
| --- | --- |
| `github.com/{owner}/{repo}/blob/{ref}/{path}` | `raw.githubusercontent.com/...` |
| `raw.githubusercontent.com/...` | as is |
| `codeberg.org/{owner}/{repo}/src/branch\|tag\|commit/{ref}/{path}` | `codeberg.org/api/v1/repos/{owner}/{repo}/raw/{path}?ref={ref}` |
| `codeberg.org/{owner}/{repo}/raw/branch/{ref}/{path}` | same API endpoint |
| any other URL | fetched directly (works only if that server allows CORS) |

`{ref}` can be a branch, tag or commit SHA. Codeberg's plain `/raw/` URLs send no
CORS header, so the page rewrites them to the Codeberg API, which does.

Limits:

- A branch name containing `/` (e.g. `feature/x`) can't be told apart from the
  path in a blob link; use the commit SHA or a `raw.githubusercontent.com/.../refs/heads/feature/x/...` link.
- Private repositories won't load (no token handling). That would need a small proxy.
- Specialised ADL 2 archetypes show only their differential, not the flattened result.
- Templates (`.oet`, `.opt`, `.t.json`) aren't handled; ehrtslib can parse them, so
  this could be added.

## Files

| File | Purpose |
| --- | --- |
| `index.html`, `styles.css` | page and styling (light and dark) |
| `app.js` | loading, rendering, view switching, URL state |
| `model.js` | parsed archetype → view tree, mind-map data, Markdown, URL rewriting (no DOM, runs in Node too) |
| `vendor/ehrtslib-0.21.0-parser.min.js` | [ehrtslib](https://github.com/ErikSundvall/ehrtslib) v0.21 parser bundle (Apache-2.0, see `vendor/ehrtslib-LICENSE`) |

Markmap (`markmap-view@0.18.13`) is loaded from jsDelivr when the mind map is first opened.

## Run locally

Any static file server works, e.g.

```bash
python3 -m http.server 8765 --directory archetype-viewer
```

then open <http://localhost:8765/>. (Opening `index.html` as a file won't work:
browsers block ES modules from `file://`.)

## Deploy on GitHub Pages

1. Put these files in a repository (root or `/docs`).
2. Settings → Pages → deploy from that branch and folder.
3. Share links as `https://<user>.github.io/<repo>/?url=...`.

Any static host (Codeberg Pages, Netlify, Cloudflare Pages, S3) works the same way.

## Licence

Apache License 2.0, see [LICENSE](LICENSE). The bundled ehrtslib parser is also
Apache-2.0 ([vendor/ehrtslib-LICENSE](vendor/ehrtslib-LICENSE)).

## Updating ehrtslib

Download `ehrtslib-<version>-parser.min.js` from the
[releases](https://github.com/ErikSundvall/ehrtslib/releases), put it in `vendor/`,
and change the import at the top of `app.js`.
