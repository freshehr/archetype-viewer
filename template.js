// Templates: .opt (operational template XML), .oet (Ocean Template Editor XML)
// and .t.json (Better Archetype Designer). OET and .t.json files only hold the
// template's own constraints, so the archetypes they use are fetched from the
// same repository (and, failing that, from the openEHR CKM mirror) and the
// whole set is flattened in the browser with ehrtslib.

import { prepareAdl, toPlain, v, buildMeta, fromWebTemplate, resolveSourceUrl, adlComments, adlArchetypeId, gitlabProjectId, gitlabRawUrl, bindingIndex, parseBinding, mergeBindings, archetypeSlots, TermLookup } from "./model.js?v=2026-12-09.42";
import { parseOet, buildOetView, oetMeta } from "./oet.js?v=2026-12-09.42";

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
  // A Web Template (EHRbase / Better): templateId, defaultLanguage and a "tree" of nodes.
  if (t.startsWith("{") && /"tree"\s*:/.test(t) && /"defaultLanguage"/.test(t)) return "wt";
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
  if (repo.host === "gitlab") return gitlabRawUrl(repo.owner, repo.repo, repo.ref, path);
  return repo.host === "codeberg"
    ? `https://codeberg.org/api/v1/repos/${repo.owner}/${repo.repo}/raw/${enc}?ref=${encodeURIComponent(repo.ref)}`
    : `https://raw.githubusercontent.com/${repo.owner}/${repo.repo}/${repo.ref}/${enc}`;
}

export function viewUrlFor(repo, path) {
  const enc = path.split("/").map(encodeURIComponent).join("/");
  if (repo.host === "gitlab") return `https://gitlab.com/${repo.owner}/${repo.repo}/-/blob/${repo.ref}/${enc}`;
  return repo.host === "codeberg"
    ? `https://codeberg.org/${repo.owner}/${repo.repo}/src/branch/${repo.ref}/${enc}`
    : `https://github.com/${repo.owner}/${repo.repo}/blob/${repo.ref}/${enc}`;
}

