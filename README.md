# openEHR Project Explorer

A static web page that shows an openEHR archetype (ADL 1.4 or ADL 2) or template
(Archetype Designer `.t.json`, Ocean Template Editor `.oet`, operational template
`.opt`, Web Template `.json`) as a simple tree or as a mind map. Give it a link to a file on GitHub,
GitLab or Codeberg and it fetches, parses and renders the file in the browser. It also
finds openEHR content repositories on GitHub, GitLab and Codeberg (see below). No server code.

Live at <https://freshehr.github.io/openehr-project-explorer/>.

```
https://<where-you-host-it>/?url=<link to the .adl / .t.json / .oet / .opt file>[&lang=nb][&view=mindmap][&technical=1[&paths=wt]]
```

Example:

```
?url=https://codeberg.org/openEHR-no/archetypes-wip/src/branch/main/definition/archetypes/openEHR-EHR-EVALUATION.adverse_event.v0.adl
```

## What it shows

- **Header:** concept name and description, archetype id, lifecycle state, author,
  a link back to the source, and a fold-out with purpose, use, misuse, keywords,
  references, translations and licence.
- **Tree:** laid out like [wt2xt](https://github.com/freshehr/wt2xt)'s AsciiDoc/HTML
  output. Each entry archetype is a section (name, archetype id, description) with a
  *Data item | Description | Allowed values* table; clusters and RM attribute groups
  (data, state, protocol …) are heading rows that fold. Data items show occurrences
  and data types (colour-coded); allowed values list coded values, quantity
  units/ranges, other constraints and slot includes/excludes. *Technical* shows each
  node's path (AQL, or the web template/FLAT path such as
  `blood_pressure/any_event:0/systolic`: choose under *Paths*) and puts the code before each coded value (`at0004::Normal`), in the
  mind map too.
- **RM groups:** RM attributes such as *data*, *state*, *protocol*, *description*,
  *activities* and *ism_transition* show as headings in the tree and mind map, for
  templates too (the Web Template leaves them out, so they are put back from the paths).
  Untick *RM groups* to hide them and list their contents directly (`groups=0` in the link).
