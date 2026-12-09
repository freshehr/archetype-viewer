import * as lib from "./vendor/ehrtslib-0.21.0-parser.min.js";
import { analyse, resolveSourceUrl, toMindmapData, toMarkdown, splitTerm } from "./model.js?v=2026-12-09.42";
import { templateKind } from "./template.js?v=2026-12-09.42";
import { hostIcon } from "./hosts.js?v=2026-12-09.42";
import { highlight, languageOf, HIGHLIGHT_LIMIT } from "./syntax.js?v=2026-12-09.42";

const MARKMAP_URL = "https://cdn.jsdelivr.net/npm/markmap-view@0.18.13/+esm";
// The full ehrtslib bundle (template flattening, Web Template) is only loaded for templates.
const CORE_URL = "./vendor/ehrtslib-0.21.0-core.min.js";

const KIND_LABEL = { "t.json": "Template · Archetype Designer", oet: "Template · OET", opt: "Operational template", wt: "Web template" };

const $ = (sel) => document.querySelector(sel);
const state = { source: null, language: null, view: "tree", doc: null, result: null, mm: null, showContext: false, showGroups: true };

// ---------- Documents ----------

/** An archetype: parsed on demand per language. */
function archetypeDoc(text) {
  const cache = new Map();
  const doc = {
    kind: "archetype",
    warnings: [],
    view(language) {
      const key = language ?? "";
      if (!cache.has(key)) cache.set(key, analyse(lib, text, language));
      const r = cache.get(key);
      doc.languages = r.languages;
      return r;
    },
  };
  return doc;
}

async function openDocument(text, src, localFiles = []) {
  const kind = templateKind(src.path, text);
  let doc;
  try {
    if (kind) {
      showStatus("Loading template tools…");
      const [core, T] = await Promise.all([import(CORE_URL), import("./template.js?v=2026-12-09.42")]);
      doc = await T.loadTemplate(core, { src, text, localFiles, onProgress: (m) => showStatus(esc(m)) });
    } else {
      doc = archetypeDoc(text);
    }
  } catch (e) {
    console.error(e);
    return showStatus(`The file could not be read: ${esc(e.message)}`, true);
  }
  state.doc = doc;
  state.rootText = text;
  state.localFiles = localFiles;
  state.fileSet = null;
  // The original files, for the Source tab: the template's own first, then the archetypes it used.
  const name = (src.path ?? "").split("/").pop() || "file";
  state.sources = doc.files?.some((f) => f.text != null)
    ? doc.files.filter((f) => f.text != null).map((f) => ({ name: f.name, text: f.text, url: f.url, label: f.source === "root" ? "template" : f.repoLabel }))
    : [{ name, text, url: src.viewUrl }];
  state.sourceIndex = 0;
  state.sourceDirty = true;
  render();
}

// ---------- Loading ----------

async function loadFromUrl(input) {
  const src = resolveSourceUrl(input);
  state.source = src;
  showStatus(`Loading ${esc(src.path ?? input)} …`);
  let res;
  try {
    res = await fetch(src.fetchUrl, { cache: "no-cache" });
  } catch {
    return showStatus(`Could not fetch the file. The site may not allow browsers to read it (CORS), or the link is wrong.<br><small>${esc(src.fetchUrl)}</small>`, true);
  }
  if (res.status === 429) {
    const host = { github: "GitHub", gitlab: "GitLab", codeberg: "Codeberg" }[src.host] ?? "The server";
    return showStatus(`${host} is limiting requests from your network right now (too many requests). Try again later; for GitLab this can take up to an hour.<br><small>${esc(src.fetchUrl)}</small>`, true);
  }
  if (!res.ok) {
    return showStatus(`The server answered ${res.status}${res.statusText ? ` ${esc(res.statusText)}` : ""}${res.status === 404 ? " (not found)" : ""}. Check the link, branch name and that the repository is public.<br><small>${esc(src.fetchUrl)}</small>`, true);
  }
  openDocument(await res.text(), src);
}

async function loadFromFiles(fileList) {
  const files = await Promise.all([...fileList].map(async (f) => ({ path: f.name, text: await f.text() })));
  // The template (if any) is the root; the other files supply its archetypes.
  const root = files.find((f) => templateKind(f.path, f.text)) ?? files[0];
  const others = files.filter((f) => f !== root);
  state.source = { viewUrl: null, path: root.path, local: true };
  openDocument(root.text, state.source, others);
}

// ---------- Rendering ----------

/**
 * The tree without its RM attribute groups (data, state, protocol …): their contents
 * move up to the group's parent. Makes a copy; the document keeps its own tree.
 */
function withoutGroups(n) {
  const kids = (n.children ?? []).flatMap((c) => (c.group ? withoutGroups(c).children : [withoutGroups(c)]));
  return { ...n, children: kids };
}

