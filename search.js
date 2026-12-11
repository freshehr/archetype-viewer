// Finds public repositories tagged with any of a set of topics (by default
// `openehr-content` and `openehr-knowledge-resources`) on GitHub, GitLab and Codeberg, and
// lists the templates and archetypes in each one, with the root node's
// description and a link to view them in the viewer. Runs in the browser.

import { listRepoPaths, viewUrlFor, resolveSourceUrl } from "./template.js?v=2026-12-11.4";
import { summarise, fileGroup, fileFormat, rmTypeOf } from "./summary.js?v=2026-12-11.4";
import { HOST_LABEL, hostIcon } from "./hosts.js?v=2026-12-11.4";
import { SEARCH, parseRepoLink, fetchRepo, linkKey } from "./repos.js?v=2026-12-11.4";

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const CACHE_MS = 10 * 60 * 1000;
const TOPIC_RE = /^[a-z0-9][a-z0-9-]{0,49}$/;
const DEFAULT_TOPICS = ["openehr-content", "openehr-knowledge-resources"];
const HOSTS = ["github", "gitlab", "codeberg"];
// Descriptions are shown in the browser's language when a file has it.
const LANG = (navigator.language || "en").split("-")[0].toLowerCase();

const emptyRepos = () => Object.fromEntries(HOSTS.map((h) => [h, []]));
const state = { topics: DEFAULT_TOPICS, repos: emptyRepos(), status: {}, stale: {}, added: [] };

const topicLink = (host, topic) => ({
  github: `https://github.com/topics/${encodeURIComponent(topic)}`,
  gitlab: `https://gitlab.com/explore/projects/topics/${encodeURIComponent(topic)}`,
  codeberg: `https://codeberg.org/explore/repos?q=${encodeURIComponent(topic)}&topic=1`,
})[host];

// ---------- Session cache ----------

function cached(key) {
  try {
    const hit = JSON.parse(sessionStorage.getItem(key) ?? "null");
    if (hit && Date.now() - hit.t < CACHE_MS) return hit.data;
  } catch { /* storage unavailable */ }
  return undefined;
}
function store(key, data) {
  try { sessionStorage.setItem(key, JSON.stringify({ t: Date.now(), data })); } catch { /* quota */ }
}

// ---------- Repository search ----------


/** Repositories on `host` with any of the topics; a topic whose search fails is reported, the rest kept. */
async function searchHost(host) {
  const fn = SEARCH[host];
  const byId = new Map();
  const errors = [];
  for (const topic of state.topics) {
    const key = `oc-search:${host}:${topic}`;
    try {
      let repos = cached(key);
      if (!repos) { repos = await fn(topic); store(key, repos); }
      for (const r of repos) byId.set(`${r.owner}/${r.repo}`.toLowerCase(), r);
    } catch (e) {
      // Codeberg answers a throttled search with a 429 that carries no CORS header,
      // so the browser only sees a network error.
      errors.push(e instanceof TypeError
        ? (host === "codeberg" ? "Codeberg did not answer; it often limits API searches for a few minutes." : `Could not reach ${HOST_LABEL[host]}.`)
        : e.message);
    }
  }
  return { repos: [...byId.values()], error: errors[0], complete: !errors.length };
}

// ---------- Repositories added by link ----------


/** Adds the repository and opens its file list; returns an error message, if any. */
async function addRepo(text, { open = true } = {}) {
  const note = $("add-note");
  const link = parseRepoLink(text);
  if (!link) {
    note.textContent = `"${text}" is not a GitHub, GitLab or Codeberg repository link (e.g. https://github.com/owner/repo).`;
    note.className = "add-note err";
    return note.textContent;
  }
  note.textContent = `Reading ${link.owner}/${link.repo}…`;
  note.className = "add-note";
  try {
    const r = await fetchRepo(link);
    state.added = state.added.filter((a) => repoId(a) !== repoId(r));
    state.added.unshift(r);
    note.textContent = "";
    $("add-repo").value = "";
    render();
    syncUrl();
    if (open) {
      const el = $("results").querySelector(`.repo[data-id="${CSS.escape(repoId(r))}"]`);
      el?.querySelector("details[data-files]")?.setAttribute("open", "");
      el?.scrollIntoView({ block: "nearest" });
    }
  } catch (e) {
    note.textContent = e.message;
    note.className = "add-note err";
    return e.message;
  }
}

