import * as lib from "./vendor/ehrtslib-0.21.0-parser.min.js";
import { analyse, resolveSourceUrl, toMindmapData, toMarkdown } from "./model.js";

const MARKMAP_URL = "https://cdn.jsdelivr.net/npm/markmap-view@0.18.13/+esm";

const $ = (sel) => document.querySelector(sel);
const state = { text: null, source: null, language: null, view: "tree", result: null, mm: null };

// ---------- Loading ----------

async function loadFromUrl(input) {
  const src = resolveSourceUrl(input);
  state.source = src;
  showStatus(`Loading ${src.path ?? input} …`);
  let res;
  try {
    res = await fetch(src.fetchUrl, { cache: "no-cache" });
  } catch (e) {
    return showStatus(`Could not fetch the file. The site may not allow browsers to read it (CORS), or the link is wrong.<br><small>${esc(src.fetchUrl)}</small>`, true);
  }
  if (!res.ok) {
    return showStatus(`The server answered ${res.status}${res.statusText ? ` ${esc(res.statusText)}` : ""}${res.status === 404 ? " (not found)" : ""}. Check the link, branch name and that the repository is public.<br><small>${esc(src.fetchUrl)}</small>`, true);
  }
  render(await res.text());
}

function loadFromFile(file) {
  state.source = { viewUrl: null, path: file.name, local: true };
  file.text().then(render);
}

function render(text) {
  state.text = text;
  let result;
  try {
    result = analyse(lib, text, state.language);
  } catch (e) {
    console.error(e);
    return showStatus(`The file could not be read as an archetype: ${esc(e.message)}`, true);
  }
  if (!result.tree) {
    return showStatus(`The parser reported errors:<ul>${result.errors.map((x) => `<li>${esc(typeof x === "string" ? x : JSON.stringify(x))}</li>`).join("")}</ul>`, true);
  }
  state.result = result;
  state.language = result.language;
  $("#empty").hidden = true;
  $("#status").hidden = true;
  $("#result").hidden = false;
  renderHead(result);
  renderTree(result.tree);
  renderWarnings(result);
  state.mmDirty = true;
  setView(state.view);
  updateLocation();
}

// ---------- Header ----------

function renderHead(r) {
  const m = r.meta;
  document.title = `${r.tree.label} · Archetype viewer`;
  $("#concept").textContent = r.tree.label;
  $("#archetype-id").textContent = m.archetypeId ?? "";
  const lc = $("#lifecycle");
  lc.textContent = (m.lifecycle ?? "").replace(/_/g, " ");
  lc.hidden = !m.lifecycle;
  lc.dataset.state = m.lifecycle ?? "";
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
  sel.innerHTML = r.languages.map((l) => `<option value="${esc(l)}"${l === r.language ? " selected" : ""}>${esc(l)}</option>`).join("");
  sel.disabled = r.languages.length < 2;
}

function sourceLabel(s) {
  if (s.host && s.owner) return `${s.host === "github" ? "GitHub" : "Codeberg"} · ${s.owner}/${s.repo}@${s.ref}`;
  return "source";
}

function renderWarnings(r) {
  const box = $("#warnings");
  const items = [...(r.errors ?? []), ...(r.warnings ?? [])];
  box.hidden = !items.length;
  box.querySelector("ul").innerHTML = items.map((w) => `<li>${esc(typeof w === "string" ? w : JSON.stringify(w))}</li>`).join("");
}

// ---------- Tree ----------

const DT_FAMILY = (t) =>
  /CODED|ORDINAL|SCALE|CODE_PHRASE|BOOLEAN/.test(t) ? "coded" :
  /QUANTITY|COUNT|PROPORTION|DURATION/.test(t) ? "quantity" :
  /DATE|TIME/.test(t) ? "time" :
  /TEXT|PARSABLE/.test(t) ? "text" : "other";

const dtLabel = (t) => t.replace(/^DV_/, "").replace(/_/g, " ").toLowerCase();

function renderTree(tree) {
  const host = $("#tree");
  host.innerHTML = "";
  const ul = document.createElement("ul");
  ul.className = "nodes root";
  for (const ch of tree.children) ul.appendChild(nodeEl(ch, 0));
  host.appendChild(ul);
}