- **Term bindings:** SNOMED CT, LOINC and other bindings show as linked codes in the
  *Data item* column under the node they bind (the root archetype's under its id in
  the header). A coded value's bindings sit after it in *Allowed values*, folded behind a
  small marker (`SCT` for SNOMED CT) that shows the codes when clicked. They are read
  from archetypes (ADL 1.4 and 2), `.oet` templates (through their archetypes),
  `.t.json` templates (their archetypes and the template's own) and `.opt` XML. The
  *Bindings* checkbox hides them (`bindings=0` in the link).
- **Download files (.zip):** for a template (`.t.json`, `.oet`, `.opt`, Web Template) or a specialised
  archetype, a button beside the source link downloads the file with every archetype it
  needs: the template's archetypes and each specialisation's parents, all the way up,
  from the file's repository or the openEHR CKM mirror. The zip has `templates/` and
  `archetypes/` folders and a `FILES.txt` saying where each file came from and what
  could not be found.
- **Source:** the original file with line numbers and syntax colours (ADL, JSON and XML).
  For a template, a picker also shows each archetype it used. *Wrap lines*, *Copy* and
  *Open on host* sit beside it; `view=source` in the link opens this tab.
- **Slot groups:** flattening a template drops a filled slot, leaving the archetypes
  that fill it as plain siblings. The viewer reads the slots the source archetypes
  declare (parsed with ehrtslib), matches each filling archetype to the slot at its
  position whose include/exclude patterns it satisfies, and groups two or more fillers of
  one slot under a heading named after it ("Slot · 3 alternatives"), in the tree and the
  mind map. This works for `.t.json`, `.oet`, `.opt` and Web Template `.json`; for `.opt`
  and Web Templates the source archetypes are fetched from the file's repository or the
  CKM mirror. Adapted from
  [`FilesetToMarkmap.py`](https://github.com/syntaric/openehr-ig-medication-management/blob/feat/add-mindmap/scripts/FilesetToMarkmap.py)
  in syntaric/openehr-ig-medication-management (Apache-2.0).
- **Mind map:** the same tree drawn with [Markmap](https://markmap.js.org). Hover a
  node to see its description; each value set (and each slot's allowed archetypes)
  is drawn as one boxed node, or inline when only one code is allowed. Archetype roots
  and slots are outlined badges (slots dashed), and *Occurrences*, *Data types* and
  *Archetype ids* switch those details on and off. It can copy the outline as Markdown (for Markmap,
  Xmind, Obsidian …) or download an SVG.
- **Languages:** every language in the archetype's terminology; the choice goes into
  the shareable URL.

## Finding openEHR content repositories

`search.html` lists public repositories on GitHub, GitLab and Codeberg tagged with the topic
`openehr-content` or `openehr-knowledge-resources`. Filter by name, owner, description
or topic, limit to one host, and sort by last update, stars or name; each repository
links to its README. Opening a repository lists its **templates** and **archetypes**
separately (archetypes grouped by RM type), each with the name and description of its
root node and a link to view it here. Other topics can be searched with
`search.html?topic=<topic>,<topic>`; `q`, `host` and `sort` also go in the URL.

To have a repository listed, add one of those topics to it.

Any other public repository can be listed by pasting its link into **Or list any repository**
(for example `https://github.com/bgsi-registry/OpenEHR-registry-template`). A link to a branch
or folder (`…/tree/<branch>/<folder>` on GitHub, `…/-/tree/…` on GitLab, `…/src/branch/…` on
Codeberg) lists only that branch or folder. Added repositories go into the URL as
`search.html?repo=github.com/owner/repo` (repeatable), so the list can be shared.

### The search index

`data/index.json` holds every template and archetype in the topic repositories, plus those
listed in [`data/extra-repos.txt`](data/extra-repos.txt), with each file's name, description,
keywords and purpose. A [GitHub Action](.github/workflows/build-index.yml) rebuilds it every
night with [`tools/build-index.mjs`](tools/build-index.mjs), re-reading only repositories
whose latest commit changed, and commits it only when something changed.

The search page uses it so that:

- **Filter templates and archetypes** (in the header) searches every indexed repository at
  once, keywords and purpose included: repositories with matches open their lists, the
  rest are hidden. The filter goes into the URL as `files=…`.
- Lists open instantly with descriptions filled in, with no API calls. **Read live** lists
  a repository from its host instead, for changes made since the last build.
- When a host's search fails, the repositories the index found are shown instead.

Repositories added by link, or with other topics, that aren't in the index are listed live
as before. To include a repository that doesn't carry the topics, add its link to
`data/extra-repos.txt`. To build the index locally:

```bash
GITHUB_TOKEN=$(gh auth token) node --no-warnings tools/build-index.mjs
```

Notes:

- GitHub allows 10 unauthenticated searches a minute (one per topic is used); results
  are cached for 10 minutes per tab.
- GitLab matches topics case-sensitively, so the page first looks up every spelling of
  each topic (for example `openEHR` as well as `openehr`). GitLab allows a limited
  number of unauthenticated requests per network and, once that is used up, blocks
  the network for up to an hour; the page then pauses reading files from GitLab
  rather than adding to it.
- Outside the index, descriptions are read from each file as its row scrolls into view,
  in the browser's language when the file has it, otherwise its original language (the
  index keeps English, or the original language). An `.oet` has no
  terms of its own, so its purpose is shown instead.
- Codeberg often throttles its repository search API, and a throttled answer has no
  CORS header, so the browser only sees a failure. The page then shows the last
  results this browser got (with their age), links to Codeberg's own topic pages,
  and a Retry button.

## Templates

| Format | How it is shown |
| --- | --- |
| `.opt` (operational template XML) | parsed and turned into a Web Template by ehrtslib; nothing else is fetched |
| `.t.json` (Archetype Designer) | the archetypes it uses are fetched, the template is specialised against its root archetype and flattened, then shown from the Web Template |
| `.oet` (Ocean Template Editor) | the archetypes it uses are fetched, slotted into each other as the template says, then its rules applied: occurrences, exclusions (`max=0`), renames, hide-on-form, allowed values |

For `.t.json` and `.oet` the archetypes are looked up, in order, in local files you
opened together with the template, the template's own repository (any folder), and
the [openEHR CKM mirror](https://github.com/openEHR/CKM-mirror). The *Files used*
panel lists where each came from (with a link to view it here), and any it could not
find; those stay in the tree as "not found" placeholders. *RM fields* shows reference
model attributes (times, language, subject …) for `.t.json` and `.opt`.

Notes:

- Finding archetypes in a GitHub repository uses GitHub's API, which allows 60
  unauthenticated requests an hour per network. When that runs out, the file list
  comes from jsDelivr instead (which may lag a branch by a few hours). Listings are
  cached for 10 minutes per tab.
- Many older CKM-mirror `.oet` files name archetype versions that are no longer
  published; those show as not found.
- To view a template whose archetypes aren't public, use *Open files* and select the
  template together with its `.adl` files.

Workarounds for ehrtslib 0.21 (worth reporting upstream):

- ADL 1.4 ordinals (`1|[local::at0010]`) don't parse; the page rewrites them to the
  ADL 2 tuple form first. Real-valued ones become `DV_SCALE`.
- `|>-10.0..|`-style intervals lose the minus sign; a space is inserted.
- `flattenToOperationalTemplate` ignores a differential template's parent archetype,
  so the template is specialised against it first.
- The Web Template has no labels/values for `DV_ORDINAL` and no inputs for
  `DV_SCALE`; these are filled from the operational template.
- The OET compiler can't fill slots that have no node id (e.g. `COMPOSITION.content`),
  so `.oet` files are assembled by the page (`oet.js`) instead.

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

## Files

| File | Purpose |
| --- | --- |
| `index.html`, `styles.css` | page and styling (light and dark) |
| `app.js` | loading, rendering, view switching, URL state |
| `model.js` | parsed archetype or Web Template → view tree, mind-map data, Markdown, URL rewriting (no DOM, runs in Node too) |
| `template.js` | template loading: finding and fetching archetypes, flattening, Web Template, ordinal labels |
| `oet.js` | `.oet` parsing and assembly |
| `vendor/ehrtslib-0.21.0-parser.min.js` | [ehrtslib](https://github.com/ErikSundvall/ehrtslib) v0.21 parser bundle, used for archetypes (Apache-2.0, see `vendor/ehrtslib-LICENSE`) |
| `vendor/ehrtslib-0.21.0-core.min.js` | the full ehrtslib bundle (1.7 MB), loaded only when a template is opened |

Markmap (`markmap-view@0.18.13`) is loaded from jsDelivr when the mind map is first opened.

When you change any of the page's scripts, bump the `?v=` version everywhere it
appears (the `<script>` and stylesheet tags in `index.html` and the imports in `app.js`,
`template.js` and `oet.js`), e.g. with
`grep -rl 'v=OLD' *.html *.js | xargs sed -i '' 's/v=OLD/v=NEW/g'`. GitHub Pages lets
browsers cache files for 10 minutes, and browsers keep imported modules even on a
hard reload, so a new page could otherwise run with old scripts.

## Run locally

Any static file server works, e.g.

```bash
python3 -m http.server 8765 --directory openehr-project-explorer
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

Download `ehrtslib-<version>-parser.min.js` and `ehrtslib-<version>-core.min.js`
from the [releases](https://github.com/ErikSundvall/ehrtslib/releases), put them in
`vendor/`, and change the import and `CORE_URL` at the top of `app.js`.

## openEHR terminology

`openehr-terminology.js` holds the openEHR Terminology (release 3.0.0, English), so
codes such as `openehr::125` show as readable terms ("Pressure"). Tick **Technical** to
see the code as well (`openehr::125::Pressure`). The specifications site doesn't
allow the page to fetch the file itself, so it is bundled. To regenerate it:

```bash
python3 tools/openehr-terms.py > openehr-terminology.js
```