function render() {
  const doc = state.doc;
  if (!doc) return;
  let r;
  try {
    r = doc.view(state.language, { showContext: state.showContext });
  } catch (e) {
    console.error(e);
    return showStatus(`The file could not be read: ${esc(e.message)}`, true);
  }
  if (r.tree && !state.showGroups) r = { ...r, tree: withoutGroups(r.tree) };
  if (!r.tree) {
    return showStatus(`The parser reported errors:<ul>${(r.errors ?? []).map((x) => `<li>${esc(typeof x === "string" ? x : JSON.stringify(x))}</li>`).join("")}</ul>`, true);
  }
  state.result = r;
  state.language = r.language;
  $("#empty").hidden = true;
  $("#status").hidden = true;
  $("#result").hidden = false;
  $("#ctx-toggle").hidden = !["t.json", "opt", "wt"].includes(doc.kind);
  renderHead(r, doc);
  renderDownload(doc);
  renderTree(r.tree);
  const nBind = countBindings(r.tree);
  $("#show-bindings").disabled = !nBind;
  $("#bind-toggle").title = nBind ? `Show the ${nBind} term binding${nBind === 1 ? "" : "s"} (SNOMED CT, LOINC …) in this ${doc.kind === "archetype" ? "archetype" : "template"}` : "No term bindings in this file";
  renderFiles(doc);
  renderWarnings([...(doc.warnings ?? []), ...(r.errors ?? []), ...(r.warnings ?? [])]);
  state.mmDirty = true;
  setView(state.view);
}

function renderHead(r, doc) {
  const m = r.meta;
  document.title = `${r.tree.label} · openEHR Project Explorer`;
  $("#concept").textContent = r.tree.label;
  $("#archetype-id").textContent = m.archetypeId ?? "";
  const kind = $("#kind");
  kind.textContent = KIND_LABEL[doc.kind] ?? "";
  kind.hidden = !KIND_LABEL[doc.kind];
  const lc = $("#lifecycle");
  lc.textContent = (m.lifecycle ?? "").replace(/_/g, " ");
  lc.hidden = !m.lifecycle;
  lc.dataset.state = (m.lifecycle ?? "").toLowerCase();
  const link = $("#source-link");
  if (state.source?.viewUrl) { link.href = state.source.viewUrl; link.hidden = false; link.innerHTML = sourceLabel(state.source); }
  else { link.hidden = true; }
  $("#author").textContent = [m.author?.name, m.author?.organisation].filter(Boolean).join(", ");
  $("#root-bindings").innerHTML = bindingsHtml(r.tree.bindings);
  $("#concept-desc").textContent = r.tree.description ?? "";
  $("#concept-comment").innerHTML = (r.tree.comment ? commentHtml(r.tree) : "") +
    (r.tree.annotations && Object.keys(r.tree.annotations).length ? `<div class="tree">${annotationsHtml(r.tree.annotations)}</div>` : "");

  const rows = [
    ["Purpose", m.purpose], ["Use", m.use], ["Misuse", m.misuse],
    ["Keywords", m.keywords?.length ? m.keywords.join(", ") : null],
    ["References", m.other?.references], ["Revision", m.other?.revision],
    ["Translations", m.translations?.length ? m.translations.map((t) => [t.language, t.author].filter(Boolean).join(": ")).join("; ") : null],
    ["Copyright", m.copyright], ["Licence", m.other?.licence],
  ].filter(([, val]) => val);
  $("#about-list").innerHTML = rows.map(([k, val]) => `<dt>${k}</dt><dd>${linkify(esc(val)).replace(/\n/g, "<br>")}</dd>`).join("");
  $("#about").hidden = !rows.length;

  const sel = $("#lang");
  const langs = r.languages ?? [];
  sel.innerHTML = langs.map((l) => `<option value="${esc(l)}"${l === r.language ? " selected" : ""}>${esc(l)}</option>`).join("");
  sel.disabled = langs.length < 2;
}

function sourceLabel(s) {
  if (s.host && s.owner) return `${hostIcon(s.host, 14)} ${esc(`${s.owner}/${s.repo}@${s.ref}`)}`;
  return "source";
}

/** For templates: the files that were loaded, with links, and the archetypes that weren't found. */
function renderFiles(doc) {
  const box = $("#files");
  const files = doc.files ?? [];
  const missing = doc.unresolved ?? [];
  box.hidden = !(files.length > 1 || missing.length);
  if (box.hidden) return;
  const opt = doc.kind === "opt" || doc.kind === "wt";
  box.querySelector("summary").textContent = `Files used (${files.length})${missing.length ? ` · ${missing.length} ${opt ? "archetype sources" : ""} not found`.replace("  ", " ") : ""}`;
  const li = files.map((f) => {
    const viewer = f.url && /\.adls?$/i.test(f.name) ? ` · <a href="?url=${encodeURIComponent(f.url)}">view</a>` : "";
    const name = f.url ? `<a href="${esc(f.url)}" target="_blank" rel="noopener">${esc(f.name)}</a>` : esc(f.name);
    return `<li>${name} <span class="muted">${esc(f.source === "root" ? "template" : f.repoLabel)}</span>${viewer}</li>`;
  });
  // An OPT or Web Template already contains its archetypes: their sources only add slot names.
  const optional = doc.kind === "opt" || doc.kind === "wt";
  const why = optional ? "source not found (only used to name filled slots)" : "not found in the repository or the CKM mirror";
  const miss = missing.map((id) => `<li class="missing${optional ? " optional" : ""}">${esc(id)} <span class="muted">${why}</span></li>`);
  box.querySelector("ul").innerHTML = [...li, ...miss].join("");
  if (missing.length && !optional) box.open = true;
}