function nodeEl(n, depth) {
  const li = document.createElement("li");
  li.className = n.group ? "group" : n.slot ? "node slot" : n.dataTypes?.length ? "node element" : "node container";

  const head = `
    <span class="name">${esc(n.label)}</span>
    ${n.occurrences && !n.group ? `<span class="occ" title="occurrences">${esc(n.occurrences)}</span>` : ""}
    ${(n.dataTypes ?? []).map((d) => `<span class="dt" data-family="${DT_FAMILY(d.type)}" title="${esc(d.type)}">${esc(dtLabel(d.type))}</span>`).join("")}
    ${n.slot ? `<span class="dt" data-family="slot">slot · ${esc((n.rmType ?? "").toLowerCase())}</span>` : ""}
    ${n.ism ? `<span class="dt" data-family="time" title="ISM state">${esc(n.ism.state ?? "?")}${n.ism.transition ? ` · ${esc(n.ism.transition)}` : ""}</span>` : ""}
    ${!n.group && !n.dataTypes?.length && !n.slot && !n.ism && n.rmType ? `<span class="rm">${esc(n.rmType.toLowerCase().replace(/_/g, " "))}</span>` : ""}
  `;

  const body = [];
  if (n.description && n.description !== "@ internal @" && n.description !== n.label) body.push(`<p class="desc">${esc(n.description)}</p>`);
  if (n.comment) body.push(`<p class="desc comment">${esc(n.comment)}</p>`);
  for (const d of n.dataTypes ?? []) {
    if (d.details.length) body.push(`<p class="constraint"><span class="k">${esc(dtLabel(d.type))}</span> ${d.details.map(esc).join(" · ")}</p>`);
    if (d.codes.length) {
      body.push(`<ol class="codes">${d.codes.map((c) => `<li${c.description && c.description !== c.text ? ` title="${esc(c.description)}"` : ""}>${c.value !== undefined ? `<b>${esc(c.value)}</b> ` : ""}${esc(c.text)}${c.description && c.description !== c.text ? `<span class="cdesc"> — ${esc(c.description)}</span>` : ""}</li>`).join("")}</ol>`);
    }
  }
  if (n.slot) {
    const inc = n.slot.includes.length ? n.slot.includes : ["any"];
    body.push(`<p class="constraint"><span class="k">allows</span> ${inc.map((i) => `<code>${esc(i)}</code>`).join(" ")}</p>`);
    if (n.slot.excludes.length) body.push(`<p class="constraint"><span class="k">excludes</span> ${n.slot.excludes.map((i) => `<code>${esc(i)}</code>`).join(" ")}</p>`);
  }
  if (!n.group && n.path) body.push(`<p class="path"><code>${esc(n.path)}</code></p>`);

  if (n.children?.length) {
    const det = document.createElement("details");
    det.open = true;
    det.innerHTML = `<summary>${head}</summary>${body.join("")}`;
    const ul = document.createElement("ul");
    ul.className = "nodes";
    for (const ch of n.children) ul.appendChild(nodeEl(ch, depth + 1));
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
  } catch (e) {
    $("#mindmap").insertAdjacentHTML("afterbegin", `<p class="status error">Could not load the mind-map library from the CDN.</p>`);
    return;
  }
  const { Markmap, deriveOptions } = markmapModule;
  const data = toMindmapData(state.result.tree, { showValues: $("#mm-values").checked });
  if (!state.mm) {
    state.mm = Markmap.create(svg, deriveOptions({ initialExpandLevel: -1, spacingVertical: 6, paddingX: 10, duration: 300, maxWidth: 320 }), data);
    // Refit whenever the panel changes size (window resize, first reveal).
    new ResizeObserver(() => fitSoon()).observe($("#mindmap"));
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

function downloadSvg() {
  const svg = $("#mm-svg-el").cloneNode(true);
  svg.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  const bbox = $("#mm-svg-el").getBBox();
  svg.setAttribute("viewBox", `${bbox.x - 20} ${bbox.y - 20} ${bbox.width + 40} ${bbox.height + 40}`);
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
  if (state.result && state.language && state.language !== state.result.languages[0]) p.set("lang", state.language);
  if (state.view !== "tree") p.set("view", state.view);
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
  const f = e.target.files?.[0];
  if (f) { $("#url").value = ""; state.language = null; loadFromFile(f); }
});
for (const a of document.querySelectorAll("[data-example]")) {
  a.href = `?url=${encodeURIComponent(a.dataset.example)}`;
  a.addEventListener("click", (e) => { e.preventDefault(); $("#url").value = a.dataset.example; loadFromUrl(a.dataset.example); });
}
for (const b of document.querySelectorAll("[role=tab]")) b.addEventListener("click", () => setView(b.dataset.view));
$("#lang").addEventListener("change", (e) => { state.language = e.target.value; render(state.text); });
$("#show-desc").addEventListener("change", (e) => $("#tree").classList.toggle("no-desc", !e.target.checked));
$("#show-paths").addEventListener("change", (e) => $("#tree").classList.toggle("show-paths", e.target.checked));
$("#expand-all").addEventListener("click", () => document.querySelectorAll("#tree details").forEach((d) => (d.open = true)));
$("#collapse-all").addEventListener("click", () => document.querySelectorAll("#tree details").forEach((d) => (d.open = false)));
$("#mm-fit").addEventListener("click", () => fitSoon());
$("#mm-values").addEventListener("change", () => renderMindmap());
$("#mm-svg").addEventListener("click", downloadSvg);
$("#mm-copy").addEventListener("click", async (e) => {
  await navigator.clipboard.writeText(toMarkdown(state.result.tree, state.result.meta));
  const b = e.currentTarget; const t = b.textContent; b.textContent = "Copied"; setTimeout(() => (b.textContent = t), 1200);
});

// Initial load from the query string.
const params = new URLSearchParams(location.search);
state.language = params.get("lang");
state.view = params.get("view") === "mindmap" ? "mindmap" : "tree";
const initial = params.get("url");
if (initial) { $("#url").value = initial; loadFromUrl(initial); }
