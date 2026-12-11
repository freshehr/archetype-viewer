// Finding openEHR content repositories on GitHub, GitLab and Codeberg: topic
// searches, reading a pasted repository link, and a repository's details.
// Used by the search page and by tools/build-index.mjs (it runs in Node too).

import { HOST_LABEL } from "./hosts.js?v=2026-12-11.4";

export const fromGithub = (r) => ({
  host: "github", owner: r.owner.login, repo: r.name, ref: r.default_branch,
  url: r.html_url, description: r.description ?? "", topics: r.topics ?? [],
  stars: r.stargazers_count ?? 0, updated: r.pushed_at ?? r.updated_at, archived: r.archived,
});
export const fromCodeberg = (r) => ({
  host: "codeberg", owner: r.owner.login, repo: r.name, ref: r.default_branch,
  url: r.html_url, description: r.description ?? "", topics: r.topics ?? [],
  stars: r.stars_count ?? 0, updated: r.updated_at, archived: r.archived,
});
export const fromGitlab = (r) => ({
  host: "gitlab", owner: r.namespace?.full_path ?? r.path_with_namespace.split("/").slice(0, -1).join("/"), repo: r.path,
  ref: r.default_branch, url: r.web_url, readme: r.readme_url, description: r.description ?? "",
  topics: r.topics ?? r.tag_list ?? [], stars: r.star_count ?? 0, updated: r.last_activity_at, archived: r.archived,
});

export async function searchGithub(topic) {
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
      out.push(fromGithub(r));
    }
    if (out.length >= (json.total_count ?? 0) || !(json.items ?? []).length) break;
  }
  return out;
}

export async function searchCodeberg(topic) {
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
      out.push(fromCodeberg(r));
    }
    if (data.length < 50) break;
  }
  return out;
}

export async function searchGitlab(topic) {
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
        out.push(fromGitlab(r));
      }
      if (!res.headers.get("x-next-page")) break;
    }
  }
  return out;
}


/**
 * Reads a repository link: https://github.com/o/r, …/tree/<branch>[/folder],
 * https://gitlab.com/group/sub/r[/-/tree/<branch>/folder], https://codeberg.org/o/r[/src/branch/<branch>/folder].
 * Also accepts "github.com/o/r" without the scheme.
 */
export function parseRepoLink(text) {
  let u;
  try { u = new URL(/^https?:\/\//i.test(text) ? text.trim() : `https://${text.trim()}`); } catch { return undefined; }
  const host = { "github.com": "github", "www.github.com": "github", "gitlab.com": "gitlab", "codeberg.org": "codeberg" }[u.hostname.toLowerCase()];
  if (!host) return undefined;
  let segs = u.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  let ref, dir;
  if (host === "gitlab") {
    const dash = segs.indexOf("-");
    const rest = dash >= 0 ? segs.slice(dash + 1) : [];
    if (dash >= 0) segs = segs.slice(0, dash);
    if (["tree", "blob"].includes(rest[0]) && rest[1]) { ref = rest[1]; dir = rest.slice(2).join("/"); }
    if (segs.length < 2) return undefined;
    return { host, owner: segs.slice(0, -1).join("/"), repo: segs.at(-1).replace(/\.git$/, ""), ref, dir };
  }
  if (segs.length < 2) return undefined;
  const [owner, repo, kind, ...rest] = segs;
  if (host === "github" && ["tree", "blob"].includes(kind) && rest[0]) { ref = rest[0]; dir = rest.slice(1).join("/"); }
  if (host === "codeberg" && kind === "src" && ["branch", "tag", "commit"].includes(rest[0]) && rest[1]) { ref = rest[1]; dir = rest.slice(2).join("/"); }
  return { host, owner, repo: repo.replace(/\.git$/, ""), ref, dir };
}

/** The repository's details from its host, in the same shape as a search result. */
export async function fetchRepo(link) {
  const { host, owner, repo } = link;
  const url = host === "github" ? `https://api.github.com/repos/${owner}/${repo}`
    : host === "codeberg" ? `https://codeberg.org/api/v1/repos/${owner}/${repo}`
    : `https://gitlab.com/api/v4/projects/${encodeURIComponent(`${owner}/${repo}`)}`;
  let res;
  try { res = await fetch(url, host === "github" ? { headers: { Accept: "application/vnd.github+json" } } : {}); } catch { res = undefined; }
  if (res?.ok) {
    const json = await res.json();
    const r = (host === "github" ? fromGithub : host === "codeberg" ? fromCodeberg : fromGitlab)(json);
    return { ...r, ref: link.ref ?? r.ref, pinned: !!link.ref, dir: link.dir || undefined, added: true };
  }
  if (res?.status === 404) throw new Error(`${HOST_LABEL[host]} has no public repository ${owner}/${repo}.`);
  // Rate limited or unreachable: carry on with what the link says (GitHub reads "HEAD" as the default branch).
  if (!link.ref && host !== "github") throw new Error(`Could not reach ${HOST_LABEL[host]}; try again shortly.`);
  return {
    host, owner, repo, ref: link.ref ?? "HEAD", pinned: !!link.ref, dir: link.dir || undefined, added: true,
    url: `https://${host === "github" ? "github.com" : host === "gitlab" ? "gitlab.com" : "codeberg.org"}/${owner}/${repo}`,
    description: "", topics: [], stars: undefined, updated: undefined,
  };
}


// The repository's own link form (without "https://"), so it reads back the same.
export function linkKey(r) {
  const base = `${r.host === "github" ? "github.com" : r.host === "gitlab" ? "gitlab.com" : "codeberg.org"}/${r.owner}/${r.repo}`;
  if (!r.pinned) return base;
  const tail = `${r.ref}${r.dir ? `/${r.dir}` : ""}`;
  return r.host === "github" ? `${base}/tree/${tail}` : r.host === "gitlab" ? `${base}/-/tree/${tail}` : `${base}/src/branch/${tail}`;
}

export const SEARCH = { github: searchGithub, gitlab: searchGitlab, codeberg: searchCodeberg };