function renderWarnings(items) {
  const box = $("#warnings");
  box.hidden = !items.length;
  box.querySelector("ul").innerHTML = items.map((w) => `<li>${esc(typeof w === "string" ? w : JSON.stringify(w))}</li>`).join("");
}

// ---------- Tree ----------

const DT_FAMILY = (t) =>
  /CODED|ORDINAL|SCALE|CODE_PHRASE|BOOLEAN/.test(t) ? "coded" :
  /QUANTITY|COUNT|PROPORTION|DURATION/.test(t) ? "quantity" :
  /DATE|TIME/.test(t) ? "time" :
  /TEXT|PARSABLE/.test(t) ? "text" : "other";

/** The code shown before a coded value's text when Technical is on: at0004, 433, SNOMED-CT::123 … */
const codeOf = (c) => String(c.code).replace(/^local::/, "");

const dtLabel = (t) => t.replace(/^DV_/, "").replace(/_/g, " ").toLowerCase().replace(/^./, (c) => c.toUpperCase());

// Laid out like wt2xt's AsciiDoc/HTML output: each entry-level archetype is a section
// (heading, archetype id, description) followed by a Data item | Description | Allowed
// values table; clusters and RM attribute groups are full-width heading rows in that table.

const SECTION_RM = /^(COMPOSITION|SECTION|OBSERVATION|EVALUATION|INSTRUCTION|ACTION|ADMIN_ENTRY|GENERIC_ENTRY)$/;
const rmOf = (n) => n.rmType ?? /^openEHR-EHR-([A-Z_]+)\./.exec(n.archetypeId ?? "")?.[1] ?? "";
const isSection = (n) => (!!n.archetypeId && SECTION_RM.test(rmOf(n))) ||
  (!!n.slotGroup && (n.children ?? []).some((c) => !!c.archetypeId && SECTION_RM.test(rmOf(c))));

/** A slot heading's lozenge: the slot, and how many archetypes fill it. */
const slotLozenge = (n) => `<span class="dt" data-family="slot" title="Slot ${esc(n.nodeId ?? "")} · allows ${esc((n.slotGroup?.includes ?? []).join(", "))}">Slot · ${n.slotGroup.count} alternatives</span>`;
// "*" is Ocean Template Designer's placeholder; "@ internal @" marks archetype-internal nodes.
const usefulDesc = (n) => n.description && !/^(\*|@ internal @)$/.test(n.description.trim()) && n.description !== n.label ? n.description : "";

const flags = (n) => [
  n.missing ? `<span class="flag missing">not found</span>` : "",
  n.hidden ? `<span class="flag">hidden on form</span>` : "",
].join("");

function renderTree(tree) {
  const host = $("#tree");
  host.innerHTML = "";
  renderSection(host, tree, 2, true);
}

function renderSection(parent, n, level, isRoot = false) {
  let body = parent;
  if (!isRoot) {
    const det = document.createElement("details");
    det.className = "section";
    det.open = true;
    const h = Math.min(level, 6);
    det.innerHTML = `<summary><h${h} class="sec-title"><span class="name">${esc(n.label)}</span>` +
      `${n.occurrences ? ` <span class="occ">[${esc(n.occurrences)}]</span>` : ""}${n.slotGroup ? ` ${slotLozenge(n)}` : ""}${flags(n)}</h${h}></summary>` +
      `${n.slotGroup ? "" : `<p class="sec-id"><code>${esc(rmOf(n))}: <em>${esc(n.archetypeId)}</em></code>`}` +
      `${n.renamedFrom ? ` <span class="muted">archetype name: ${esc(n.renamedFrom)}</span>` : ""}${n.slotGroup ? "" : "</p>"}` +
      `${bindingsHtml(n.bindings)}` +
      `${usefulDesc(n) ? `<p class="sec-desc">${esc(usefulDesc(n))}</p>` : ""}${n.comment ? `<div class="sec-desc">${commentHtml(n)}</div>` : ""}` +
      `${pathHtml(n, "p")}`;
    parent.appendChild(det);
    body = det;
  }
  let tbody = null;
  const rows = () => {
    if (!tbody) {
      const wrap = document.createElement("div");
      wrap.className = "table-wrap";
      wrap.innerHTML = `<table class="items"><colgroup><col class="c-item"><col class="c-desc"><col class="c-vals"></colgroup>` +
        `<thead><tr><th>Data item</th><th class="c-desc">Description</th><th>Allowed values</th></tr></thead><tbody></tbody></table>`;
      body.appendChild(wrap);
      tbody = wrap.querySelector("tbody");
    }
    return tbody;
  };
  const walk = (c, depth) => {
    if (isSection(c)) { tbody = null; renderSection(body, c, level + 1); return; }
    if (c.children?.length) {
      rows().appendChild(headerRow(c, depth));
      for (const x of c.children) walk(x, depth + 1);
    } else {
      rows().appendChild(dataRow(c, depth));
    }
  };
  for (const c of n.children ?? []) walk(c, 0);
}

/** The path shown for a node: AQL, or the web template (FLAT) path. */
const pathOf = (n) => (state.pathStyle === "wt" ? n.wtPath ?? n.path : n.path);

/** Long code lists show this many values until "Show all" is clicked. */
const CODES_SHOWN = 7;