// The last complete answer per host and topic set, kept across visits so a
// throttled search still shows something (marked with its age).
const lastKey = (host) => `oc-last:${host}:${state.topics.join(",")}`;

async function load(host) {
  state.status[host] = "loading";
  state.stale[host] = undefined;
  renderStatus();
  const { repos, error, complete } = await searchHost(host);
  state.repos[host] = repos;
  state.status[host] = error ?? "ok";
  if (complete) {
    try { localStorage.setItem(lastKey(host), JSON.stringify({ t: Date.now(), data: repos })); } catch { /* storage unavailable */ }
  } else if (!repos.length) {
    let last;
    try { last = JSON.parse(localStorage.getItem(lastKey(host)) ?? "null"); } catch { /* storage unavailable */ }
    state.repos[host] = last?.data ?? [];
    state.stale[host] = last?.t;
    if (!state.repos[host].length) {
      // Nothing saved in this browser: use the repositories the index found.
      const ix = await indexReady;
      const fromIndex = (ix?.repos ?? []).filter((e) => e.host === host && e.listed === "topic"
        && e.topics.some((t) => state.topics.includes(t.toLowerCase())));
      if (fromIndex.length) {
        state.repos[host] = fromIndex;
        state.stale[host] = Date.parse(ix.built);
      }
    }
  }
  renderStatus();
  render();
}

// ---------- Prebuilt index ----------

// data/index.json, rebuilt nightly by tools/build-index.mjs: every template and
// archetype in the topic repositories (and data/extra-repos.txt) with its name,
// description, keywords and purpose, so lists and the file filter need no API calls.
// Each file is [path, name, description, keywords, purpose] (trailing blanks dropped).
const indexReady = fetch("data/index.json", { cache: "no-cache" })
  .then((res) => (res.ok ? res.json() : undefined))
  .catch(() => undefined)
  .then((ix) => {
    if (ix) {
      state.index = ix;
      state.indexById = new Map(ix.repos.map((e) => [repoId(e).toLowerCase(), e]));
    }
    return ix;
  });

/** The repository's files from the index, when the index covers its branch and folder. */
function indexed(r) {
  const e = state.indexById?.get(repoId(r).toLowerCase());
  if (!e || !r.ref || (r.pinned && r.ref !== e.ref)) return undefined;
  if (e.dir && !(r.dir && (r.dir === e.dir || r.dir.startsWith(`${e.dir}/`)))) return undefined;
  const files = r.dir ? e.files.filter((f) => f[0].startsWith(`${r.dir}/`)) : e.files;
  return { ...e, files };
}

/** Text the file filter matches for an indexed file (same fields as a row on screen, plus keywords and purpose). */
const indexHay = (f) => `${f[0]} ${baseName(f[0])} ${f[1] ?? ""} ${rmTypeOf(f[0]) ?? ""} ${fileFormat(f[0])} ${f[2] ?? ""} ${f[3] ?? ""} ${f[4] ?? ""}`.toLowerCase();

// ---------- Rendering: repositories ----------

function renderStatus() {
  $("source-status").innerHTML = HOSTS.map((h) => {
    const s = state.status[h];
    const n = state.repos[h].length;
    const count = `${n} ${n === 1 ? "repository" : "repositories"}`;
    if (s === "loading") return `<span>${hostIcon(h)} searching…</span>`;
    if (s === "ok") return `<span>${hostIcon(h)} ${count}</span>`;
    if (!s) return "";
    const shown = state.stale[h] ? ` Showing the ${count} found ${esc(relTime(new Date(state.stale[h]).toISOString()))}.`
      : n ? ` Showing ${count} from the topics that answered.` : "";
    return `<span class="err">${hostIcon(h)} ${esc(s)}${shown} <button class="ghost" data-retry="${h}">Retry</button></span>`;
  }).join("");
}