/** All clinical-model file paths in the repository at `ref`, cached for 10 minutes per tab. */
export async function listRepoPaths(repo) {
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
    const alt = await fetch(`https://data.jsdelivr.com/v1/packages/gh/${repo.owner}/${repo.repo}@${encodeURIComponent(repo.ref)}?structure=flat`, { signal: AbortSignal.timeout(10_000) }).catch(() => ({ ok: false }));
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
  if (repo.host === "gitlab") {
    const out = [];
    // Keyset pagination: each page's Link header names the next one.
    let url = `https://gitlab.com/api/v4/projects/${gitlabProjectId(repo.owner, repo.repo)}/repository/tree?recursive=true&per_page=100&pagination=keyset&ref=${encodeURIComponent(repo.ref)}`;
    for (let page = 1; url && page <= 200; page++) {
      const res = await fetch(url);
      if (!res.ok) {
        if (res.status === 429) throw new Error("GitLab's API limit was reached. Try again in a minute.");
        throw new Error(`Listing ${repo.owner}/${repo.repo}@${repo.ref} failed: ${res.status}`);
      }
      for (const t of await res.json()) if (t.type === "blob" && CLINICAL.test(t.path)) out.push(t.path);
      url = /<([^>]+)>;\s*rel="next"/.exec(res.headers.get("link") ?? "")?.[1];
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
  // An OPT or Web Template carries its archetypes already; their source files are fetched
  // only for what flattening drops, such as the names of filled slots.
  if (kind === "opt") {
    return [...new Set([...text.matchAll(/<archetype_id>\s*<value>([^<]+)<\/value>/g)].map((m) => m[1].trim()))];
  }
  if (kind === "wt") {
    const ids = new Set();
    const walk = (n) => { if (/^openEHR-/.test(n?.nodeId ?? "")) ids.add(n.nodeId); (n?.children ?? []).forEach(walk); };
    try { walk(JSON.parse(text).tree); } catch { /* not JSON */ }
    return [...ids];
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
 * A link like …/blob/feat/add-mindmap/input/x.json can't say where the branch name ends,
 * so it is read as branch "feat". If that branch doesn't exist, try "feat/add-mindmap" and
 * so on (moving path segments into the branch name). Changes `root` in place.
 */
async function refineRef(root) {
  const repo = root.repo;
  // Commits, version tags and the usual branch names need no check (and no API call).
  if (!repo || /^([0-9a-f]{40}|v?\d+(\.\d+)*|main|master|develop|development|dev|trunk|gh-pages)$/i.test(repo.ref)) return;
  const exists = async (ref) => {
    const e = encodeURIComponent(ref);
    const url = repo.host === "github" ? `https://api.github.com/repos/${repo.owner}/${repo.repo}/branches/${e}`
      : repo.host === "codeberg" ? `https://codeberg.org/api/v1/repos/${repo.owner}/${repo.repo}/branches/${e}`
      : repo.host === "gitlab" ? `https://gitlab.com/api/v4/projects/${gitlabProjectId(repo.owner, repo.repo)}/repository/branches/${e}`
      : null;
    if (!url) return true;
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
      return res.status === 404 ? false : true; // rate limits and errors: leave the link as it is
    } catch { return true; }
  };
  const segs = root.path.split("/");
  if (segs.length < 2 || await exists(repo.ref)) return;
  for (let k = 1; k < Math.min(segs.length, 4); k++) {
    const ref = [repo.ref, ...segs.slice(0, k)].join("/");
    if (await exists(ref)) {
      root.repo = { ...repo, ref };
      root.path = segs.slice(k).join("/");
      return;
    }
  }
}

/** The archetype a specialised archetype specialises, if any. */
export function parentArchetypeId(text) {
  return /\bspeciali[sz]e\s+(openEHR-[A-Za-z0-9_]+-[A-Za-z0-9_]+\.[A-Za-z0-9_\-]+\.v[\w.\-]+)/.exec(text ?? "")?.[1];
}

/**
 * A file and everything it needs: the archetypes a template uses, and the parents of
 * specialised archetypes, all the way up. Looked for in the file's own repository,
 * then the openEHR CKM mirror. Returns { files: [{ path, name, text, source, repoLabel }], unresolved, warnings }.
 */
export async function collectFileSet(lib, { src, text, localFiles = [], onProgress }) {
  const repo = src.host && src.owner ? { host: src.host, owner: src.owner, repo: src.repo, ref: src.ref } : null;
  const root = { path: src.path ?? "file", text, repo };
  await refineRef(root);
  const c = await collectFiles(lib, root, localFiles, onProgress);
  return {
    files: c.files.map((f) => ({
      path: f.path, name: f.path.split("/").pop(), text: f.text, source: f.source,
      repoLabel: f.repo ? (f.repo.label ?? `${f.repo.owner}/${f.repo.repo}`) : "local file",
      url: f.repo ? viewUrlFor(f.repo, f.path) : null,
    })),
    unresolved: c.unresolved,
    warnings: quiet(c.warnings),
  };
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

/** Every node path in the OPT → the archetype whose terms it uses (for comments). */
function nodeScopes(plainOpt) {
  const byPath = new Map();
  const walk = (o, path, scope) => {
    if (!o || typeof o !== "object") return;
    scope = v(o.term_archetype_scope) ?? v(o._term_archetype_scope) ?? v(o.archetype_ref) ?? v(o._archetype_ref) ?? scope;
    if (!byPath.has(path)) byPath.set(path, scope);
    for (const a of o.attributes ?? []) {
      const name = v(a._rm_attribute_name);
      for (const c of a.children ?? []) {
        const id = v(c.archetype_ref) ?? v(c._archetype_ref) ?? v(c._node_id);
        walk(c, `${path}/${name}${id ? `[${id}]` : ""}`, scope);
      }
    }
  };
  const d = plainOpt.definition;
  const rootScope = v(d?.archetype_ref) ?? v(d?._archetype_ref) ?? v(plainOpt.parent_archetype_id?.value) ?? v(plainOpt.parent_archetype_id) ??
    (/^openEHR-/.test(String(v(d?._node_id) ?? "")) ? v(d?._node_id) : undefined);
  walk(d, "", rootScope);
  return byPath;
}

const xmlDecode = (t) => String(t).replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");

/**
 * Node comments by archetype: scope → language → code → comment.
 * ehrtslib keeps no comments in a parsed OPT or a flattened template, so they are read
 * from the OPT XML itself, or from the archetype files a .t.json was built from.
 */
function commentIndex(lib, kind, files, text) {
  const idx = new Map();
  // Archetype ids may carry a full version (…v0.0.0) on one side and not the other.
  const key = (id) => String(id ?? "").replace(/(\.v\d+)(\.\d+)+$/, "$1");
  const put = (scope, lang, code, c) => {
    scope = key(scope);
    const t = String(c ?? "").replace(/\s+/g, " ").trim();
    if (!scope || !code || !t || t === "*") return;
    if (!idx.has(scope)) idx.set(scope, {});
    ((idx.get(scope)[lang] ??= {}))[code] = t;
  };
  if (kind === "opt") {
    const lang = /<language>[\s\S]*?<code_string>([^<]+)<\/code_string>/.exec(text)?.[1]?.trim() ?? "en";
    // In an OPT each archetype root lists its archetype_id, then its term_definitions.
    const re = /<archetype_id>\s*<value>([^<]+)<\/value>|<term_definitions code="([^"]+)">([\s\S]*?)<\/term_definitions>/g;
    let scope;
    for (const m of String(text).matchAll(re)) {
      if (m[1]) { scope = m[1].trim(); continue; }
      const c = /<items id="comment">([\s\S]*?)<\/items>/.exec(m[3])?.[1];
      if (c) put(scope, lang, m[2], xmlDecode(c));
    }
  } else {
    for (const f of files) {
      if (!/\.adls?$/i.test(f.path)) continue;
      const id = adlArchetypeId(f.text) ?? /([^/]+)\.adls?$/i.exec(f.path)?.[1];
      for (const [lang, bag] of Object.entries(adlComments(f.text))) {
        for (const [code, c] of Object.entries(bag)) put(id, lang, code, c);
      }
    }
  }
  const resolve = overlayResolver(kind, text, (id) => idx.has(id));
  return (scope, code, lang) => {
    const bags = idx.get(resolve(scope));
    if (!bags) return undefined;
    return bags[lang]?.[code] ?? Object.values(bags).map((b) => b[code]).find(Boolean);
  };
}

/** Archetype ids may carry a full version (…v0.0.0) on one side and not the other. */
const scopeKey = (id) => String(id ?? "").replace(/(\.v\d+)(\.\d+)+$/, "$1");

/**
 * scope → the key to look it up under. Archetype Designer overlays have their own ids
 * (…t_visual_acuity…): those resolve to the archetype they specialise (from the .t.json).
 */
function overlayResolver(kind, text, has) {
  const aliases = new Map();
  if (kind === "t.json") {
    const walk = (o) => {
      if (!o || typeof o !== "object") return;
      const own = o.archetypeId?.value ?? (typeof o.archetypeId === "string" ? o.archetypeId : undefined);
      if (own && typeof o.parentArchetypeId === "string") aliases.set(scopeKey(own), o.parentArchetypeId);
      for (const x of Array.isArray(o) ? o : Object.values(o)) walk(x);
    };
    try { walk(JSON.parse(text)); } catch { /* not JSON */ }
  }
  return (scope) => {
    let id = scopeKey(scope);
    for (let i = 0; i < 5 && !has(id) && aliases.has(id); i++) id = scopeKey(aliases.get(id));
    return id;
  };
}

// ---------- Term bindings ----------

/**
 * Term bindings by archetype: scope → (code or archetype path → bindings).
 * Neither a parsed OPT nor the Web Template keeps them, so they are read from the OPT
 * XML, or from the archetype files (and the template itself) a .t.json was built from.
 */
function bindingIndexFor(lib, kind, files, text) {
  const idx = new Map();
  const add = (scope, map) => {
    scope = scopeKey(scope);
    if (!scope || !map?.size) return;
    const into = idx.get(scope) ?? new Map();
    for (const [k, list] of map) into.set(k, mergeBindings(into.get(k), list));
    idx.set(scope, into);
  };
  if (kind === "opt") {
    // Each C_ARCHETYPE_ROOT (and the root <definition>) names its archetype_id first and lists its
    // term_bindings last, after any archetypes nested in it, so track the nesting.
    const re = /<(children|definition)\b([^>]*?)(\/?)>|<\/(children|definition)>|<archetype_id>\s*<value>([^<]+)<\/value>|<term_bindings terminology="([^"]*)">([\s\S]*?)<\/term_bindings>/g;
    const stack = [];
    const current = () => [...stack].reverse().find((f) => f.root);
    for (const m of String(text).matchAll(re)) {
      if (m[1]) {
        if (!m[3]) stack.push({ root: m[1] === "definition" || /C_ARCHETYPE_ROOT/.test(m[2]), id: undefined });
      } else if (m[4]) {
        stack.pop();
      } else if (m[5] !== undefined) {
        const f = current();
        if (f && !f.id) f.id = m[5].trim();
      } else if (m[6] !== undefined) {
        const scope = current()?.id;
        const map = new Map();
        for (const it of m[7].matchAll(/<items code="([^"]+)">([\s\S]*?)<\/items>/g)) {
          const term = /<terminology_id>\s*<value>([^<]+)<\/value>/.exec(it[2])?.[1]?.trim();
          const code = /<code_string>([^<]+)<\/code_string>/.exec(it[2])?.[1]?.trim();
          const b = code ? parseBinding(m[6], { terminology_id: { value: term ?? m[6] }, code_string: code }) : undefined;
          if (b) map.set(it[1].replace(/\/$/, "") || "/", mergeBindings(map.get(it[1]), [b]));
        }
        add(scope, map);
      }
    }
  } else {
    for (const f of files) {
      if (!/\.adls?$/i.test(f.path)) continue;
      try {
        const r = lib.parser.parseAdl(prepareAdl(f.text));
        const arch = r?.archetype ? toPlain(r.archetype) : undefined;
        add(adlArchetypeId(f.text) ?? /([^/]+)\.adls?$/i.exec(f.path)?.[1], bindingIndex(arch?.ontology ?? arch?.terminology));
      } catch { /* unreadable archetype: no bindings */ }
    }
    if (kind === "t.json") {
      // The template's own bindings (Archetype Designer keeps them per overlay).
      const walk = (o) => {
        if (!o || typeof o !== "object") return;
        const own = o.archetypeId?.value ?? (typeof o.archetypeId === "string" ? o.archetypeId : undefined);
        const tb = o.terminology?.termBindings;
        if (own && tb && Object.keys(tb).length) {
          const map = new Map();
          for (const [term, bag] of Object.entries(tb)) {
            for (const [k, val] of Object.entries(bag ?? {})) {
              const b = parseBinding(term, typeof val === "string" ? val : val?.value ?? val);
              if (b.label) map.set(k.replace(/\/$/, "") || "/", mergeBindings(map.get(k), [b]));
            }
          }
          add(own, map);
        }
        for (const x of Array.isArray(o) ? o : Object.values(o)) walk(x);
      };
      try { walk(JSON.parse(text)); } catch { /* not JSON */ }
    }
  }
  const resolve = overlayResolver(kind, text, (id) => idx.has(id));
  // An overlay's own bindings, then those of the archetype it specialises.
  return (scope, key) => mergeBindings(idx.get(scopeKey(scope))?.get(key), idx.get(resolve(scope))?.get(key));
}