/** A node's path with a copy button. */
const pathHtml = (n, tag = "div") => {
  const p = pathOf(n);
  return p ? `<${tag} class="path"><code>${esc(p)}</code><button type="button" class="copy-path" title="Copy path" aria-label="Copy path">⧉</button></${tag}>` : "";
};

/** A node's annotations (key: value), as a labelled list. */
const annotationsHtml = (ann) =>
  `<p class="vgroup"><span class="vlabel">Annotations:</span></p><ul class="vlist annotations">${Object.entries(ann)
    .map(([k, val]) => `<li><span class="akey">${esc(k)}:</span> ${linkify(esc(typeof val === "string" ? val : JSON.stringify(val)))}</li>`)
    .join("")}</ul>`;

/** A node comment, marked as such (wt2xt prints it as *comment*: under the description). */
const commentHtml = (n) => (n.comment ? `<div class="node-comment"><span class="clabel">Comment</span>${esc(n.comment)}</div>` : "");

/** Term bindings (SNOMED CT, LOINC …) as linked chips; hidden with the Bindings checkbox. */
const bindingsHtml = (list, cls = "bindings") =>
  list?.length
    ? `<div class="${cls}">${list.map((b) => b.url
      ? `<a class="bind" href="${esc(b.url)}" target="_blank" rel="noopener" title="${esc(b.title)}">${esc(b.label)}</a>`
      : `<span class="bind" title="${esc(b.title)}">${esc(b.label)}</span>`).join("")}</div>`
    : "";

/** Short marker for a terminology: SCT for SNOMED CT, otherwise its name. */
const termAbbr = (t) => (/^SNOMED/i.test(t) ? "SCT" : t || "code");

/**
 * A coded value's bindings: a small marker naming the terminology, which shows the
 * linked codes when clicked (they are hidden until then).
 */
const valueBindingsHtml = (list) => {
  if (!list?.length) return "";
  const abbr = [...new Set(list.map((b) => termAbbr(b.terminology)))].join(" · ");
  return `<span class="vbind"><button type="button" class="vbind-btn" aria-expanded="false" title="Show the binding: ${esc(list.map((b) => b.label).join(", "))}">${esc(abbr)}</button>` +
    `${bindingsHtml(list, "bindings inline vbind-list")}</span>`;
};

/** How many bindings a tree has, on nodes and on coded values. */
const countBindings = (n) => (n.bindings?.length ?? 0) +
  (n.dataTypes ?? []).reduce((a, d) => a + (d.codes ?? []).reduce((b, c) => b + (c.bindings?.length ?? 0), 0), 0) +
  (n.children ?? []).reduce((a, c) => a + countBindings(c), 0);

/** A value that may be a term (`openehr::125::Pressure`): its code shows only with Technical. */
const termHtml = (x) => {
  const { code, text } = splitTerm(x);
  return `${code ? `<span class="ccode">${esc(code)}</span>` : ""}${esc(text)}`;
};

/** One allowed-values detail: a labelled list ("Valid units:" + items) or a plain note. */
const detailHtml = (d) =>
  typeof d === "string"
    ? `<p class="vnote">${esc(d)}</p>`
    : d.items.length === 1 && d.items[0].length < 40
      ? `<p class="vgroup"><span class="vlabel">${esc(d.label)}:</span> ${termHtml(d.items[0])}</p>`
      : `<p class="vgroup"><span class="vlabel">${esc(d.label)}:</span></p><ul class="vlist">${d.items.map((x) => `<li>${termHtml(x)}</li>`).join("")}</ul>`;

const indent = (depth) => `style="padding-left:${10 + depth * 16}px"`;

/** Clusters get a lozenge like a data type. */
const CLUSTER_LOZENGE = `<span class="dt" data-family="cluster" title="CLUSTER">Cluster</span>`;

function headerRow(n, depth) {
  const tr = document.createElement("tr");
  tr.className = `hrow${n.group ? " grp" : ""}${n.slotGroup ? " slotgrp" : ""}${n.hidden ? " is-hidden" : ""}`;
  tr.dataset.depth = depth;
  const kind = n.group || n.slotGroup ? "" : (rmOf(n) || "").replace(/_/g, " ").toLowerCase();
  tr.innerHTML = `<td colspan="3" ${indent(depth)}><span class="twisty"></span><span class="name">${esc(n.label)}</span>` +
    `${n.occurrences && !n.group ? ` <span class="occ">[${esc(n.occurrences)}]</span>` : ""}` +
    `${n.slotGroup ? ` ${slotLozenge(n)}` : kind === "cluster" ? ` ${CLUSTER_LOZENGE}` : kind ? ` <span class="rm">${esc(kind)}</span>` : ""}` +
    `${n.archetypeId ? ` <span class="arch">${esc(n.archetypeId)}</span>` : ""}${flags(n)}` +
    `${bindingsHtml(n.bindings)}` +
    `${!n.group && usefulDesc(n) ? `<div class="hdesc">${esc(usefulDesc(n))}</div>` : ""}` +
    `${!n.group && n.comment ? `<div class="hdesc">${commentHtml(n)}</div>` : ""}` +
    `${!n.group ? pathHtml(n) : ""}</td>`;
  return tr;
}

