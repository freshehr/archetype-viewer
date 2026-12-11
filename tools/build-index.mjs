#!/usr/bin/env node
// Builds data/index.json: every template and archetype in the openEHR content
// repositories (those tagged with the default topics, plus data/extra-repos.txt),
// with each file's name, description, purpose and keywords. The search page loads
// this one file to filter content across all repositories without calling the
// hosts' APIs. Run nightly by .github/workflows/build-index.yml; locally:
//
//   GITHUB_TOKEN=$(gh auth token) node --no-warnings tools/build-index.mjs
//
// A repository whose latest commit is unchanged since the last build keeps its
// entries from the previous index, so only new or changed repositories are read.

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { SEARCH, parseRepoLink, fetchRepo } from "../repos.js";
import { listRepoPaths, viewUrlFor, resolveSourceUrl } from "../template.js";
import { summarise } from "../summary.js";

const ROOT = new URL("../", import.meta.url);
const OUT = new URL("data/index.json", ROOT);
const EXTRA = new URL("data/extra-repos.txt", ROOT);
const TOPICS = ["openehr-content", "openehr-knowledge-resources"];
const LANG = "en";
const MAX_FILES = 5000; // per repository
const TEXT_MAX = 400; // characters kept of a purpose

// GitHub's API allows 60 calls an hour without a token and 5,000 with one.
const token = process.env.GITHUB_TOKEN;
const baseFetch = globalThis.fetch;
globalThis.fetch = async (url, opts = {}) => {
  const u = String(url);
  const headers = { "User-Agent": "openehr-project-explorer-index", ...(opts.headers ?? {}) };
  if (token && u.startsWith("https://api.github.com/")) headers.Authorization = `Bearer ${token}`;
  for (let attempt = 0; ; attempt++) {
    const res = await baseFetch(u, { ...opts, headers });
    if ((res.status === 429 || res.status >= 500) && attempt < 3) {
      await new Promise((r) => setTimeout(r, 2000 * (attempt + 1) ** 2));
      continue;
    }
    return res;
  }
};

const log = (...a) => console.error(...a);
const idOf = (r) => `${r.host}:${r.owner}/${r.repo}`.toLowerCase();

/** The commit the branch points at, to tell whether a repository changed since the last build. */
async function headCommit(r) {
  const e = encodeURIComponent(r.ref);
  try {
    if (r.host === "github") {
      const res = await fetch(`https://api.github.com/repos/${r.owner}/${r.repo}/commits/${e}`, { headers: { Accept: "application/vnd.github.sha" } });
      return res.ok ? (await res.text()).trim() : undefined;
    }
    const url = r.host === "codeberg"
      ? `https://codeberg.org/api/v1/repos/${r.owner}/${r.repo}/branches/${e}`
      : `https://gitlab.com/api/v4/projects/${encodeURIComponent(`${r.owner}/${r.repo}`)}/repository/branches/${e}`;
    const res = await fetch(url);
    return res.ok ? (await res.json()).commit?.id : undefined;
  } catch {
    return undefined;
  }
}

/** Purpose and keywords from an archetype's description section, in `lang` when it has it. */
export function adlDetails(text, lang) {
  const s = text.search(/^\s*description\s*$/m);
  if (s < 0) return {};
  const e = text.slice(s).search(/^\s*(definition|terminology|ontology)\s*$/m);
  const sec = text.slice(s, e > 0 ? s + e : undefined);
  const at = sec.search(new RegExp(`\\["${lang}"\\]\\s*=\\s*<\\s*language`));
  const block = at >= 0 ? sec.slice(at) : sec;
  const str = (k) => {
    const m = new RegExp(`\\b${k}\\s*=\\s*<"((?:[^"\\\\]|\\\\.)*)"`).exec(block);
    return m ? m[1].replace(/\\(["\\])/g, "$1").replace(/\s+/g, " ").trim() : undefined;
  };
  const kw = /\bkeywords\s*=\s*<([^>]*)>/.exec(block)?.[1];
  const keywords = kw ? [...kw.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1].trim()).filter(Boolean) : [];
  return { purpose: str("purpose"), keywords };
}

const clip = (s) => (s && s.length > TEXT_MAX ? `${s.slice(0, TEXT_MAX - 1)}…` : s);

/** Runs `fn` over `items`, `n` at a time. */
async function pool(items, n, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: n }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  }));
  return out;
}

