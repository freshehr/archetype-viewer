import * as lib from "./vendor/ehrtslib-0.21.0-parser.min.js";
import { analyse, resolveSourceUrl, toMindmapData, toMarkdown } from "./model.js";
import { templateKind } from "./template.js";

const MARKMAP_URL = "https://cdn.jsdelivr.net/npm/markmap-view@0.18.13/+esm";
// The full ehrtslib bundle (template flattening, Web Template) is only loaded for templates.
const CORE_URL = "./vendor/ehrtslib-0.21.0-core.min.js";

const KIND_LABEL = { "t.json": "Template · Archetype Designer", oet: "Template · OET", opt: "Operational template" };

const $ = (sel) => document.querySelector(sel);
const state = { source: null, language: null, view: "tree", doc: null, result: null, mm: null, showContext: false };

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
      const [core, T] = await Promise.all([import(CORE_URL), import("./template.js")]);
      doc = await T.loadTemplate(core, { src, text, localFiles, onProgress: (m) => showStatus(esc(m)) });
    } else {
      doc = archetypeDoc(text);
    }
  } catch (e) {
    console.error(e);
    return showStatus(`The file could not be read: ${esc(e.message)}`, true);
  }
  state.doc = doc;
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
  if (!r.tree) {
    return showStatus(`The parser reported errors:<ul>${(r.errors ?? []).map((x) => `<li>${esc(typeof x === "string" ? x : JSON.stringify(x))}</li>`).join("")}</ul>`, true);
  }
  state.result = r;
  state.language = r.language;
  $("#empty").hidden = true;
  $("#status").hidden = true;
  $("#result").hidden = false;
  $("#ctx-toggle").hidden = !(doc.kind === "t.json" || doc.kind === "opt");
  renderHead(r, doc);
  renderTree(r.tree);
  renderFiles(doc);
  renderWarnings([...(doc.warnings ?? []), ...(r.errors ?? []), ...(r.warnings ?? [])]);
  state.mmDirty = true;
  setView(state.view);
}

function renderHead(r, doc) {
  const m = r.meta;
  document.title = `${r.tree.label} · Archetype viewer`;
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
  if (state.source?.viewUrl) { link.href = state.source.viewUrl; link.hidden = false; link.textContent = sourceLabel(state.source); }
  else { link.hidden = true; }
  $("#author").textContent = [m.author?.name, m.author?.organisation].filter(Boolean).join(", ");
  $("#concept-desc").textContent = r.tree.description ?? "";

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
  if (s.host && s.owner) return `${s.host === "github" ? "GitHub" : "Codeberg"} · ${s.owner}/${s.repo}@${s.ref}`;
  return "source";
}