function dataRow(n, depth) {
  const tr = document.createElement("tr");
  tr.className = `drow${n.hidden ? " is-hidden" : ""}${n.missing ? " is-missing" : ""}${n.context ? " is-context" : ""}`;
  tr.dataset.depth = depth;

  const item = [
    `<span class="name">${esc(n.label)}</span>${n.occurrences ? ` <span class="occ">${esc(n.occurrences)}</span>` : ""}`,
    `<div class="types">${(n.dataTypes ?? []).map((d) => `<span class="dt" data-family="${DT_FAMILY(d.type)}" title="${esc(d.type)}">${esc(dtLabel(d.type))}</span>`).join("")}` +
      `${n.slot ? `<span class="dt" data-family="slot">Slot · ${esc((n.rmType ?? "").toLowerCase().replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase()))}</span>` : ""}` +
      `${n.ism ? `<span class="dt" data-family="time" title="ISM state">${esc(n.ism.state ?? "?")}${n.ism.transition ? ` · ${esc(n.ism.transition)}` : ""}</span>` : ""}` +
      `${!n.dataTypes?.length && !n.slot && !n.ism && n.rmType === "CLUSTER" ? CLUSTER_LOZENGE : ""}` +
      `${!n.dataTypes?.length && !n.slot && !n.ism && n.rmType && n.rmType !== "CLUSTER" ? `<span class="rm">${esc(n.rmType.toLowerCase().replace(/_/g, " "))}</span>` : ""}` +
      `${n.archetypeId ? `<span class="arch">${esc(n.archetypeId)}</span>` : ""}${flags(n)}</div>`,
    bindingsHtml(n.bindings),
    pathHtml(n),
  ].join("");

  const desc = [];
  if (usefulDesc(n)) desc.push(`<p>${esc(usefulDesc(n))}</p>`);
  if (n.comment) desc.push(commentHtml(n));
  if (n.renamedFrom) desc.push(`<p class="muted">Archetype name: ${esc(n.renamedFrom)}</p>`);

  const vals = [];
  for (const d of n.dataTypes ?? []) {
    if (n.dataTypes.length > 1 && (d.codes.length || d.details.length)) vals.push(`<p class="vtype">${esc(dtLabel(d.type))}</p>`);
    if (d.codes.length) {
      const long = d.codes.length > CODES_SHOWN;
      vals.push(`<ul class="codes${long ? " clipped" : ""}">${d.codes.map((c, i) => {
        const cd = c.description && c.description !== c.text ? c.description : "";
        return `<li${cd ? ` title="${esc(cd)}"` : ""}${i >= CODES_SHOWN ? ' class="extra"' : ""}>${c.value !== undefined ? `<span class="ord">[${esc(c.value)}]</span> ` : ""}` +
          `${c.code ? `<span class="ccode">${esc(codeOf(c))}::</span>` : ""}${esc(c.text)}${valueBindingsHtml(c.bindings)}</li>`;
      }).join("")}${long ? `<li class="more">… ${d.codes.length - CODES_SHOWN} more</li>` : ""}</ul>` +
        (long ? `<button type="button" class="show-all" data-n="${d.codes.length}">Show all ${d.codes.length}</button>` : ""));
    }
    if (d.details.length) vals.push(d.details.map(detailHtml).join(""));
  }
  if (n.annotations && Object.keys(n.annotations).length) vals.push(annotationsHtml(n.annotations));
  if (n.slot) {
    const inc = n.slot.includes.length ? n.slot.includes : ["any"];
    vals.push(`<p class="vgroup"><span class="vlabel">Allowed archetypes:</span></p><ul class="vlist slots">${inc.map((i) => `<li><code>${esc(i)}</code></li>`).join("")}</ul>`);
    if (n.slot.excludes.length) vals.push(`<p class="vgroup"><span class="vlabel">Excluded archetypes:</span></p><ul class="vlist slots">${n.slot.excludes.map((i) => `<li><code>${esc(i)}</code></li>`).join("")}</ul>`);
  }

  tr.innerHTML = `<td class="c-item" ${indent(depth)}>${item}</td><td class="c-desc">${desc.join("")}</td><td class="c-vals">${vals.join("")}</td>`;
  return tr;
}

/** Fold or unfold the rows under a heading row (deeper rows up to the next row at its depth). */
function setRowOpen(hrow, open) {
  hrow.classList.toggle("closed", !open);
  const d = +hrow.dataset.depth;
  let r = hrow.nextElementSibling;
  const closedAbove = [];
  while (r && +r.dataset.depth > d) {
    const rd = +r.dataset.depth;
    while (closedAbove.length && closedAbove.at(-1) >= rd) closedAbove.pop();
    r.hidden = !open || closedAbove.length > 0;
    if (r.classList.contains("hrow") && r.classList.contains("closed")) closedAbove.push(rd);
    r = r.nextElementSibling;
  }
}

$("#tree").addEventListener("click", (e) => {
  const vb = e.target.closest?.(".vbind-btn");
  if (vb) {
    const open = vb.parentElement.classList.toggle("open");
    vb.setAttribute("aria-expanded", String(open));
    return;
  }
  const hrow = e.target.closest?.("tr.hrow");
  if (!hrow || e.target.closest("a, .copy-path, .show-all")) return;
  setRowOpen(hrow, hrow.classList.contains("closed"));
});

// ---------- Mind map ----------