/** A node's path inside its own archetype: what follows the last archetype root in its template path. */
const archetypePath = (p) => {
  const segs = normPath(p).split("/");
  const at = segs.map((s) => /\[openEHR-/.test(s)).lastIndexOf(true);
  return at < 0 ? normPath(p) : `/${segs.slice(at + 1).join("/")}`.replace(/\/$/, "") || "/";
};

// ---------- Slot groups ----------
// Adapted from FilesetToMarkmap.py in openehr-ig-medication-management
// (https://github.com/syntaric/openehr-ig-medication-management, Apache-2.0):
// a template is flattened, which drops a filled ARCHETYPE_SLOT and leaves the archetypes
// filling it as plain siblings, without the slot's name. The source archetypes still
// declare their slots, so each filler is matched to the slot at its position whose
// include/exclude patterns its archetype id satisfies, and fillers of the same slot are
// grouped under a heading named after it. Here ehrtslib parses the archetypes, which gives
// each slot's exact path, in place of the script's own ADL scanning.

/**
 * Slots by archetype: scope → [{ path, code, attribute, includes, excludes, occurrences, ontology }].
 * From the archetype files a template was built from (.t.json, .oet, and an .opt's archetypes).
 */
function slotIndexFor(lib, kind, files, text) {
  const idx = new Map();
  for (const f of files) {
    if (!/\.adls?$/i.test(f.path)) continue;
    try {
      const r = lib.parser.parseAdl(prepareAdl(f.text));
      const arch = r?.archetype ? toPlain(r.archetype) : undefined;
      if (!arch?.definition) continue;
      const slots = archetypeSlots(arch.definition);
      if (!slots.length) continue;
      const ontology = arch.ontology ?? arch.terminology;
      const langs = Object.keys(ontology?.term_definitions ?? {});
      const id = scopeKey(adlArchetypeId(f.text) ?? /([^/]+)\.adls?$/i.exec(f.path)?.[1]);
      idx.set(id, slots.map((x) => ({ ...x, ontology, langs })));
    } catch { /* unreadable archetype: no slot groups inside it */ }
  }
  const resolve = overlayResolver(kind, text, (id) => idx.has(id));
  return (scope) => idx.get(scopeKey(scope)) ?? idx.get(resolve(scope)) ?? [];
}

const safeRegex = (src) => { try { return new RegExp(`^(?:${src})$`); } catch { return null; } };

/** Where an archetype filling a slot sits in the archetype around it: { attribute, code? }. */
function fillerPosition(path) {
  let p = normPath(path).replace(/\[openEHR-[^\]]+\]$/, "");
  const code = /\[((?:at|id)[0-9.]+)\]$/.exec(p)?.[1];
  if (code) p = p.slice(0, -code.length - 2);
  return { attribute: archetypePath(p), code };
}

