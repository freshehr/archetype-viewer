// Templates: .opt (operational template XML), .oet (Ocean Template Editor XML)
// and .t.json (Better Archetype Designer). OET and .t.json files only hold the
// template's own constraints, so the archetypes they use are fetched from the
// same repository (and, failing that, from the openEHR CKM mirror) and the
// whole set is flattened in the browser with ehrtslib.

import { prepareAdl, toPlain, v, buildMeta, fromWebTemplate, resolveSourceUrl } from "./model.js";
import { parseOet, buildOetView, oetMeta } from "./oet.js";

/** Where archetypes not found in the template's own repository are looked up. */
export const FALLBACK_REPOS = [
  // `layout: "ckm"`: paths follow the CKM folder layout, so no listing (and no GitHub API call) is needed.
  { host: "github", owner: "openEHR", repo: "CKM-mirror", ref: "master", label: "openEHR CKM mirror", layout: "ckm" },
];

const ENTRY_TYPES = new Set(["OBSERVATION", "EVALUATION", "INSTRUCTION", "ACTION", "ADMIN_ENTRY"]);

/** Path of an archetype in a CKM-style repository (`local/archetypes/entry/observation/…`). */
function ckmPath(archetypeId) {
  const m = /^openEHR-EHR-([A-Z_]+)\./.exec(archetypeId);
  if (!m) return undefined;
  const type = m[1];
  const folder = ENTRY_TYPES.has(type) ? `entry/${type.toLowerCase()}` : type.toLowerCase();
  return `local/archetypes/${folder}/${archetypeId}.adl`;
}

const MAX_FILES = 250;
const CLINICAL = /\.(adl|adls|oet|opt|t\.json)$/i;

export function templateKind(path, text) {
  const p = (path ?? "").toLowerCase();
  if (p.endsWith(".t.json")) return "t.json";
  if (p.endsWith(".oet")) return "oet";
  if (p.endsWith(".opt")) return "opt";
  if (p.endsWith(".adl") || p.endsWith(".adls")) return null;
  const t = String(text ?? "").trimStart().slice(0, 4000);
  if (t.startsWith("{") && /"templateId"|"templateOverlays"|"TEMPLATE"/.test(t)) return "t.json";
  if (t.startsWith("<")) {
    if (/openEHR\/v1\/Template/.test(t)) return "oet";
    if (/<template[\s>]/.test(t) && /<definition/.test(String(text))) return "opt";
  }
  return null;
}

// ---------- Repository access ----------

function rawUrl(repo, path) {
  const enc = path.split("/").map(encodeURIComponent).join("/");
  return repo.host === "codeberg"
    ? `https://codeberg.org/api/v1/repos/${repo.owner}/${repo.repo}/raw/${enc}?ref=${encodeURIComponent(repo.ref)}`
    : `https://raw.githubusercontent.com/${repo.owner}/${repo.repo}/${repo.ref}/${enc}`;
}

export function viewUrlFor(repo, path) {
  const enc = path.split("/").map(encodeURIComponent).join("/");
  return repo.host === "codeberg"
    ? `https://codeberg.org/${repo.owner}/${repo.repo}/src/branch/${repo.ref}/${enc}`
    : `https://github.com/${repo.owner}/${repo.repo}/blob/${repo.ref}/${enc}`;
}

/** All clinical-model file paths in the repository at `ref`, cached for 10 minutes per tab. */
async function listRepoPaths(repo) {
  const cacheKey = `av-tree:${repo.host}:${repo.owner}/${repo.repo}@${repo.ref}`;
  try {
    const hit = JSON.parse(sessionStorage.getItem(cacheKey) ?? "null");
    if (hit && Date.now() - hit.t < 10 * 60 * 1000) return hit.paths;
  } catch { /* no sessionStorage (Node) */ }
  const paths = await listRepoPathsUncached(repo);
  try { sessionStorage.setItem(cacheKey, JSON.stringify({ t: Date.now(), paths })); } catch { /* quota / Node */ }
  return paths;
}

