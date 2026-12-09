// Finds public repositories tagged with a topic (default `openehr-content`) on
// GitHub and Codeberg, and lists the archetypes and templates in each one with a
// link to view them in the archetype viewer. Runs entirely in the browser.

import { listRepoPaths, viewUrlFor } from "./template.js?v=2026-12-09.21";

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const CACHE_MS = 10 * 60 * 1000;
const TOPIC_RE = /^[a-z0-9][a-z0-9-]{0,49}$/;

const state = { topic: "openehr-content", repos: { github: [], codeberg: [] }, status: { github: "", codeberg: "" }, stale: {} };

// ---------- Fetching ----------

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

async function searchGithub(topic) {
  const key = `oc-search:github:${topic}`;
  const hit = cached(key);
  if (hit) return hit;
  const out = [];
  for (let page = 1; page <= 10; page++) {
    const res = await fetch(`https://api.github.com/search/repositories?q=${encodeURIComponent(`topic:${topic}`)}&per_page=100&page=${page}`, {
      headers: { Accept: "application/vnd.github+json" },
    });
    if (!res.ok) {
      if (res.status === 403 || res.status === 429) throw new Error("GitHub's search limit for this network was reached (10 searches a minute). Try again shortly.");
      throw new Error(`GitHub answered ${res.status}`);
    }
    const json = await res.json();
    for (const r of json.items ?? []) {
      out.push({
        host: "github", owner: r.owner.login, repo: r.name, ref: r.default_branch,
        url: r.html_url, description: r.description ?? "", topics: r.topics ?? [],
        stars: r.stargazers_count ?? 0, updated: r.pushed_at ?? r.updated_at, archived: r.archived,
      });
    }
    if (out.length >= (json.total_count ?? 0) || !(json.items ?? []).length) break;
  }
  store(key, out);
  return out;
}

async function searchCodeberg(topic) {
  const key = `oc-search:codeberg:${topic}`;
  const hit = cached(key);
  if (hit) return hit;
  const out = [];
  for (let page = 1; page <= 10; page++) {
    const res = await fetch(`https://codeberg.org/api/v1/repos/search?q=${encodeURIComponent(topic)}&topic=true&limit=50&page=${page}`);
    if (!res.ok) {
      if (res.status === 429) throw new Error("Codeberg is limiting searches right now. Try again in a few minutes.");
      throw new Error(`Codeberg answered ${res.status}`);
    }
    const json = await res.json();
    const data = json.data ?? [];
    for (const r of data) {
      // `topic=true` matches topics by prefix, so keep exact matches only.
      if (!(r.topics ?? []).map((t) => t.toLowerCase()).includes(topic)) continue;
      out.push({
        host: "codeberg", owner: r.owner.login, repo: r.name, ref: r.default_branch,
        url: r.html_url, description: r.description ?? "", topics: r.topics ?? [],
        stars: r.stars_count ?? 0, updated: r.updated_at, archived: r.archived,
      });
    }
    if (data.length < 50) break;
  }
  store(key, out);
  return out;
}

// The last good answer per host and topic, kept across visits so a throttled
// search still shows something (marked with its age).
const lastKey = (host) => `oc-last:${host}:${state.topic}`;

async function load(host) {
  const fn = host === "github" ? searchGithub : searchCodeberg;
  state.status[host] = "loading";
  state.stale[host] = undefined;
  renderStatus();
  try {
    state.repos[host] = await fn(state.topic);
    state.status[host] = "ok";
    try { localStorage.setItem(lastKey(host), JSON.stringify({ t: Date.now(), data: state.repos[host] })); } catch { /* storage unavailable */ }
  } catch (e) {
    // Codeberg answers a throttled search with a 429 that carries no CORS header,
    // so the browser only sees a network error.
    state.status[host] = e instanceof TypeError
      ? (host === "codeberg" ? "Codeberg did not answer; it often limits API searches for a few minutes." : "Could not reach GitHub.")
      : e.message;
    let last;
    try { last = JSON.parse(localStorage.getItem(lastKey(host)) ?? "null"); } catch { /* storage unavailable */ }
    state.repos[host] = last?.data ?? [];
    state.stale[host] = last?.t;
  }
  renderStatus();
  render();
}

// ---------- Rendering ----------

const HOST_LABEL = { github: "GitHub", codeberg: "Codeberg" };

function renderStatus() {
  $("source-status").innerHTML = ["github", "codeberg"].map((h) => {
    const s = state.status[h];
    if (s === "loading") return `<span>${HOST_LABEL[h]}: searching…</span>`;
    if (s === "ok") return `<span>${HOST_LABEL[h]}: ${state.repos[h].length} ${state.repos[h].length === 1 ? "repository" : "repositories"}</span>`;
    if (!s) return "";
    const site = h === "github" ? $("gh-topic-link").href : $("cb-topic-link").href;
    const stale = state.stale[h] ? ` Showing the ${state.repos[h].length} found ${esc(relTime(new Date(state.stale[h]).toISOString()))}.` : "";
    return `<span class="err">${HOST_LABEL[h]}: ${esc(s)}${stale} <a href="${esc(site)}" target="_blank" rel="noopener">See on ${HOST_LABEL[h]}</a> <button class="ghost" data-retry="${h}">Retry</button></span>`;
  }).join("");
}