/** The slot an archetype root fills, among those of the archetype around it. */
function slotFilled(slots, child) {
  if (!slots.length || !child.archetypeId) return undefined;
  const { attribute, code } = fillerPosition(child.path ?? "");
  const here = slots.filter((x) => normPath(x.attribute) === attribute);
  if (code) return here.find((x) => x.code === code) ?? slots.find((x) => x.code === code);
  const ok = (x) => x.includes.some((p) => safeRegex(p)?.test(child.archetypeId)) && !x.excludes.some((p) => safeRegex(p)?.test(child.archetypeId));
  // A specific slot before a wide-open one (archetype_id matches {/.*/}).
  const open = (x) => x.includes.every((p) => /^\.\*$/.test(p));
  return here.filter((x) => !open(x)).find(ok) ?? here.filter(open).find(ok);
}

/**
 * Group the archetypes filling the same slot under a heading named after the slot,
 * when two or more fill it (one filler already stands for its slot).
 */
export function addSlotGroups(tree, slotsFor, lang) {
  const walk = (n, scope, scopePath) => {
    const here = n.archetypeId ?? scope;
    const herePath = n.archetypeId ? (n.path ?? "") : scopePath;
    const slots = here ? slotsFor(here) : [];
    if (n.children?.length && !n.slotGroup) {
      const bySlot = new Map();
      for (const c of n.children) {
        const slot = slotFilled(slots, c);
        if (slot) bySlot.set(slot, [...(bySlot.get(slot) ?? []), c]);
      }
      const done = new Set();
      const out = [];
      for (const c of n.children) {
        const entry = [...bySlot].find(([, list]) => list.includes(c));
        if (!entry || entry[1].length < 2) { out.push(c); continue; }
        const [slot, list] = entry;
        if (done.has(slot)) continue;
        done.add(slot);
        const terms = new TermLookup(slot.ontology, slot.langs.includes(lang) ? lang : slot.langs.includes("en") ? "en" : slot.langs[0], slot.langs[0]);
        const t = terms.get(slot.code);
        out.push({
          slotGroup: { count: list.length, includes: slot.includes, code: slot.code },
          label: t?.text ?? "Slot",
          description: t?.description,
          rmType: "ARCHETYPE_SLOT",
          nodeId: slot.code,
          path: `${(herePath ?? "").replace(/\/$/, "")}${slot.path}`,
          occurrences: slot.occurrences,
          dataTypes: [],
          children: list,
        });
      }
      n.children = out;
    }
    for (const c of n.children ?? []) walk(c, here, herePath);
  };
  walk(tree, undefined, "");
  return tree;
}