async function listRepoPathsUncached(repo) {
  if (repo.host === "github") {
    const res = await fetch(`https://api.github.com/repos/${repo.owner}/${repo.repo}/git/trees/${encodeURIComponent(repo.ref)}?recursive=1`, {
      headers: { Accept: "application/vnd.github+json" },
    });
    if (res.ok) {
      const json = await res.json();
      return (json.tree ?? []).filter((t) => t.type === "blob" && CLINICAL.test(t.path)).map((t) => t.path);
    }
    // GitHub allows 60 unauthenticated API calls an hour per network. jsDelivr lists
    // the same files without that limit (its copy of a branch can be a few hours old).
    const alt = await fetch(`https://data.jsdelivr.com/v1/packages/gh/${repo.owner}/${repo.repo}@${encodeURIComponent(repo.ref)}?structure=flat`);
    if (alt.ok) {
      const json = await alt.json();
      return (json.files ?? []).map((f) => f.name.replace(/^\//, "")).filter((p) => CLINICAL.test(p));
    }
    if (res.status === 403 || res.status === 429) throw new Error("GitHub's API limit for this network (60 requests an hour) was reached. Try again later.");
    throw new Error(`Listing ${repo.owner}/${repo.repo}@${repo.ref} failed: ${res.status}`);
  }
  if (repo.host === "codeberg") {
    const out = [];
    for (let page = 1; page <= 50; page++) {
      const res = await fetch(`https://codeberg.org/api/v1/repos/${repo.owner}/${repo.repo}/git/trees/${encodeURIComponent(repo.ref)}?recursive=true&per_page=1000&page=${page}`);
      if (!res.ok) throw new Error(`Listing ${repo.owner}/${repo.repo}@${repo.ref} failed: ${res.status}`);
      const json = await res.json();
      for (const t of json.tree ?? []) if (t.type === "blob" && CLINICAL.test(t.path)) out.push(t.path);
      if (!json.truncated || !(json.tree ?? []).length) break;
    }
    return out;
  }
  return [];
}

async function fetchText(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${res.status} for ${url}`);
  return res.text();
}

// ---------- Dependencies ----------

function dependenciesOf(lib, path, text) {
  const kind = templateKind(path, text);
  if (kind === "t.json") {
    try { return lib.parser.collectTemplateJsonExternalRefsFromText(text); } catch { return []; }
  }
  if (kind === "oet") {
    return [...new Set([...text.matchAll(/archetype_id="([^"]+)"/g)].map((m) => m[1]))];
  }
  if (/\.adls?$/i.test(path)) {
    const m = text.match(/\bspeciali[sz]e\s+(openEHR-[A-Za-z0-9_]+-[A-Za-z0-9_]+\.[A-Za-z0-9_\-]+\.v[\w.\-]+)/);
    return m ? [m[1]] : [];
  }
  return [];
}

/** Index of one repository's clinical-model files, built on first use. */
class RepoIndex {
  constructor(lib, repo) { this.lib = lib; this.repo = repo; this.ready = null; }
  load() {
    this.ready ??= listRepoPaths(this.repo).then((paths) => (this.index = this.lib.parser.buildClinicalModelPathIndex(paths)));
    return this.ready;
  }
  async resolve(ref, contextDir) {
    if (this.repo.layout === "ckm") return ckmPath(ref);
    await this.load();
    return this.lib.parser.resolveClinicalModelRef(ref, this.index, contextDir);
  }
}

/**
 * Fetch the template and everything it depends on.
 * `root`: { repo?, path, text } (repo is null for local files).
 * `localFiles`: extra files the user opened alongside a local template.
 */
async function collectFiles(lib, root, localFiles, onProgress) {
  const files = new Map(); // key → { path, text, repo, source }
  const warnings = [];
  const unresolved = [];
  const contextDir = root.path.includes("/") ? root.path.replace(/\/[^/]+$/, "") : "";

  const indexes = [];
  if (root.repo) indexes.push(new RepoIndex(lib, root.repo));
  const same = (a, b) => a && b && a.host === b.host && a.owner.toLowerCase() === b.owner.toLowerCase() && a.repo.toLowerCase() === b.repo.toLowerCase();
  for (const r of FALLBACK_REPOS) if (!same(r, root.repo)) indexes.push(new RepoIndex(lib, r));

  const local = lib.parser.buildClinicalModelPathIndex(localFiles.map((f) => f.path));
  const localByPath = new Map(localFiles.map((f) => [f.path, f]));

  const key = (repo, path) => `${repo ? `${repo.host}:${repo.owner}/${repo.repo}@${repo.ref}:` : "local:"}${path}`;
  files.set(key(root.repo, root.path), { ...root, source: "root" });
  let frontier = [files.get(key(root.repo, root.path))];
  const seenRefs = new Set();

  while (frontier.length && files.size < MAX_FILES) {
    const refs = [];
    for (const f of frontier) {
      for (const ref of dependenciesOf(lib, f.path, f.text)) {
        if (seenRefs.has(ref)) continue;
        seenRefs.add(ref);
        refs.push(ref);
      }
    }
    const next = [];
    await Promise.all(refs.map(async (ref) => {
      // Local files the user opened first, then the template's repository, then the fallbacks.
      const lp = lib.parser.resolveClinicalModelRef(ref, local, "");
      if (lp) {
        const k = key(null, lp);
        if (!files.has(k)) { const f = { path: lp, text: localByPath.get(lp).text, repo: null, source: "local" }; files.set(k, f); next.push(f); }
        return;
      }
      for (const idx of indexes) {
        let path;
        try {
          path = await idx.resolve(ref, idx.repo === root.repo ? contextDir : "");
        } catch (e) {
          warnings.push(e.message);
          continue;
        }
        if (!path) continue;
        const k = key(idx.repo, path);
        if (files.has(k)) return;
        onProgress?.(`Fetching ${path.split("/").pop()}`);
        try {
          const f = { path, text: await fetchText(rawUrl(idx.repo, path)), repo: idx.repo, source: idx.repo === root.repo ? "repo" : "fallback" };
          files.set(k, f);
          next.push(f);
        } catch (e) {
          // A guessed CKM path that doesn't exist just means "not there"; try the next source.
          if (idx.repo.layout === "ckm") continue;
          warnings.push(`Could not fetch ${path}: ${e.message}`);
        }
        return;
      }
      unresolved.push(ref);
    }));
    frontier = next;
  }
  if (files.size >= MAX_FILES) warnings.push(`Stopped after ${MAX_FILES} files.`);
  return { files: [...files.values()], warnings, unresolved };
}

// ---------- Flattening ----------

/**
 * ehrtslib v0.21's flattenToOperationalTemplate does not merge a template's own
 * definition with its parent archetype (only its slots), so a differential
 * Archetype Designer template loses every node it doesn't mention. Merge first.
 */
function specialiseAgainstParent(lib, tpl, repository) {
  const parentId = tpl.parent_archetype_id?.value;
  const parent = parentId && repository.resolve(parentId);
  if (!parent?.definition || !tpl.definition) return;
  const parentFlat = lib.amUtil.flattenArchetypeDefinition(parent, repository, []) ?? parent.definition;
  tpl.definition = lib.amUtil.specializeComplexObject(parentFlat, tpl.definition);
}

function buildOperationalTemplate(lib, kind, rootFile, files) {
  if (kind === "opt") {
    const parsed = lib.parser.parseTemplateInput(rootFile.text);
    if (!parsed.operationalTemplate) throw new Error("The file is not a readable operational template.");
    return { opt: parsed.operationalTemplate, warnings: parsed.warnings ?? [] };
  }
  const ws = new lib.parser.ClinicalModelWorkspace();
  const warnings = [];
  for (const f of files) {
    const text = /\.adls?$/i.test(f.path) ? prepareAdl(f.text) : f.text;
    const id = `${f.repo ? `${f.repo.owner}/${f.repo.repo}/` : ""}${f.path}`;
    const res = ws.addFile(id, text);
    if (res?.kind === "error") warnings.push(`${f.path.split("/").pop()}: ${String(res.error ?? res.errors?.[0] ?? "could not be parsed").slice(0, 300)}`);
    f.id = id;
    f.loadResult = res;
  }
  if (kind === "t.json") {
    const tplId = rootFile.loadResult?.archetypeId;
    const tpl = tplId && ws.repository.getTemplate(tplId);
    if (!tpl) throw new Error("The Archetype Designer template could not be read.");
    specialiseAgainstParent(lib, tpl, ws.repository);
    return { opt: lib.amUtil.flattenToOperationalTemplate(tpl, ws.repository), warnings };
  }
  const r = ws.templateWorkspace.resolveOperational({ generationRootPath: rootFile.id });
  return { opt: r.operationalTemplate, warnings: [...warnings, ...(r.warnings ?? [])] };
}

// ---------- Ordinals and scales ----------

/**
 * ehrtslib's Web Template lists DV_ORDINAL codes without labels or values and
 * DV_SCALE with no inputs. Read them from the operational template instead,
 * keyed by the element's path, with the archetype-scoped term text.
 */
function ordinalIndex(plainOpt) {
  const byPath = new Map();
  const walk = (o, path, scope) => {
    if (!o || typeof o !== "object") return;
    scope = v(o.term_archetype_scope) ?? v(o._term_archetype_scope) ?? scope;
    const type = v(o._rm_type_name);
    if ((type === "DV_ORDINAL" || type === "DV_SCALE") && Array.isArray(o.list)) {
      const elementPath = path.replace(/\/value$/, "");
      const items = o.list.map((it) => ({
        value: v(it._value) ?? v(it.value),
        code: v(it.symbol?._code_string) ?? v(it.symbol?.code_string),
      }));
      byPath.set(elementPath, { scope, items });
    }
    for (const a of o.attributes ?? []) {
      const name = v(a._rm_attribute_name);
      for (const c of a.children ?? []) {
        const ref = v(c.archetype_ref) ?? v(c._archetype_ref);
        const id = ref ?? v(c._node_id);
        walk(c, `${path}/${name}${id ? `[${id}]` : ""}`, scope);
      }
    }
  };
  walk(plainOpt.definition, "", undefined);
  return byPath;
}

function termLookup(plainOpt) {
  const scoped = plainOpt.archetype_term_definitions ?? {};
  const flat = plainOpt.ontology?.term_definitions ?? {};
  const anyLang = (bag, code) => bag && Object.values(bag).find((b) => b?.[code])?.[code];
  // The node's own archetype first (codes are local to an archetype), then the merged ontology.
  return (scope, code, lang) =>
    scoped[scope]?.[lang]?.[code] ?? flat[lang]?.[code] ?? anyLang(scoped[scope], code) ?? anyLang(flat, code);
}

/** Strip `and name/value='…'` predicates so Web Template paths match the OPT walk. */
const normPath = (p) => String(p ?? "").replace(/\s+and\s+name\/value='(?:[^'\\]|\\.)*'/g, "").replace(/,\s*'(?:[^'\\]|\\.)*'/g, "");

function templateLanguages(plainOpt) {
  const set = new Set();
  for (const bag of Object.values(plainOpt.archetype_term_definitions ?? {})) for (const l of Object.keys(bag ?? {})) set.add(l);
  for (const l of Object.keys(plainOpt.ontology?.term_definitions ?? {})) set.add(l);
  const orig = v(plainOpt.original_language?._code_string) ?? v(plainOpt.original_language?.code_string) ?? "en";
  return [orig, ...[...set].filter((l) => l !== orig).sort()];
}

// ---------- Entry point ----------

/**
 * Load a template and produce what the page renders.
 * `src`: result of resolveSourceUrl() for a URL, or { local: true, path } for a file.
 * Returns a "loaded" object; call `.view(language, { showContext })` to get the tree.
 */
export async function loadTemplate(lib, { src, text, localFiles = [], onProgress }) {
  const kind = templateKind(src.path, text);
  const repo = src.host && src.owner ? { host: src.host, owner: src.owner, repo: src.repo, ref: src.ref } : null;
  const root = { path: src.path ?? "template", text, repo };

  let collected = { files: [{ ...root, source: "root" }], warnings: [], unresolved: [] };
  if (kind !== "opt") {
    onProgress?.("Finding the archetypes the template uses…");
    collected = await collectFiles(lib, root, localFiles, onProgress);
  }
  const rootFile = collected.files[0];
  const files = collected.files.map((f) => ({
    path: f.path,
    name: f.path.split("/").pop(),
    source: f.source,
    url: f.repo ? viewUrlFor(f.repo, f.path) : null,
    repoLabel: f.repo ? (f.repo.label ?? `${f.repo.owner}/${f.repo.repo}`) : "local file",
  }));

  if (kind === "oet") {
    onProgress?.("Assembling the template…");
    const oet = parseOet(text);
    const byId = new Map();
    for (const f of collected.files) {
      const m = /(openEHR-[A-Za-z0-9_]+-[A-Za-z0-9_]+\.[A-Za-z0-9_\-]+\.v[\w.\-]*?)\.adls?$/i.exec(f.path.split("/").pop());
      if (m) byId.set(m[1].toLowerCase(), f.text);
    }
    const build = (lang) => buildOetView(lib, oet, (id) => byId.get(id.toLowerCase()), lang);
    const first = build(undefined);
    const languages = first.languages.length ? first.languages : ["en"];
    const cache = new Map();
    return {
      kind, languages, files,
      unresolved: collected.unresolved,
      warnings: quiet([...collected.warnings, ...first.warnings]),
      view(language) {
        const lang = languages.includes(language) ? language : languages[0];
        if (!cache.has(lang)) cache.set(lang, build(lang));
        const meta = oetMeta(oet);
        meta.kind = kind;
        return { tree: cache.get(lang).tree, meta, language: lang, languages, detectedVersion: kind };
      },
    };
  }

  onProgress?.("Flattening the template…");
  const { opt, warnings } = buildOperationalTemplate(lib, kind, rootFile, collected.files);
  const plainOpt = toPlain(opt);
  const languages = templateLanguages(plainOpt);
  const ordinals = ordinalIndex(plainOpt);
  const terms = termLookup(plainOpt);
  const wtCache = new Map();

  return {
    kind,
    languages,
    files,
    unresolved: collected.unresolved,
    warnings: quiet([...collected.warnings, ...warnings]),
    view(language, { showContext = false } = {}) {
      const lang = languages.includes(language) ? language : languages[0];
      if (!wtCache.has(lang)) {
        wtCache.set(lang, lib.serialization.buildWebTemplate(opt, { languages: [lang, ...languages.filter((l) => l !== lang)] }));
      }
      const wt = wtCache.get(lang);
      const ordinalsFor = (n) => {
        const hit = ordinals.get(normPath(n.aqlPath));
        if (!hit) return null;
        return hit.items.map((it) => {
          const t = terms(hit.scope, it.code, lang);
          return { value: it.value, code: it.code, text: t?.text ?? it.code, description: t?.description };
        });
      };
      const tree = fromWebTemplate(wt, { language: lang, showContext, ordinalsFor });
      const meta = buildMeta(plainOpt, lang);
      meta.archetypeId = wt.templateId ?? v(plainOpt.template_id) ?? meta.archetypeId;
      meta.kind = kind;
      return { tree, meta, language: lang, languages, detectedVersion: kind };
    },
  };
}

export { resolveSourceUrl };

// ehrtslib notes about its own round-tripping, not about the template.
const NOISE = [/^OPT concept metadata preserved/, /^OET parsed as constraint document/, /unmapped Better field/i];
function quiet(list) {
  return [...new Set(list.map(String))].filter((w) => !NOISE.some((re) => re.test(w)));
}
