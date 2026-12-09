// Finds public repositories tagged with any of a set of topics (by default
// `openehr-content` and `openehr-knowledge-resources`) on GitHub, GitLab and Codeberg, and
// lists the templates and archetypes in each one, with the root node's
// description and a link to view them in the viewer. Runs in the browser.

import { listRepoPaths, viewUrlFor, resolveSourceUrl } from "./template.js?v=2026-12-09.32";
import { summarise, fileGroup, fileFormat, rmTypeOf } from "./summary.js?v=2026-12-09.32";
import { HOST_LABEL, hostIcon } from "./hosts.js?v=2026-12-09.32";

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const CACHE_MS = 10 * 60 * 1000;
const TOPIC_RE = /^[a-z0-9][a-z0-9-]{0,49}$/;
const DEFAULT_TOPICS = ["openehr-content", "openehr-knowledge-resources"];
const HOSTS = ["github", "gitlab", "codeberg"];
// Descriptions are shown in the browser's language when a file has it.
const LANG = (navigator.language || "en").split("-")[0].toLowerCase();

const emptyRepos = () => Object.fromEntries(HOSTS.map((h) => [h, []]));
const state = { topics: DEFAULT_TOPICS, repos: emptyRepos(), status: {}, stale: {} };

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

async function searchGithub(topic) {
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
  return out;
}

