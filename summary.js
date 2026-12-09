// Name and root-node description of an archetype or template, read straight
// from the file text without a full parse, for the repository listings on the
// search page. Every function here is pure, so it runs in Node too.

/** "archetype" or "template", from the file name. */
export function fileGroup(path) {
  return /\.(oet|opt|t\.json)$/i.test(path) ? "template" : "archetype";
}

/** Short format label, from the file name. */
export function fileFormat(path) {
  if (/\.t\.json$/i.test(path)) return ".t.json";
  if (/\.oet$/i.test(path)) return ".oet";
  if (/\.opt$/i.test(path)) return ".opt";
  if (/\.adls$/i.test(path)) return "ADL 2";
  return "ADL 1.4";
}

/** RM type of an archetype (OBSERVATION, CLUSTER …) from its id in the file name. */
export function rmTypeOf(path) {
  return /openEHR-[A-Z]+-([A-Z_]+)\./.exec(path.split("/").pop())?.[1];
}

/**
 * { name, description, language } for the file, in `preferred` language when the
 * file has it, otherwise its original language. Fields it cannot find are undefined.
 */
export function summarise(path, text, preferred) {
  try {
    if (/\.t\.json$/i.test(path)) return fromTJson(text, preferred);
    if (/\.oet$/i.test(path)) return fromOet(text);
    if (/\.opt$/i.test(path)) return fromOpt(text);
    return fromAdl(text, preferred);
  } catch {
    return {};
  }
}

// ---------- ADL 1.4 and ADL 2 ----------

const adlString = (s) => s.replace(/\\(["\\])/g, "$1");
const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function fromAdl(text, preferred) {
  const original = /original_language\s*=\s*<\[[^:\]]+::([^\]]+)\]>/.exec(text)?.[1];
  // ADL 1.4 names the root code in `concept`; ADL 2 only in the definition's root node.
  const code = /^\s*concept\s*\[([^\]]+)\]/m.exec(text)?.[1]
    ?? /^\s*definition\s+[A-Z_]+\[([^\]]+)\]/m.exec(text)?.[1];
  const start = text.search(/\bterm_definitions\s*=/);
  if (!code || start < 0) return {};
  const defs = text.slice(start);
  const term = (lang) => {
    const at = defs.search(new RegExp(`\\["${reEsc(lang)}"\\]\\s*=\\s*<`));
    if (at < 0) return undefined;
    // ADL 1.4 wraps each language's terms in `items = < … >`; ADL 2 does not.
    const m = new RegExp(`\\["${reEsc(code)}"\\]\\s*=\\s*<([\\s\\S]*?)\\n\\s*>`).exec(defs.slice(at));
    if (!m) return undefined;
    const field = (k) => {
      const f = new RegExp(`\\b${k}\\s*=\\s*<"((?:[^"\\\\]|\\\\.)*)">`).exec(m[1]);
      return f ? adlString(f[1]).trim() : undefined;
    };
    return { name: field("text"), description: field("description"), language: lang };
  };
  return (preferred && preferred !== original && term(preferred)) || term(original ?? "en") || {};
}

// ---------- Archetype Designer .t.json ----------

function fromTJson(text, preferred) {
  const t = JSON.parse(text);
  const code = t.definition?.nodeId;
  const defs = t.terminology?.termDefinitions ?? {};
  const original = t.originalLanguage?.codeString;
  const lang = preferred && defs[preferred]?.[code] ? preferred : original ?? Object.keys(defs)[0];
  const term = defs[lang]?.[code] ?? {};
  return { name: t.templateId ?? prettify(term.text), description: term.description?.trim(), language: lang };
}

/** `visual_acuity_test` → `Visual acuity test`; leaves real names alone. */
function prettify(s) {
  if (!s || !/^[a-z0-9_]+$/.test(s)) return s;
  const w = s.replace(/_/g, " ");
  return w[0].toUpperCase() + w.slice(1);
}

// ---------- XML templates (.oet, .opt) ----------

const xmlText = (s) => s
  ?.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
  .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/&amp;/g, "&")
  .replace(/\s+/g, " ").trim();

/** Text of the first <tag> in `s`, or undefined when missing or empty. */
const firstTag = (s, tag) => xmlText(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`).exec(s)?.[1]) || undefined;

/** The template's own purpose, ignoring the placeholders tools fill in. */
function purposeOf(text) {
  const p = firstTag(firstTag(text, "description") ?? "", "purpose");
  return p && !/^(not specified|-|\.)$/i.test(p) ? p : undefined;
}

function fromOet(text) {
  // An .oet has no terminology of its own: its root node's text lives in the archetype.
  return { name: firstTag(text, "name"), description: purposeOf(text) };
}

function fromOpt(text) {
  const name = firstTag(text, "concept") ?? firstTag(firstTag(text, "template_id") ?? "", "value");
  const def = /<definition[\s>]/.exec(text);
  const rootCode = def ? firstTag(text.slice(def.index), "node_id") : undefined;
  let description;
  if (rootCode) {
    // The root archetype's own terms come after all its nested archetypes' terms.
    const re = new RegExp(`<term_definitions code="${reEsc(rootCode)}">([\\s\\S]*?)</term_definitions>`, "g");
    let last;
    for (const m of text.matchAll(re)) last = m[1];
    if (last) description = xmlText(/<items id="description">([\s\S]*?)<\/items>/.exec(last)?.[1]) || undefined;
  }
  return { name, description: description ?? purposeOf(text) };
}