let markmapModule;
async function renderMindmap() {
  if (!state.result) return;
  const svg = $("#mm-svg-el");
  try {
    markmapModule ??= await import(MARKMAP_URL);
  } catch {
    $("#mindmap").insertAdjacentHTML("afterbegin", `<p class="status error">Could not load the mind-map library from the CDN.</p>`);
    return;
  }
  const { Markmap, deriveOptions } = markmapModule;
  const data = toMindmapData(state.result.tree, {
    showValues: $("#mm-values").checked, showCodes: $("#show-paths").checked,
    showOccurrences: $("#mm-occ").checked, showTypes: $("#mm-types").checked, showArchetypeIds: $("#mm-arch").checked,
  });
  if (!state.mm) {
    svg.innerHTML = "";
    state.mm = Markmap.create(svg, deriveOptions({ initialExpandLevel: -1, spacingVertical: 6, paddingX: 10, duration: 300, maxWidth: 320, color: ["#9aa3ad"] }), data);
    if (!state.mmObserved) {
      new ResizeObserver(() => fitSoon()).observe($("#mindmap"));
      state.mmObserved = true;
    }
  } else {
    await state.mm.setData(data);
  }
  state.mmDirty = false;
  fitSoon();
}

// Markmap measures labels asynchronously; fitting straight away can place the map off-screen.
let fitTimer;
function fitSoon() {
  clearTimeout(fitTimer);
  fitTimer = setTimeout(() => {
    if (!state.mm || $("#mindmap").hidden) return;
    requestAnimationFrame(() => requestAnimationFrame(() => state.mm.fit()));
  }, 150);
}

/** Hover tooltip for mind-map labels and code-list rows (descriptions live in data-desc). */
function wireTooltip() {
  const host = $("#mindmap");
  const tip = $("#mm-tip");
  host.addEventListener("mousemove", (e) => {
    const el = e.target.closest?.("[data-desc]");
    if (!el || !host.contains(el)) { tip.hidden = true; return; }
    tip.textContent = el.dataset.desc;
    tip.hidden = false;
    const box = host.getBoundingClientRect();
    let x = e.clientX - box.left + 14, y = e.clientY - box.top + 16;
    const w = tip.offsetWidth, h = tip.offsetHeight;
    if (x + w > box.width - 8) {
      const left = e.clientX - box.left - w - 14;
      x = left >= 8 ? left : Math.max(8, box.width - w - 8);
    }
    if (y + h > box.height - 8) y = Math.max(8, e.clientY - box.top - h - 12);
    tip.style.transform = `translate(${x}px, ${y}px)`;
  });
  host.addEventListener("mouseleave", () => (tip.hidden = true));
}