async function searchCodeberg(topic) {
  const out = [];
  for (let page = 1; page <= 10; page++) {
    const res = await fetch(`https://codeberg.org/api/v1/repos/search?q=${encodeURIComponent(topic)}&topic=true&limit=50&page=${page}`);
    if (!res.ok) {
      if (res.status === 429) throw new Error("Codeberg is limiting searches right now. Try again in a few minutes.");
      throw new Error(`Codeberg answered ${res.status}`);
    }
    const data = (await res.json()).data ?? [];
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
  return out;
}

async function searchGitlab(topic) {
  const api = "https://gitlab.com/api/v4";
  const get = async (url) => {
    const res = await fetch(url);
    if (!res.ok) {
      if (res.status === 429) throw new Error("GitLab is limiting requests right now. Try again in a minute.");
      throw new Error(`GitLab answered ${res.status}`);
    }
    return res;
  };
  // GitLab matches project topics case-sensitively (it has `openEHR`, not
  // `openehr`), so find every spelling of the topic first.
  const topics = await (await get(`${api}/topics?search=${encodeURIComponent(topic)}&per_page=100`)).json();
  const names = topics.map((t) => t.name).filter((n) => n.toLowerCase() === topic);
  const out = [];
  for (const name of names) {
    for (let page = 1; page <= 10; page++) {
      const res = await get(`${api}/projects?topic=${encodeURIComponent(name)}&per_page=100&page=${page}`);
      const data = await res.json();
      for (const r of data) {
        out.push({
          host: "gitlab", owner: r.namespace?.full_path ?? r.path_with_namespace.split("/").slice(0, -1).join("/"), repo: r.path,
          ref: r.default_branch, url: r.web_url, readme: r.readme_url, description: r.description ?? "",
          topics: r.topics ?? r.tag_list ?? [], stars: r.star_count ?? 0, updated: r.last_activity_at, archived: r.archived,
        });
      }
      if (!res.headers.get("x-next-page")) break;
    }
  }
  return out;
}

const SEARCH = { github: searchGithub, gitlab: searchGitlab, codeberg: searchCodeberg };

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
  }
  renderStatus();
  render();
}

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
  const list = HOSTS.flatMap((h) => state.repos[h])
    .filter((r) => (!host || r.host === host) && matches(r, q));
  list.sort((a, b) =>
    sort === "stars" ? b.stars - a.stars || a.repo.localeCompare(b.repo)
    : sort === "name" ? `${a.owner}/${a.repo}`.localeCompare(`${b.owner}/${b.repo}`, undefined, { sensitivity: "base" })
    : Date.parse(b.updated ?? 0) - Date.parse(a.updated ?? 0));

  const busy = Object.values(state.status).includes("loading");
  if (!list.length) {
    $("results").innerHTML = `<p class="none">${busy ? "Searching…" : q || host ? "No repositories match the filter." : "No repositories found with these topics."}</p>`;
    return;
  }
  $("results").innerHTML = list.map((r) => `<article class="repo" data-id="${esc(repoId(r))}">
      <div class="repo-top">
        <a class="repo-name" href="${esc(r.url)}" target="_blank" rel="noopener"><span class="owner">${esc(r.owner)} /</span> ${esc(r.repo)}</a>
        <span class="host">${hostIcon(r.host, 18)}</span>
        ${r.archived ? `<span class="chip">archived</span>` : ""}
        <span class="repo-meta"><a href="${esc(r.readme ?? `${r.url}#readme`)}" target="_blank" rel="noopener">README</a> · ★ ${r.stars} · updated ${esc(relTime(r.updated))}</span>
      </div>
      ${r.description.trim()
        ? `<p class="repo-desc">${esc(r.description)}</p>`
        : `<p class="repo-desc missing">No description on ${HOST_LABEL[r.host]}.</p>`}
      <div class="topics">${r.topics.map((t) => `<button type="button" class="${state.topics.includes(t.toLowerCase()) ? "searched" : ""}" data-topic="${esc(t)}" title="Filter by ${esc(t)}">${esc(t)}</button>`).join("")}</div>
      <details data-files><summary>Templates and archetypes</summary><div class="files-body"><p class="files-note">Listing…</p></div></details>
    </article>`).join("");
  for (const el of $("results").querySelectorAll("details[data-files]")) {
    el.addEventListener("toggle", () => { if (el.open) showFiles(el); });
  }
}

// ---------- Rendering: files in a repository ----------

const repoById = (id) => HOSTS.flatMap((h) => state.repos[h]).find((r) => repoId(r) === id);
const baseName = (p) => p.split("/").pop().replace(/\.(adls?|oet|opt|t\.json)$/i, "");
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

function fileRow(r, path) {
  const view = viewUrlFor(r, path);
  const rm = fileGroup(path) === "archetype" ? rmTypeOf(path) : undefined;
  return `<li data-src="${esc(resolveSourceUrl(view).fetchUrl)}" data-path="${esc(path)}" data-host="${r.host}">
    <div class="f-head">
      <a class="f-name" href="./?url=${encodeURIComponent(view)}">${esc(baseName(path))}</a>
      ${rm ? `<span class="f-rm">${esc(rm)}</span>` : ""}
      <span class="f-fmt">${esc(fileFormat(path))}</span>
    </div>
    <div class="f-desc pending">…</div>
    <div class="f-path">${esc(path)}</div>
  </li>`;
}

function fileGroupHtml(r, kind, paths) {
  if (!paths.length) return "";
  return `<section class="f-group ${kind}">
    <h3>${kind === "template" ? "Templates" : "Archetypes"} <span>${paths.length}</span></h3>
    <ul class="files-list">${paths.map((p) => fileRow(r, p)).join("")}</ul>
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
    const paths = await listRepoPaths({ host: r.host, owner: r.owner, repo: r.repo, ref: r.ref });
    if (!paths.length) {
      body.innerHTML = `<p class="files-note">No .adl, .adls, .oet, .opt or .t.json files on <code>${esc(r.ref)}</code>.</p>`;
      return;
    }
    const templates = paths.filter((p) => fileGroup(p) === "template").sort((a, b) => baseName(a).localeCompare(baseName(b)));
    const archetypes = paths.filter((p) => fileGroup(p) === "archetype")
      .sort((a, b) => (rmTypeOf(a) ?? "").localeCompare(rmTypeOf(b) ?? "") || baseName(a).localeCompare(baseName(b)));
    details.querySelector("summary").textContent =
      `Templates and archetypes: ${plural(templates.length, "template", "templates")}, ${plural(archetypes.length, "archetype", "archetypes")}`;
    body.innerHTML = `<p class="files-note">On <code>${esc(r.ref)}</code></p>`
      + fileGroupHtml(r, "template", templates) + fileGroupHtml(r, "archetype", archetypes);
    for (const li of body.querySelectorAll("li[data-src]")) observer.observe(li);
  } catch (e) {
    delete details.dataset.loaded;
    body.innerHTML = `<p class="files-note">${esc(e.message)}</p>`;
  }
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
  if ($("host").value) p.set("host", $("host").value);
  if ($("sort").value !== "updated") p.set("sort", $("sort").value);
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
  if (HOSTS.includes(p.get("host"))) $("host").value = p.get("host");
  if (["stars", "name"].includes(p.get("sort"))) $("sort").value = p.get("sort");

  $("search-form").addEventListener("submit", (e) => e.preventDefault());
  for (const id of ["filter", "host", "sort"]) $(id).addEventListener("input", () => { render(); syncUrl(); });
  $("topic").addEventListener("change", () => {
    const t = parseTopics($("topic").value);
    if (!t) { $("topic").value = state.topics.join(", "); return; }
    setTopics(t);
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

  setTopics(parseTopics(p.get("topic")) ?? DEFAULT_TOPICS);
}

init();