function fileKind(path) {
  if (/\.t\.json$/i.test(path)) return "template";
  if (/\.oet$/i.test(path)) return "template (oet)";
  if (/\.opt$/i.test(path)) return "OPT";
  if (/\.adls$/i.test(path)) return "ADL 2";
  return "archetype";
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

function render() {
  const q = $("filter").value.trim();
  const host = $("host").value;
  const sort = $("sort").value;
  const list = [...state.repos.github, ...state.repos.codeberg]
    .filter((r) => (!host || r.host === host) && matches(r, q));
  list.sort((a, b) =>
    sort === "stars" ? b.stars - a.stars || a.repo.localeCompare(b.repo)
    : sort === "name" ? `${a.owner}/${a.repo}`.localeCompare(`${b.owner}/${b.repo}`, undefined, { sensitivity: "base" })
    : Date.parse(b.updated ?? 0) - Date.parse(a.updated ?? 0));

  const busy = Object.values(state.status).includes("loading");
  if (!list.length) {
    $("results").innerHTML = `<p class="none">${busy ? "Searching…" : q || host ? "No repositories match the filter." : "No repositories found with this topic."}</p>`;
    return;
  }
  $("results").innerHTML = list.map((r) => {
    const id = `${r.host}:${r.owner}/${r.repo}`;
    return `<article class="repo" data-id="${esc(id)}">
      <div class="repo-top">
        <a class="repo-name" href="${esc(r.url)}" target="_blank" rel="noopener"><span class="owner">${esc(r.owner)} /</span> ${esc(r.repo)}</a>
        <span class="host ${r.host}">${HOST_LABEL[r.host]}</span>
        ${r.archived ? `<span class="chip">archived</span>` : ""}
        <span class="repo-meta">★ ${r.stars} · updated ${esc(relTime(r.updated))}</span>
      </div>
      <p class="repo-desc">${esc(r.description)}</p>
      <div class="topics">${r.topics.map((t) => `<button type="button" data-topic="${esc(t)}" title="Filter by ${esc(t)}">${esc(t)}</button>`).join("")}</div>
      <details data-files><summary>Archetypes and templates</summary><div class="files-body"><p class="files-note">Listing…</p></div></details>
    </article>`;
  }).join("");
  for (const el of $("results").querySelectorAll("details[data-files]")) {
    el.addEventListener("toggle", () => { if (el.open) showFiles(el); }, { once: false });
  }
}

const repoById = (id) => [...state.repos.github, ...state.repos.codeberg].find((r) => `${r.host}:${r.owner}/${r.repo}` === id);

async function showFiles(details) {
  if (details.dataset.loaded) return;
  details.dataset.loaded = "1";
  const body = details.querySelector(".files-body");
  const r = repoById(details.closest(".repo").dataset.id);
  try {
    const paths = await listRepoPaths({ host: r.host, owner: r.owner, repo: r.repo, ref: r.ref });
    if (!paths.length) {
      body.innerHTML = `<p class="files-note">No .adl, .adls, .oet, .opt or .t.json files on <code>${esc(r.ref)}</code>.</p>`;
      return;
    }
    paths.sort((a, b) => a.localeCompare(b));
    body.innerHTML = `<p class="files-note">${paths.length} files on <code>${esc(r.ref)}</code></p><ul class="files-list">${paths.map((p) =>
      `<li><span class="kind">${fileKind(p)}</span><a href="./?url=${encodeURIComponent(viewUrlFor(r, p))}">${esc(p)}</a></li>`).join("")}</ul>`;
  } catch (e) {
    delete details.dataset.loaded;
    body.innerHTML = `<p class="files-note">${esc(e.message)}</p>`;
  }
}

// ---------- Wiring ----------

function syncUrl() {
  const p = new URLSearchParams();
  if (state.topic !== "openehr-content") p.set("topic", state.topic);
  if ($("filter").value.trim()) p.set("q", $("filter").value.trim());
  if ($("host").value) p.set("host", $("host").value);
  if ($("sort").value !== "updated") p.set("sort", $("sort").value);
  const qs = p.toString();
  history.replaceState(null, "", qs ? `?${qs}` : location.pathname);
}

function setTopic(topic) {
  state.topic = topic;
  $("topic").value = topic;
  $("gh-topic-link").href = `https://github.com/topics/${encodeURIComponent(topic)}`;
  $("cb-topic-link").href = `https://codeberg.org/explore/repos?q=${encodeURIComponent(topic)}&topic=1`;
  state.repos = { github: [], codeberg: [] };
  load("github");
  load("codeberg");
}

function init() {
  const p = new URLSearchParams(location.search);
  const topic = (p.get("topic") ?? "").toLowerCase();
  $("filter").value = p.get("q") ?? "";
  if (["github", "codeberg"].includes(p.get("host"))) $("host").value = p.get("host");
  if (["stars", "name"].includes(p.get("sort"))) $("sort").value = p.get("sort");

  $("search-form").addEventListener("submit", (e) => e.preventDefault());
  for (const id of ["filter", "host", "sort"]) $(id).addEventListener("input", () => { render(); syncUrl(); });
  $("topic").addEventListener("change", () => {
    const t = $("topic").value.trim().toLowerCase();
    if (!TOPIC_RE.test(t)) { $("topic").value = state.topic; return; }
    setTopic(t);
    syncUrl();
  });
  $("results").addEventListener("click", (e) => {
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

  setTopic(TOPIC_RE.test(topic) ? topic : "openehr-content");
}

init();