function downloadSvg() {
  const live = $("#mm-svg-el");
  const svg = live.cloneNode(true);
  svg.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  const bbox = live.getBBox();
  svg.setAttribute("viewBox", `${bbox.x - 20} ${bbox.y - 20} ${bbox.width + 40} ${bbox.height + 40}`);
  // Carry the box/label styles into the file.
  const css = [...document.styleSheets].flatMap((s) => { try { return [...s.cssRules]; } catch { return []; } })
    .map((r) => r.cssText).filter((t) => /\.mm-/.test(t)).join("\n");
  svg.insertAdjacentHTML("afterbegin", `<style>${css}</style>`);
  const blob = new Blob([svg.outerHTML], { type: "image/svg+xml" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `${state.result.meta.archetypeId ?? "archetype"}.svg`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// ---------- Download the file set ----------

const PARENT_RE = /\bspeciali[sz]e\s+(openEHR-[A-Za-z0-9_]+-[A-Za-z0-9_]+\.[A-Za-z0-9_\-]+\.v[\w.\-]+)/;

/** Offered for templates that use archetypes, and for specialised archetypes. */
function renderDownload(doc) {
  const btn = $("#download-set");
  const isTemplate = ["t.json", "oet", "opt", "wt"].includes(doc.kind);
  const parent = !isTemplate && doc.kind === "archetype" ? PARENT_RE.exec(state.rootText ?? "")?.[1] : null;
  btn.hidden = !isTemplate && !parent;
  btn.disabled = false;
  btn.textContent = "Download files (.zip)";
  btn.title = isTemplate
    ? "The template and every archetype it uses (and their parents), as a zip"
    : `This archetype, the archetype it specialises (${parent}) and that one's parents, as a zip`;
}

async function downloadFileSet() {
  const btn = $("#download-set");
  const doc = state.doc;
  const src = state.source ?? {};
  btn.disabled = true;
  btn.textContent = "Collecting files…";
  try {
    let set = state.fileSet;
    if (!set && doc.files?.length && doc.files.every((f) => f.text != null)) {
      set = { files: doc.files, unresolved: doc.unresolved ?? [] };
    }
    if (!set) {
      const [core, T] = await Promise.all([import(CORE_URL), import("./template.js?v=2026-12-09.42")]);
      set = await T.collectFileSet(core, { src, text: state.rootText, localFiles: state.localFiles ?? [], onProgress: (m) => (btn.textContent = m) });
    }
    state.fileSet = set;
    btn.textContent = "Zipping…";
    const { makeZip } = await import("./zip.js?v=2026-12-09.42");
    const used = new Set();
    const entries = set.files.map((f) => {
      const folder = /\.adls?$/i.test(f.name) ? "archetypes" : "templates";
      let name = `${folder}/${f.name}`;
      for (let i = 2; used.has(name.toLowerCase()); i++) name = `${folder}/${f.name.replace(/(\.[^.]+)$/, `-${i}$1`)}`;
      used.add(name.toLowerCase());
      return { name, text: f.text, f };
    });
    const lines = [
      `Files for ${state.result?.tree?.label ?? src.path ?? "this file"}, collected by openEHR Project Explorer`,
      `https://freshehr.github.io/openehr-project-explorer/`,
      `on ${new Date().toISOString().slice(0, 10)}.`,
      "",
      ...entries.map((e) => `${e.name}  ←  ${e.f.source === "root" ? "opened file" : e.f.repoLabel}${e.f.url ? `  ${e.f.url}` : ""}`),
    ];
    if (set.unresolved?.length) lines.push("", "Not found in the repository or the openEHR CKM mirror:", ...set.unresolved.map((id) => `  ${id}`));
    const blob = await makeZip([...entries.map(({ name, text }) => ({ name, text })), { name: "FILES.txt", text: `${lines.join("\n")}\n` }]);
    const base = (src.path ?? "files").split("/").pop().replace(/\.(t\.json|oet|adls?|json)$/i, "");
    const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(blob), download: `${base}-files.zip` });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
    btn.textContent = `Downloaded ${entries.length} file${entries.length === 1 ? "" : "s"}${set.unresolved?.length ? ` · ${set.unresolved.length} not found` : ""}`;
  } catch (e) {
    console.error(e);
    btn.textContent = "Download failed";
    btn.title = e.message;
  } finally {
    btn.disabled = false;
    setTimeout(() => { if (!btn.disabled) btn.textContent = "Download files (.zip)"; }, 4000);
  }
}

// ---------- Source ----------

/** The original file, highlighted, with a picker when a template brought in other files. */
function renderSource() {
  const files = state.sources ?? [];
  const f = files[state.sourceIndex] ?? files[0];
  const sel = $("#src-file");
  sel.innerHTML = files.map((x, i) => `<option value="${i}"${i === state.sourceIndex ? " selected" : ""}>${esc(x.name)}${x.label ? ` (${esc(x.label)})` : ""}</option>`).join("");
  $("#src-file-box").hidden = files.length < 2;
  const link = $("#src-open");
  link.hidden = !f?.url;
  if (f?.url) link.href = f.url;
  if (!f) { $("#source").innerHTML = ""; return; }
  const lang = languageOf(f.name, f.text);
  const big = f.text.length > HIGHLIGHT_LIMIT;
  $("#source").innerHTML = (big ? `<p class="muted src-note">This file is large, so it is shown without colours.</p>` : "") +
    `<pre class="code lang-${lang}"><code>${highlight(f.text, lang)}</code></pre>`;
  state.sourceDirty = false;
}

// ---------- View switching & URL ----------

const VIEWS = ["tree", "mindmap", "source"];

function setView(view) {
  state.view = VIEWS.includes(view) ? view : "tree";
  for (const b of document.querySelectorAll("[role=tab]")) b.setAttribute("aria-selected", String(b.dataset.view === state.view));
  $("#tree").hidden = state.view !== "tree";
  $("#mindmap").hidden = state.view !== "mindmap";
  $(".tree-tools").hidden = state.view !== "tree";
  $(".mm-tools").hidden = state.view !== "mindmap";
  $("#source").hidden = state.view !== "source";
  $(".src-tools").hidden = state.view !== "source";
  $(".toolbar").classList.toggle("is-source", state.view === "source");
  if (state.view === "source" && state.sourceDirty) renderSource();
  if (state.view === "mindmap" && (state.mmDirty || !state.mm)) renderMindmap();
  else if (state.view === "mindmap") fitSoon();
  updateLocation();
}

function updateLocation() {
  const p = new URLSearchParams();
  const input = $("#url").value.trim();
  if (input && !state.source?.local) p.set("url", input);
  const langs = state.result?.languages ?? [];
  if (state.language && langs.length && state.language !== langs[0]) p.set("lang", state.language);
  if (state.view !== "tree") p.set("view", state.view);
  if ($("#show-paths").checked) p.set("technical", "1");
  if ($("#show-paths").checked && state.pathStyle === "wt") p.set("paths", "wt");
  if (!$("#show-bindings").checked) p.set("bindings", "0");
  if (!state.showGroups) p.set("groups", "0");
  const qs = p.toString();
  history.replaceState(null, "", qs ? `?${qs}` : location.pathname);
}

function showStatus(html, isError = false) {
  const s = $("#status");
  s.innerHTML = html;
  s.className = `status${isError ? " error" : ""}`;
  s.hidden = false;
  if (isError) { $("#result").hidden = true; $("#empty").hidden = true; }
}

// ---------- Helpers ----------

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}
function linkify(s) {
  return s.replace(/https?:\/\/[^\s<]+[^\s<.,;)]/g, (u) => `<a href="${u}" target="_blank" rel="noopener">${u}</a>`);
}

// ---------- Wiring ----------