/** For templates: the files that were loaded, with links, and the archetypes that weren't found. */
function renderFiles(doc) {
  const box = $("#files");
  const files = doc.files ?? [];
  const missing = doc.unresolved ?? [];
  box.hidden = !(files.length > 1 || missing.length);
  if (box.hidden) return;
  box.querySelector("summary").textContent = `Files used (${files.length})${missing.length ? ` · ${missing.length} not found` : ""}`;
  const li = files.map((f) => {
    const viewer = f.url && /\.adls?$/i.test(f.name) ? ` · <a href="?url=${encodeURIComponent(f.url)}">view</a>` : "";
    const name = f.url ? `<a href="${esc(f.url)}" target="_blank" rel="noopener">${esc(f.name)}</a>` : esc(f.name);
    return `<li>${name} <span class="muted">${esc(f.source === "root" ? "template" : f.repoLabel)}</span>${viewer}</li>`;
  });
  const miss = missing.map((id) => `<li class="missing">${esc(id)} <span class="muted">not found in the repository or the CKM mirror</span></li>`);
  box.querySelector("ul").innerHTML = [...li, ...miss].join("");
  if (missing.length) box.open = true;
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

/** The code shown before a coded value's text when Paths is on: at0004, 433, SNOMED-CT::123 … */
const codeOf = (c) => String(c.code).replace(/^(openehr|local)::/, "");

const dtLabel = (t) => t.replace(/^DV_/, "").replace(/_/g, " ").toLowerCase();

function renderTree(tree) {
  const host = $("#tree");
  host.innerHTML = "";
  const ul = document.createElement("ul");
  ul.className = "nodes root";
  for (const ch of tree.children) ul.appendChild(nodeEl(ch));
  host.appendChild(ul);
}

function nodeEl(n) {
  const li = document.createElement("li");
  li.className = [
    n.group ? "group" : n.slot ? "node slot" : n.dataTypes?.length ? "node element" : "node container",
    n.hidden ? "is-hidden" : "", n.missing ? "is-missing" : "", n.context ? "is-context" : "",
  ].join(" ");

  const head = `
    <span class="name">${esc(n.label)}</span>
    ${n.occurrences && !n.group ? `<span class="occ" title="occurrences">${esc(n.occurrences)}</span>` : ""}
    ${(n.dataTypes ?? []).map((d) => `<span class="dt" data-family="${DT_FAMILY(d.type)}" title="${esc(d.type)}">${esc(dtLabel(d.type))}</span>`).join("")}
    ${n.slot ? `<span class="dt" data-family="slot">slot · ${esc((n.rmType ?? "").toLowerCase())}</span>` : ""}
    ${n.ism ? `<span class="dt" data-family="time" title="ISM state">${esc(n.ism.state ?? "?")}${n.ism.transition ? ` · ${esc(n.ism.transition)}` : ""}</span>` : ""}
    ${n.archetypeId ? `<span class="arch" title="archetype">${esc(n.archetypeId)}</span>` : ""}
    ${n.missing ? `<span class="flag missing">not found</span>` : ""}
    ${n.hidden ? `<span class="flag">hidden on form</span>` : ""}
    ${!n.group && !n.dataTypes?.length && !n.slot && !n.ism && !n.archetypeId && !n.missing && n.rmType ? `<span class="rm">${esc(n.rmType.toLowerCase().replace(/_/g, " "))}</span>` : ""}
  `;

  const body = [];
  if (n.renamedFrom) body.push(`<p class="desc">Archetype name: ${esc(n.renamedFrom)}</p>`);
  if (n.description && n.description !== "@ internal @" && n.description !== n.label) body.push(`<p class="desc">${esc(n.description)}</p>`);
  if (n.comment) body.push(`<p class="desc comment">${esc(n.comment)}</p>`);
  for (const d of n.dataTypes ?? []) {
    if (d.details.length) body.push(`<p class="constraint"><span class="k">${esc(dtLabel(d.type))}</span> ${d.details.map(esc).join(" · ")}</p>`);
    if (d.codes.length) {
      body.push(`<ol class="codes">${d.codes.map((c) => `<li${c.description && c.description !== c.text ? ` title="${esc(c.description)}"` : ""}>${c.value !== undefined ? `<b>${esc(c.value)}</b> ` : ""}${c.code ? `<span class="ccode">${esc(codeOf(c))}::</span>` : ""}${esc(c.text)}${c.description && c.description !== c.text ? `<span class="cdesc"> — ${esc(c.description)}</span>` : ""}</li>`).join("")}</ol>`);
    }
  }
  if (n.slot) {
    const inc = n.slot.includes.length ? n.slot.includes : ["any"];
    body.push(`<p class="constraint"><span class="k">allows</span> ${inc.map((i) => `<code>${esc(i)}</code>`).join(" ")}</p>`);
    if (n.slot.excludes.length) body.push(`<p class="constraint"><span class="k">excludes</span> ${n.slot.excludes.map((i) => `<code>${esc(i)}</code>`).join(" ")}</p>`);
  }
  for (const [k, val] of Object.entries(n.annotations ?? {})) {
    body.push(`<p class="constraint"><span class="k">${esc(k)}</span> ${esc(typeof val === "string" ? val : JSON.stringify(val))}</p>`);
  }
  if (!n.group && n.path) body.push(`<p class="path"><code>${esc(n.path)}</code></p>`);

  if (n.children?.length) {
    const det = document.createElement("details");
    det.open = true;
    det.innerHTML = `<summary>${head}</summary>${body.join("")}`;
    const ul = document.createElement("ul");
    ul.className = "nodes";
    for (const ch of n.children) ul.appendChild(nodeEl(ch));
    det.appendChild(ul);
    li.appendChild(det);
  } else {
    li.innerHTML = `<div class="leaf">${head}</div>${body.join("")}`;
  }
  return li;
}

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
  const data = toMindmapData(state.result.tree, { showValues: $("#mm-values").checked, showCodes: $("#show-paths").checked });
  if (!state.mm) {
    svg.innerHTML = "";
    state.mm = Markmap.create(svg, deriveOptions({ initialExpandLevel: -1, spacingVertical: 6, paddingX: 10, duration: 300, maxWidth: 320 }), data);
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

// ---------- View switching & URL ----------

function setView(view) {
  state.view = view === "mindmap" ? "mindmap" : "tree";
  for (const b of document.querySelectorAll("[role=tab]")) b.setAttribute("aria-selected", String(b.dataset.view === state.view));
  $("#tree").hidden = state.view !== "tree";
  $("#mindmap").hidden = state.view !== "mindmap";
  $(".tree-tools").hidden = state.view !== "tree";
  $(".mm-tools").hidden = state.view !== "mindmap";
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
  if ($("#show-paths").checked) p.set("paths", "1");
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
$("#show-paths").addEventListener("change", (e) => {
  $("#tree").classList.toggle("show-paths", e.target.checked);
  state.mmDirty = true;
  if (state.view === "mindmap") renderMindmap();
  updateLocation();
});
$("#show-ctx").addEventListener("change", (e) => { state.showContext = e.target.checked; render(); });
$("#expand-all").addEventListener("click", () => document.querySelectorAll("#tree details").forEach((d) => (d.open = true)));
$("#collapse-all").addEventListener("click", () => document.querySelectorAll("#tree details").forEach((d) => (d.open = false)));
$("#mm-fit").addEventListener("click", () => fitSoon());
$("#mm-values").addEventListener("change", () => renderMindmap());
$("#mm-svg").addEventListener("click", downloadSvg);
$("#mm-copy").addEventListener("click", async (e) => {
  await navigator.clipboard.writeText(toMarkdown(state.result.tree, state.result.meta));
  const b = e.currentTarget; const t = b.textContent; b.textContent = "Copied"; setTimeout(() => (b.textContent = t), 1200);
});
wireTooltip();

// Bookmarklet: opens the file page the user is on in this viewer (wherever it is hosted).
{
  const base = location.origin + location.pathname;
  const code = `(()=>{const u=location.href.split('#')[0];` +
    `if(!/\\.(adls?|oet|opt|json|xml)(\\?|$)/i.test(u)){alert('Open an archetype or template file on GitHub or Codeberg first.');return}` +
    `const v='${base}?url='+encodeURIComponent(u);window.open(v,'_blank')||(location.href=v)})()`;
  const a = $("#bookmarklet");
  a.href = `javascript:${encodeURIComponent(code)}`;
  a.addEventListener("click", (e) => { e.preventDefault(); alert("Drag this button to your bookmarks bar, then click it on a GitHub or Codeberg file page."); });
}

// Initial load from the query string.
const params = new URLSearchParams(location.search);
state.language = params.get("lang");
state.view = params.get("view") === "mindmap" ? "mindmap" : "tree";
if (params.get("paths") === "1") { $("#show-paths").checked = true; $("#tree").classList.add("show-paths"); }
const initial = params.get("url");
if (initial) { $("#url").value = initial; loadFromUrl(initial); }