/** [path, name, description, keywords, purpose] for each file; trailing empty fields dropped. */
async function readFiles(r, paths) {
  let failed = 0;
  const rows = await pool(paths, 8, async (path) => {
    const url = resolveSourceUrl(viewUrlFor(r, path)).fetchUrl;
    let row = [path];
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error(String(res.status));
      const text = await res.text();
      const sum = summarise(path, text, LANG);
      const det = /\.adls?$/i.test(path) ? adlDetails(text, sum.language ?? LANG) : {};
      row = [path, sum.name ?? "", sum.description ?? "", (det.keywords ?? []).join(", "), clip(det.purpose) ?? ""];
    } catch {
      failed++;
    }
    while (row.length > 1 && !row.at(-1)) row.pop();
    return row;
  });
  return { rows, failed };
}

async function main() {
  let previous = { repos: [] };
  try { previous = JSON.parse(await readFile(OUT, "utf8")); } catch { /* first build */ }
  const prevById = new Map(previous.repos.map((r) => [idOf(r), r]));

  // Repositories tagged with the topics, on every host.
  const byId = new Map();
  const problems = [];
  for (const [host, search] of Object.entries(SEARCH)) {
    for (const topic of TOPICS) {
      try {
        for (const r of await search(topic)) byId.set(idOf(r), { ...r, listed: "topic" });
      } catch (e) {
        problems.push(`${host} ${topic}: ${e.message}`);
        // Keep what the last build found, so a throttled search doesn't drop them.
        for (const p of previous.repos) if (p.host === host && p.listed === "topic" && !byId.has(idOf(p))) byId.set(idOf(p), p);
      }
    }
  }
  // Plus the repositories listed by hand.
  let extra = [];
  try { extra = (await readFile(EXTRA, "utf8")).split("\n").map((l) => l.replace(/#.*/, "").trim()).filter(Boolean); } catch { /* none */ }
  for (const line of extra) {
    const link = parseRepoLink(line);
    if (!link) { problems.push(`extra-repos.txt: cannot read "${line}"`); continue; }
    try {
      const r = await fetchRepo(link);
      if (!byId.has(idOf(r))) byId.set(idOf(r), { ...r, added: undefined, pinned: undefined, listed: "extra" });
    } catch (e) {
      problems.push(`${line}: ${e.message}`);
    }
  }
  log(`${byId.size} repositories`);

  const repos = [];
  for (const r of [...byId.values()].sort((a, b) => idOf(a).localeCompare(idOf(b)))) {
    const base = {
      host: r.host, owner: r.owner, repo: r.repo, ref: r.ref, url: r.url, readme: r.readme,
      description: r.description, topics: r.topics, stars: r.stars, updated: r.updated,
      archived: r.archived || undefined, listed: r.listed, dir: r.dir,
    };
    if (!r.ref) { repos.push({ ...base, files: [] }); continue; } // empty repository
    const commit = await headCommit(r);
    const prev = prevById.get(idOf(r));
    if (commit && prev?.commit === commit && prev.ref === r.ref) {
      repos.push({ ...base, commit, files: prev.files });
      log(`  ${idOf(r)}: unchanged (${prev.files.length} files)`);
      continue;
    }
    try {
      const all = await listRepoPaths(r);
      const paths = (r.dir ? all.filter((p) => p.startsWith(`${r.dir}/`)) : all).slice(0, MAX_FILES);
      const { rows, failed } = await readFiles(r, paths);
      repos.push({ ...base, commit, files: rows });
      log(`  ${idOf(r)}: ${rows.length} files${failed ? `, ${failed} unreadable` : ""}`);
    } catch (e) {
      problems.push(`${idOf(r)}: ${e.message}`);
      if (prev) repos.push({ ...base, commit: prev.commit, files: prev.files, stale: true });
    }
  }

  // Nothing new: leave the file alone, so the nightly run makes no commit.
  if (JSON.stringify(repos) === JSON.stringify(previous.repos)) {
    log("No changes since the last build.");
    for (const p of problems) log(`  problem: ${p}`);
    return;
  }
  const index = { built: new Date().toISOString(), language: LANG, topics: TOPICS, problems, repos };
  await mkdir(new URL("data/", ROOT), { recursive: true });
  // One repository per line keeps the nightly diffs readable.
  const json = `{${Object.entries(index).filter(([k]) => k !== "repos").map(([k, v]) => `${JSON.stringify(k)}:${JSON.stringify(v)}`).join(",")},"repos":[\n${repos.map((r) => JSON.stringify(r)).join(",\n")}\n]}\n`;
  await writeFile(OUT, json);
  const files = repos.reduce((n, r) => n + r.files.length, 0);
  log(`Wrote ${files} files from ${repos.length} repositories (${(json.length / 1024).toFixed(0)} KB).`);
  for (const p of problems) log(`  problem: ${p}`);
}

await main();