$("#load-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const u = $("#url").value.trim();
  if (u) { state.language = null; loadFromUrl(u); }
});
$("#file").addEventListener("change", (e) => {
  const fl = e.target.files;
  if (fl?.length) { $("#url").value = ""; state.language = null; loadFromFiles(fl); }
});
for (const a of document.querySelectorAll("[data-example]")) {
  a.href = `?url=${encodeURIComponent(a.dataset.example)}`;
  a.addEventListener("click", (e) => { e.preventDefault(); $("#url").value = a.dataset.example; state.language = null; loadFromUrl(a.dataset.example); });
}
for (const b of document.querySelectorAll("[role=tab]")) b.addEventListener("click", () => setView(b.dataset.view));
$("#lang").addEventListener("change", (e) => { state.language = e.target.value; render(); });
$("#show-desc").addEventListener("change", (e) => $("#tree").classList.toggle("no-desc", !e.target.checked));
$("#show-bindings").addEventListener("change", (e) => { $("#result").classList.toggle("no-bindings", !e.target.checked); updateLocation(); });
$("#show-paths").addEventListener("change", (e) => {
  $("#tree").classList.toggle("show-paths", e.target.checked);
  $("#path-style-box").hidden = !e.target.checked;
  state.mmDirty = true;
  if (state.view === "mindmap") renderMindmap();
  updateLocation();
});
$("#tree").addEventListener("click", async (e) => {
  const b = e.target.closest(".copy-path");
  if (!b) return;
  e.preventDefault(); e.stopPropagation();
  const text = b.previousElementSibling.textContent;
  let ok = false;
  try { await navigator.clipboard.writeText(text); ok = true; }
  catch {
    // Older browsers, or no clipboard permission: copy through a hidden text box.
    const t = Object.assign(document.createElement("textarea"), { value: text });
    t.style.cssText = "position:fixed;opacity:0";
    document.body.append(t); t.select();
    ok = document.execCommand("copy"); t.remove();
  }
  b.textContent = ok ? "✓" : "!"; b.classList.toggle("done", ok);
  setTimeout(() => { b.textContent = "⧉"; b.classList.remove("done"); }, 1200);
});
$("#tree").addEventListener("click", (e) => {
  const b = e.target.closest(".show-all");
  if (!b) return;
  e.preventDefault();
  const ul = b.previousElementSibling;
  const open = ul.classList.toggle("clipped") === false;
  b.textContent = open ? "Show fewer" : `Show all ${b.dataset.n}`;
});
$("#path-style").addEventListener("change", (e) => { state.pathStyle = e.target.value; render(); updateLocation(); });
$("#show-ctx").addEventListener("change", (e) => { state.showContext = e.target.checked; render(); });
$("#show-groups").addEventListener("change", (e) => { state.showGroups = e.target.checked; render(); updateLocation(); });
$("#expand-all").addEventListener("click", () => {
  document.querySelectorAll("#tree details").forEach((d) => (d.open = true));
  document.querySelectorAll("#tree tr.hrow").forEach((r) => setRowOpen(r, true));
});
// Collapse folds every heading row to its top level; sections stay open so their tables show.
$("#collapse-all").addEventListener("click", () => {
  document.querySelectorAll("#tree tr.hrow").forEach((r) => r.classList.add("closed"));
  document.querySelectorAll("#tree tr.hrow[data-depth='0']").forEach((r) => setRowOpen(r, false));
});
$("#mm-fit").addEventListener("click", () => fitSoon());
for (const id of ["#mm-values", "#mm-occ", "#mm-types", "#mm-arch"]) $(id).addEventListener("change", () => renderMindmap());
$("#mm-svg").addEventListener("click", downloadSvg);
$("#mm-copy").addEventListener("click", async (e) => {
  await navigator.clipboard.writeText(toMarkdown(state.result.tree, state.result.meta));
  const b = e.currentTarget; const t = b.textContent; b.textContent = "Copied"; setTimeout(() => (b.textContent = t), 1200);
});
wireTooltip();
$("#download-set").addEventListener("click", downloadFileSet);
$("#src-file").addEventListener("change", (e) => { state.sourceIndex = Number(e.target.value); renderSource(); });
$("#src-wrap").addEventListener("change", (e) => $("#source").classList.toggle("wrap", e.target.checked));
$("#src-copy").addEventListener("click", async (e) => {
  const f = state.sources?.[state.sourceIndex];
  if (!f) return;
  const b = e.currentTarget;
  try { await navigator.clipboard.writeText(f.text); b.textContent = "Copied"; }
  catch { b.textContent = "Copy failed"; }
  setTimeout(() => (b.textContent = "Copy"), 1200);
});

// Initial load from the query string.
const params = new URLSearchParams(location.search);
state.language = params.get("lang");
state.view = VIEWS.includes(params.get("view")) ? params.get("view") : "tree";
if (params.get("technical") === "1" || params.get("paths")) { $("#show-paths").checked = true; $("#tree").classList.add("show-paths"); $("#path-style-box").hidden = false; }
state.pathStyle = params.get("paths") === "wt" ? "wt" : "aql";
state.showGroups = params.get("groups") !== "0";
$("#show-groups").checked = state.showGroups;
if (params.get("bindings") === "0") { $("#show-bindings").checked = false; $("#result").classList.add("no-bindings"); }
$("#path-style").value = state.pathStyle;
const initial = params.get("url");
if (initial) { $("#url").value = initial; loadFromUrl(initial); }