/** Put term bindings on nodes and coded values (the Web Template has none). */
function addBindings(tree, scopes, bindingFor) {
  const walk = (n) => {
    const path = normPath(n.path ?? "");
    const isRoot = /^openEHR-/.test(n.nodeId ?? "");
    const scope = isRoot ? n.nodeId : scopes.get(path === "/" ? "" : path);
    if (scope) {
      const codes = isRoot ? ["at0000", "id1"] : /^(at|id)[\d.]+$/.test(n.nodeId ?? "") ? [n.nodeId] : [];
      n.bindings = mergeBindings(n.bindings, mergeBindings(
        codes.map((c) => bindingFor(scope, c)).find(Boolean),
        isRoot ? undefined : bindingFor(scope, archetypePath(n.path ?? "")),
      ));
      for (const d of n.dataTypes ?? []) {
        for (const c of d.codes ?? []) {
          const code = String(c.code ?? "").replace(/^local::/, "");
          if (/^at[\d.]+$/.test(code)) c.bindings = mergeBindings(c.bindings, bindingFor(scope, code));
        }
      }
    }
    (n.children ?? []).forEach(walk);
  };
  walk(tree);
}

/** Fill node comments (the Web Template has none). */
function addComments(tree, scopes, commentFor, lang) {
  const walk = (n) => {
    const path = normPath(n.path ?? "");
    const isRoot = /^openEHR-/.test(n.nodeId ?? "");
    const scope = isRoot ? n.nodeId : scopes.get(path === "/" ? "" : path);
    const code = isRoot ? "at0000" : /^at[\d.]+$/.test(n.nodeId ?? "") ? n.nodeId : undefined;
    if (scope && code && !n.comment) n.comment = commentFor(scope, code, lang);
    (n.children ?? []).forEach(walk);
  };
  walk(tree);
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
  await refineRef(root);
  // Tell the page the branch name the link really meant (for its source label).
  if (root.repo && root.repo.ref !== src.ref) Object.assign(src, { ref: root.repo.ref, path: root.path });

  onProgress?.("Finding the archetypes the template uses…");
  const collected = await collectFiles(lib, root, localFiles, onProgress);
  const rootFile = collected.files[0];
  const files = collected.files.map((f) => ({
    path: f.path,
    name: f.path.split("/").pop(),
    text: f.text,
    source: f.source,
    url: f.repo ? viewUrlFor(f.repo, f.path) : null,
    repoLabel: f.repo ? (f.repo.label ?? `${f.repo.owner}/${f.repo.repo}`) : "local file",
  }));

  if (kind === "wt") {
    const wt = JSON.parse(text);
    const languages = wt.languages?.length ? wt.languages : [wt.defaultLanguage ?? "en"];
    const slotsFor = slotIndexFor(lib, kind, collected.files, text);
    return {
      kind, languages, files,
      unresolved: collected.unresolved,
      warnings: quiet(collected.warnings),
      view(language, { showContext = false } = {}) {
        const lang = languages.includes(language) ? language : wt.defaultLanguage ?? languages[0];
        const tree = fromWebTemplate(wt, { language: lang, showContext });
        addSlotGroups(tree, slotsFor, lang);
        const meta = { archetypeId: wt.templateId, kind, purpose: tree.description };
        return { tree, meta, language: lang, languages, detectedVersion: kind };
      },
    };
  }

  if (kind === "oet") {
    onProgress?.("Assembling the template…");
    const oet = parseOet(text);
    const byId = new Map();
    for (const f of collected.files) {
      const m = /(openEHR-[A-Za-z0-9_]+-[A-Za-z0-9_]+\.[A-Za-z0-9_\-]+\.v[\w.\-]*?)\.adls?$/i.exec(f.path.split("/").pop());
      if (m) byId.set(m[1].toLowerCase(), f.text);
    }
    const slotsFor = slotIndexFor(lib, kind, collected.files, text);
    const build = (lang) => {
      const v = buildOetView(lib, oet, (id) => byId.get(id.toLowerCase()), lang);
      if (v.tree) addSlotGroups(v.tree, slotsFor, lang);
      return v;
    };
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
  const scopes = nodeScopes(plainOpt);
  const commentFor = commentIndex(lib, kind, collected.files, text);
  const bindingFor = bindingIndexFor(lib, kind, collected.files, text);
  const slotsFor = slotIndexFor(lib, kind, collected.files, text);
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
      addComments(tree, scopes, commentFor, lang);
      addBindings(tree, scopes, bindingFor);
      addSlotGroups(tree, slotsFor, lang);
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