function renderTopicLinks() {
  $("topic-links").innerHTML = HOSTS.map((h) => `<span class="topic-host">${hostIcon(h)} <span>${state.topics.map((t) =>
    `<a href="${esc(topicLink(h, t))}" target="_blank" rel="noopener">#${esc(t)}</a>`).join(", ")}</span></span>`).join("");
}

function relTime(iso) {
  if (!iso) return "";
  const days = Math.floor((Date.now() - Date.parse(iso)) / 86400000);
  if (days < 1) return "today";
  if (days < 2) return "yesterday";
  if (days < 60) return `${days} days ago`;
  if (days < 730) return `${Math.round(days / 30)} months ago`;
  return `${Math.round(days / 365)} years ago`;
}

function matches(r, q) {
  if (!q) return true;
  const hay = `${r.owner}/${r.repo} ${r.description} ${r.topics.join(" ")}`.toLowerCase();
  return q.toLowerCase().split(/\s+/).filter(Boolean).every((w) => hay.includes(w));
}

const repoId = (r) => `${r.host}:${r.owner}/${r.repo}`;

function render() {
  const q = $("filter").value.trim();
  const host = $("host").value;
  const sort = $("sort").value;
  const addedIds = new Set(state.added.map(repoId));
  const found = HOSTS.flatMap((h) => state.repos[h]);
  const foundIds = new Set(found.map((r) => repoId(r).toLowerCase()));
  const list = [...found, ...extraRepos().filter((r) => !foundIds.has(repoId(r).toLowerCase()))]
    .filter((r) => !addedIds.has(repoId(r)) && (!host || r.host === host) && matches(r, q));
  list.sort((a, b) =>
    sort === "stars" ? b.stars - a.stars || a.repo.localeCompare(b.repo)
    : sort === "name" ? `${a.owner}/${a.repo}`.localeCompare(`${b.owner}/${b.repo}`, undefined, { sensitivity: "base" })
    : Date.parse(b.updated ?? 0) - Date.parse(a.updated ?? 0));

  const busy = Object.values(state.status).includes("loading");
  const none = list.length ? "" : `<p class="none">${busy ? "Searching…" : q || host ? "No repositories match the filter." : "No repositories found with these topics."}</p>`;
  // Keep open file lists open across re-renders.
  const wasOpen = new Set([...$("results").querySelectorAll(".repo")].filter((a) => a.querySelector("details[data-files]")?.open).map((a) => a.dataset.id));
  $("results").innerHTML = [...state.added, ...list].map((r) => `<article class="repo${r.added ? " added" : ""}" data-id="${esc(repoId(r))}">
      <div class="repo-top">
        <a class="repo-name" href="${esc(r.url)}" target="_blank" rel="noopener"><span class="owner">${esc(r.owner)} /</span> ${esc(r.repo)}</a>
        <span class="host">${hostIcon(r.host, 18)}</span>
        ${r.added ? `<span class="chip added">added by link</span>` : ""}
        ${r.listed === "extra" ? `<span class="chip" title="Listed in the explorer's data/extra-repos.txt, without the topics">listed</span>` : ""}
        ${r.archived ? `<span class="chip">archived</span>` : ""}
        <span class="repo-meta"><a href="${esc(r.readme ?? `${r.url}#readme`)}" target="_blank" rel="noopener">README</a>${r.stars != null ? ` · ★ ${r.stars}` : ""}${r.updated ? ` · updated ${esc(relTime(r.updated))}` : ""}${r.added ? ` · <button type="button" class="ghost" data-remove="${esc(repoId(r))}" title="Remove from this list">Remove</button>` : ""}</span>
      </div>
      ${r.description.trim()
        ? `<p class="repo-desc">${esc(r.description)}</p>`
        : `<p class="repo-desc missing">No description on ${HOST_LABEL[r.host]}.</p>`}
      <div class="topics">${r.topics.map((t) => `<button type="button" class="${state.topics.includes(t.toLowerCase()) ? "searched" : ""}" data-topic="${esc(t)}" title="Filter by ${esc(t)}">${esc(t)}</button>`).join("")}</div>
      <details data-files${wasOpen.has(repoId(r)) ? " open" : ""}><summary>Templates and archetypes</summary><div class="files-body"><p class="files-note">Listing…</p></div></details>
    </article>`).join("") + none;
  for (const el of $("results").querySelectorAll("details[data-files]")) {
    el.addEventListener("toggle", () => { if (el.open) showFiles(el); });
    if (el.open) showFiles(el);
  }
  if ($("file-filter").value.trim()) filterAllFiles();
}

/** Repositories the explorer lists by hand (data/extra-repos.txt), shown with the default topics. */
function extraRepos() {
  if (state.topics.join(",") !== DEFAULT_TOPICS.join(",")) return [];
  return (state.index?.repos ?? []).filter((e) => e.listed === "extra");
}

// ---------- Rendering: files in a repository ----------

const repoById = (id) => [...state.added, ...HOSTS.flatMap((h) => state.repos[h]), ...extraRepos()].find((r) => repoId(r) === id);
const baseName = (p) => p.split("/").pop().replace(/\.(adls?|oet|opt|t\.json)$/i, "");
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

/** A file's row; `info` is its entry from the index, if the list came from there. */
function fileRow(r, path, info) {
  const view = viewUrlFor(r, path);
  const rm = fileGroup(path) === "archetype" ? rmTypeOf(path) : undefined;
  const [, name, desc, keywords, purpose] = info ?? [];
  const extra = [keywords, purpose].filter(Boolean).join(" ");
  return `<li${info ? "" : ` data-src="${esc(resolveSourceUrl(view).fetchUrl)}"`} data-path="${esc(path)}" data-host="${r.host}"${extra ? ` data-extra="${esc(extra)}"` : ""}>
    <div class="f-head">
      <a class="f-name" href="./?url=${encodeURIComponent(view)}"${name && name !== baseName(path) ? ` title="${esc(baseName(path))}"` : ""}>${esc(name || baseName(path))}</a>
      ${rm ? `<span class="f-rm">${esc(rm)}</span>` : ""}
      <span class="f-fmt">${esc(fileFormat(path))}</span>
    </div>
    ${info ? `<div class="f-desc${desc ? "" : " missing"}">${esc(desc || "No description.")}</div>` : `<div class="f-desc pending">…</div>`}
    ${keywords ? `<div class="f-kw">${esc(keywords)}</div>` : ""}
    <div class="f-path">${esc(path)}</div>
  </li>`;
}

function fileGroupHtml(r, kind, paths, infoFor) {
  if (!paths.length) return "";
  return `<section class="f-group ${kind}">
    <h3>${kind === "template" ? "Templates" : "Archetypes"} <span data-total="${paths.length}">${paths.length}</span></h3>
    <ul class="files-list">${paths.map((p) => fileRow(r, p, infoFor?.(p))).join("")}</ul>
  </section>`;
}

async function showFiles(details) {
  if (details.dataset.loaded) return;
  details.dataset.loaded = "1";
  const body = details.querySelector(".files-body");
  const r = repoById(details.closest(".repo").dataset.id);
  if (!r.ref) {
    body.innerHTML = `<p class="files-note">This repository is empty.</p>`;
    return;
  }
  try {
    await indexReady;
    const ix = details.dataset.live ? undefined : indexed(r);
    let paths, infoFor;
    if (ix) {
      const byPath = new Map(ix.files.map((f) => [f[0], f]));
      paths = [...byPath.keys()];
      infoFor = (p) => byPath.get(p);
    } else {
      const all = await listRepoPaths({ host: r.host, owner: r.owner, repo: r.repo, ref: r.ref });
      paths = r.dir ? all.filter((p) => p.startsWith(`${r.dir}/`)) : all;
    }
    const where = `<code>${esc(r.ref)}</code>${r.dir ? ` in <code>${esc(r.dir)}/</code>` : ""}`
      + (ix ? ` · from the index, built ${esc(relTime(state.index.built))} · <button type="button" class="ghost" data-live title="List the files on ${esc(HOST_LABEL[r.host])} now and read each one">Read live</button>` : "");
    if (!paths.length) {
      body.innerHTML = `<p class="files-note">No .adl, .adls, .oet, .opt or .t.json files on ${where}.</p>`;
      return;
    }
    const templates = paths.filter((p) => fileGroup(p) === "template").sort((a, b) => baseName(a).localeCompare(baseName(b)));
    const archetypes = paths.filter((p) => fileGroup(p) === "archetype")
      .sort((a, b) => (rmTypeOf(a) ?? "").localeCompare(rmTypeOf(b) ?? "") || baseName(a).localeCompare(baseName(b)));
    details.querySelector("summary").textContent =
      `Templates and archetypes: ${plural(templates.length, "template", "templates")}, ${plural(archetypes.length, "archetype", "archetypes")}`;
    body.innerHTML = `<p class="files-note">On ${where}</p>`
      + fileGroupHtml(r, "template", templates, infoFor) + fileGroupHtml(r, "archetype", archetypes, infoFor)
      + `<p class="files-note f-nomatch" hidden>No templates or archetypes match the filter.</p>`;
    filterFiles(body, $("file-filter").value);
    for (const li of body.querySelectorAll("li[data-src]")) observer.observe(li);
  } catch (e) {
    delete details.dataset.loaded;
    body.innerHTML = `<p class="files-note">${esc(e.message)}</p>`;
  }
}

/**
 * Applies the page's file filter. Indexed repositories are searched whole: those with
 * matches open their list, the others are hidden. Repositories not in the index are
 * filtered only where their list is open.
 */
function filterAllFiles() {
  const text = $("file-filter").value;
  const words = text.toLowerCase().split(/\s+/).filter(Boolean);
  let files = 0, repos = 0, unindexed = 0;
  for (const article of $("results").querySelectorAll(".repo")) {
    const details = article.querySelector("details[data-files]");
    const r = repoById(article.dataset.id);
    const ix = r && !details.dataset.live ? indexed(r) : undefined;
    if (!words.length) {
      article.hidden = false;
      if (details.dataset.auto) { delete details.dataset.auto; details.open = false; }
    } else if (ix) {
      const n = ix.files.filter((f) => { const hay = indexHay(f); return words.every((w) => hay.includes(w)); }).length;
      article.hidden = n === 0;
      if (n) {
        files += n; repos++;
        if (!details.open) { details.dataset.auto = "1"; details.open = true; }
      }
    } else {
      article.hidden = false;
      unindexed++;
    }
    const body = details.querySelector(".files-body");
    if (body.querySelector(".f-group")) filterFiles(body, text);
  }
  const status = $("file-status");
  if (!words.length || !state.index) { status.hidden = true; return; }
  status.hidden = false;
  status.innerHTML = `<b>${files}</b> ${files === 1 ? "template or archetype matches" : "templates and archetypes match"} “${esc(text.trim())}” in ${plural(repos, "repository", "repositories")}`
    + ` (from the index built ${esc(relTime(state.index.built))})`
    + (unindexed ? `. ${plural(unindexed, "repository is", "repositories are")} not in the index; ${unindexed === 1 ? "it is" : "they are"} filtered only when opened.` : ".");
}

/** Shows only the rows whose name, RM type, format, path or (once read) description has every word. */
function filterFiles(body, text) {
  const words = text.toLowerCase().split(/\s+/).filter(Boolean);
  let any = false;
  for (const group of body.querySelectorAll(".f-group")) {
    let shown = 0;
    const rows = group.querySelectorAll("li[data-path]");
    for (const li of rows) {
      const hay = `${li.textContent} ${li.querySelector(".f-name")?.title ?? ""} ${li.dataset.extra ?? ""}`.toLowerCase();
      const ok = words.every((w) => hay.includes(w));
      li.hidden = !ok;
      if (ok) shown++;
    }
    const count = group.querySelector("h3 span");
    count.textContent = words.length ? `${shown} of ${rows.length}` : String(rows.length);
    group.hidden = !shown;
    any ||= shown > 0;
  }
  body.querySelector(".f-nomatch").hidden = any;
}

// Each file is fetched only when its row scrolls into view, a few at a time.
const observer = new IntersectionObserver((entries) => {
  for (const e of entries) {
    if (!e.isIntersecting) continue;
    observer.unobserve(e.target);
    enqueue(e.target);
  }
}, { rootMargin: "200px" });

const queue = [];
let running = 0;
function enqueue(li) {
  queue.push(li);
  pump();
}
function pump() {
  while (running < 6 && queue.length) {
    const li = queue.shift();
    running++;
    describe(li).finally(() => { running--; pump(); });
  }
}

// When a host answers 429, stop reading files from it for a while instead of
// adding to the limit (GitLab then blocks the whole network for up to an hour).
const pausedUntil = {};
const PAUSE_MS = 10 * 60 * 1000;
const pausedNote = (host) => `Description paused: ${HOST_LABEL[host]} is limiting requests from your network. Reopen the list later to try again.`;

async function describe(li) {
  const { src, path, host } = li.dataset;
  const key = `oc-sum:${LANG}:${src}`;
  let sum = cached(key);
  if (!sum && Date.now() < (pausedUntil[host] ?? 0)) {
    sum = { paused: true };
  } else if (!sum) {
    try {
      const res = await fetch(src);
      if (res.status === 429) {
        pausedUntil[host] = Date.now() + PAUSE_MS;
        sum = { paused: true };
      } else {
        if (!res.ok) throw new Error(`${res.status}`);
        sum = summarise(path, await res.text(), LANG);
        store(key, sum);
      }
    } catch {
      sum = { failed: true };
    }
  }
  const desc = li.querySelector(".f-desc");
  desc.classList.remove("pending");
  desc.textContent = sum.paused ? pausedNote(host) : sum.failed ? "Could not read the file." : sum.description ?? "No description.";
  desc.classList.toggle("missing", !!(sum.paused || sum.failed) || !sum.description);
  if (sum.paused) {
    // Let the row try again the next time the list is opened.
    li.closest("details")?.removeAttribute("data-loaded");
    return;
  }
  if (sum.name) {
    const a = li.querySelector(".f-name");
    if (sum.name !== a.textContent) {
      a.title = baseName(path);
      a.textContent = sum.name;
    }
  }
}

// ---------- Wiring ----------

function parseTopics(s) {
  const list = [...new Set(String(s ?? "").toLowerCase().split(/[\s,]+/).filter(Boolean))];
  return list.length && list.length <= 5 && list.every((t) => TOPIC_RE.test(t)) ? list : undefined;
}

function syncUrl() {
  const p = new URLSearchParams();
  if (state.topics.join(",") !== DEFAULT_TOPICS.join(",")) p.set("topic", state.topics.join(","));
  if ($("filter").value.trim()) p.set("q", $("filter").value.trim());
  if ($("file-filter").value.trim()) p.set("files", $("file-filter").value.trim());
  if ($("host").value) p.set("host", $("host").value);
  if ($("sort").value !== "updated") p.set("sort", $("sort").value);
  for (const r of [...state.added].reverse()) p.append("repo", linkKey(r));
  const qs = p.toString();
  history.replaceState(null, "", qs ? `?${qs}` : location.pathname);
}

function setTopics(topics) {
  state.topics = topics;
  $("topic").value = topics.join(", ");
  renderTopicLinks();
  state.repos = emptyRepos();
  for (const h of HOSTS) load(h);
}

function init() {
  const p = new URLSearchParams(location.search);
  $("filter").value = p.get("q") ?? "";
  $("file-filter").value = p.get("files") ?? "";
  let filterTimer;
  $("file-filter").addEventListener("input", () => {
    clearTimeout(filterTimer);
    filterTimer = setTimeout(() => { filterAllFiles(); syncUrl(); }, 200);
  });
  if (HOSTS.includes(p.get("host"))) $("host").value = p.get("host");
  if (["stars", "name"].includes(p.get("sort"))) $("sort").value = p.get("sort");

  $("search-form").addEventListener("submit", (e) => e.preventDefault());
  $("add-form").addEventListener("submit", (e) => { e.preventDefault(); addRepo($("add-repo").value); });
  for (const id of ["filter", "host", "sort"]) $(id).addEventListener("input", () => { render(); syncUrl(); });
  $("topic").addEventListener("change", () => {
    const t = parseTopics($("topic").value);
    if (!t) { $("topic").value = state.topics.join(", "); return; }
    setTopics(t);
    syncUrl();
  });
  $("results").addEventListener("click", (e) => {
    const live = e.target.closest("[data-live]");
    if (live) {
      const details = live.closest("details[data-files]");
      details.dataset.live = "1";
      delete details.dataset.loaded;
      showFiles(details);
      return;
    }
    const rm = e.target.closest("[data-remove]");
    if (rm) {
      state.added = state.added.filter((r) => repoId(r) !== rm.dataset.remove);
      render();
      syncUrl();
      return;
    }
    const t = e.target.closest("[data-topic]");
    if (!t) return;
    $("filter").value = t.dataset.topic;
    render();
    syncUrl();
  });
  $("source-status").addEventListener("click", (e) => {
    const b = e.target.closest("[data-retry]");
    if (b) load(b.dataset.retry);
  });

  setTopics(parseTopics(p.get("topic")) ?? DEFAULT_TOPICS);
  indexReady.then((ix) => { if (ix) render(); });
  // Repositories added by link (shareable as ?repo=github.com/owner/repo), in order, each opened.
  (async () => {
    const errors = [];
    for (const link of p.getAll("repo").slice(0, 10)) {
      const err = await addRepo(link, { open: true });
      if (err) errors.push(err);
    }
    if (errors.length) { $("add-note").textContent = errors.join(" "); $("add-note").className = "add-note err"; }
  })();
}

init();
