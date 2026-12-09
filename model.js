// Turns an archetype parsed by ehrtslib into a simple view model:
// a tree of clinical nodes (name, description, occurrences, data types,
// coded values, slots) plus the archetype's metadata.
// No DOM here, so it runs in the browser and in Node alike.

import { OPENEHR_TERMS } from "./openehr-terminology.js?v=2026-12-09.42";
/** RM structures that add nesting but no clinical meaning: their items are lifted up. */
const STRUCTURAL = new Set(["ITEM_TREE", "ITEM_LIST", "ITEM_SINGLE", "ITEM_TABLE", "HISTORY"]);

/** Plain-object copy of the parsed model (getters/Maps flattened). */
export function toPlain(obj) {
  return JSON.parse(JSON.stringify(obj, (_k, v) => (v instanceof Map ? Object.fromEntries(v) : v)));
}

/** Unwrap ehrtslib's `{ value }` / `{ _value: { value } }` wrappers. */
export function v(x) {
  if (x == null || typeof x !== "object") return x;
  if ("value" in x) return v(x.value);
  if ("_value" in x) return v(x._value);
  return x;
}

const rmType = (o) => v(o?._rm_type_name) ?? v(o?.rm_type_name);
const nodeIdOf = (o) => v(o?._node_id) ?? v(o?.node_id);
const attrName = (a) => v(a?._rm_attribute_name) ?? v(a?.rm_attribute_name);

export function fmtOccurrences(occ) {
  if (!occ) return undefined;
  const lo = occ.lower ?? 0;
  const unbounded = v(occ._upper_unbounded) === true || occ.upper_unbounded === true;
  const hi = unbounded ? "*" : (occ.upper ?? "*");
  return `${lo}..${hi}`;
}

/** Format an interval such as a magnitude range: `0..<1000`, `>=0`. */
export function fmtInterval(iv) {
  if (!iv || typeof iv !== "object") return undefined;
  const hasLo = iv.lower !== undefined && iv.lower !== null;
  const hasHi = iv.upper !== undefined && iv.upper !== null;
  const loInc = iv.lower_included !== false;
  const hiInc = iv.upper_included !== false;
  if (hasLo && hasHi) {
    if (iv.lower === iv.upper && loInc && hiInc) return String(iv.lower);
    return `${loInc ? "" : ">"}${iv.lower}..${hiInc ? "" : "<"}${iv.upper}`;
  }
  if (hasLo) return `${loInc ? ">=" : ">"}${iv.lower}`;
  if (hasHi) return `${hiInc ? "<=" : "<"}${iv.upper}`;
  return undefined;
}

// ---------- Allowed-value groups (wt2xt style) ----------
// A data type's `details` are labelled groups such as { label: "Valid units", items: [...] },
// or plain strings for notes ("Other text/coded text allowed").

const group = (label, items) => ({ label, items: items.filter((x) => x !== undefined && x !== null && x !== "") });
const pushGroup = (dt, label, items) => { const g = group(label, items); if (g.items.length) dt.details.push(g); };

/** One line of text for a detail (mind-map tooltip, Markdown). */

/** wt2xt-style range: `>= 0 and < 1000`, `>= 0`, `<= 10`; a single value is returned as `= x`. */
export function ivWords(iv) {
  if (!iv || typeof iv !== "object") return undefined;
  const has = (x) => x !== undefined && x !== null;
  const lo = iv.lower, hi = iv.upper;
  const loInc = iv.lower_included !== false, hiInc = iv.upper_included !== false;
  if (has(lo) && has(hi) && lo === hi && loInc && hiInc) return `= ${lo}`;
  const parts = [];
  if (has(lo)) parts.push(`${loInc ? ">=" : ">"} ${lo}`);
  if (has(hi)) parts.push(`${hiInc ? "<=" : "<"} ${hi}`);
  return parts.length ? parts.join(" and ") : undefined;
}

/** Web Template validation range in the same words. */
function wtRangeWords(r) {
  if (!r) return undefined;
  const has = (x) => x !== undefined && x !== null;
  if (has(r.min) && has(r.max) && r.min === r.max && (r.minOp ?? ">=") === ">=" && (r.maxOp ?? "<=") === "<=") return `= ${r.min}`;
  const parts = [];
  if (has(r.min)) parts.push(`${r.minOp ?? ">="} ${r.min}`);
  if (has(r.max)) parts.push(`${r.maxOp ?? "<="} ${r.max}`);
  return parts.length ? parts.join(" and ") : undefined;
}

/** `= 2` → `2 decimal places`; a span → `0 to 2 decimal places`. */
function precisionWords(words) {
  if (!words) return undefined;
  const m = /^= (\S+)$/.exec(words);
  if (m) return `${m[1]} decimal place${m[1] === "1" ? "" : "s"}`;
  return `decimal places ${words}`;
}

/** A unit line: `mm[Hg] (>= 0 and < 1000, 0 decimal places)`. */
function unitLine(units, range, precision) {
  const extra = [range, precisionWords(precision)].filter(Boolean).join(", ");
  return `${units}${extra ? ` (${extra})` : ""}`;
}

const DURATION_DATE = { Y: "years", M: "months", W: "weeks", D: "days" };
const DURATION_TIME = { H: "hours", M: "minutes", S: "seconds" };

/** ISO 8601 duration pattern (`PYMWDTHMS`, `PWDTH/|>=PT0H|`) → { units, range }. */
export function durationPattern(pattern) {
  const [pat, rangePart] = String(pattern).split("/");
  const m = /^P([YMWD]*)(?:T([HMS]*))?$/i.exec(pat.trim());
  if (!m) return { units: [], range: undefined, raw: pattern };
  const units = [...(m[1] ?? "")].map((c) => DURATION_DATE[c.toUpperCase()])
    .concat([...(m[2] ?? "")].map((c) => DURATION_TIME[c.toUpperCase()]));
  let range;
  const r = /\|\s*(.+?)\s*\|/.exec(rangePart ?? "");
  if (r) {
    const body = r[1];
    const span = /^(>)?\s*([^.]+?)\s*\.\.\s*(<)?\s*(.+)$/.exec(body);
    range = span ? `${span[1] ? ">" : ">="} ${span[2]} and ${span[3] ? "<" : "<="} ${span[4]}` : body.replace(/^(>=|<=|>|<)\s*/, "$1 ");
  }
  return { units: units.filter(Boolean), range };
}

/** Parts of a primitive constraint: list values, pattern, range (in words), assumed value. */
function primParts(p) {
  const item = p?.item ?? p;
  if (!item || typeof item !== "object") return {};
  const list = Array.isArray(item.list) ? item.list.map((x) => (typeof x === "object" ? ivWords(x) ?? JSON.stringify(x) : String(x))) : undefined;
  const pattern = v(item._pattern) ?? v(item.pattern);
  const range = list ? undefined : ivWords(item.range ?? item);
  const assumed = v(item._assumed_value) ?? v(item.assumed_value);
  return { list, pattern: pattern === undefined ? undefined : String(pattern), range, assumed };
}

const cap = (s) => String(s).charAt(0).toUpperCase() + String(s).slice(1).replace(/_/g, " ");

/** Make slot include/exclude regexes readable: archetype ids, `any`. */
export function cleanSlotPattern(pat) {
  if (!pat) return [];
  return String(pat)
    .split("|")
    .map((s) =>
      s
        .replace(/\(-\[a-zA-Z0-9_\]\+\)\*/g, "")
        .replace(/\\\./g, ".")
        .replace(/^\.\*$/, "any")
        .replace(/\.\*/g, "*")
        .trim()
    )
    .filter(Boolean);
}

// ---------- Term bindings ----------

/** Where a bound code can be looked up, by terminology. */
const BINDING_URL = {
  "SNOMED-CT": (c) => `http://snomed.info/id/${encodeURIComponent(c)}`,
  LOINC: (c) => `https://loinc.org/${encodeURIComponent(c)}/`,
};

/**
 * One binding, from its terminology key and value: `SNOMED-CT(2003)::364090009` (ADL 1.4),
 * a URI (`http://snomed.info/id/364090009`, ADL 2), or a CODE_PHRASE object.
 * Returns { terminology, code, label, title, url }.
 */
export function parseBinding(terminologyKey, value) {
  let term, code, uri;
  if (value && typeof value === "object") {
    term = v(value.terminology_id?.value) ?? v(value.terminology_id) ?? v(value._terminology_id);
    code = v(value.code_string) ?? v(value._code_string);
    uri = v(value.value);
  } else {
    const s = String(value ?? "").trim().replace(/^\[|\]$/g, "");
    const m = /^([^:\s]+?)::(.+)$/.exec(s);
    if (m) [, term, code] = m;
    else uri = s;
  }
  if (uri && !code) {
    const m = /^https?:\/\/(snomed\.info\/id|loinc\.org|openehr\.org\/id)\/([^/?#]+)/i.exec(uri);
    if (m) {
      term = { "snomed.info/id": "SNOMED-CT", "loinc.org": "LOINC", "openehr.org/id": "openehr" }[m[1].toLowerCase()];
      code = decodeURIComponent(m[2]);
    }
  }
  term = String(term ?? terminologyKey ?? "").trim();
  // "SNOMED-CT(2003)" → "SNOMED-CT"; the version stays in the tooltip.
  const base = term.replace(/\(.*\)$/, "").replace(/^SNOMED[-_ ]?CT$/i, "SNOMED-CT");
  if (!code) return { terminology: base, label: uri || base, title: uri || base, url: /^https?:/i.test(uri ?? "") ? uri : undefined };
  const rubric = base === "openehr" ? OPENEHR_CODES[code] : undefined;
  return {
    terminology: base,
    code,
    label: `${base}::${code}${rubric ? ` ${rubric}` : ""}`,
    title: [`${term}::${code}`, uri].filter(Boolean).join(" · "),
    url: /^https?:/i.test(uri ?? "") ? uri : BINDING_URL[base]?.(code),
  };
}

/** An ontology's (or terminology's) `term_bindings` as code-or-path → bindings. */
export function bindingIndex(ontology) {
  const out = new Map();
  for (const [termKey, bag] of Object.entries(ontology?.term_bindings ?? {})) {
    const items = bag?.items ?? bag;
    if (!items || typeof items !== "object") continue;
    for (const [key, value] of Object.entries(items)) {
      const k = key.replace(/\/$/, "") || "/";
      for (const one of Array.isArray(value) ? value : [value]) {
        const b = parseBinding(termKey, one);
        if (b.label) out.set(k, mergeBindings(out.get(k), [b]));
      }
    }
  }
  return out;
}

/** Two binding lists joined without repeats; undefined when both are empty. */
export function mergeBindings(a, b) {
  const all = [...(a ?? []), ...(b ?? [])];
  const seen = new Set();
  const out = all.filter((x) => !seen.has(x.label) && seen.add(x.label));
  return out.length ? out : undefined;
}

export class TermLookup {
  constructor(ontology, language, fallbackLanguage) {
    this.defs = ontology?.term_definitions ?? {};
    this.language = language;
    this.fallback = fallbackLanguage;
    this.bindingIndex = bindingIndex(ontology);
  }
  /** Term bindings of a node or value: by its code, and by its path (ADL 1.4 can bind either). */
  bindings(code, path) {
    return mergeBindings(this.bindingIndex.get(code), path ? this.bindingIndex.get(path) : undefined);
  }
  get(code) {
    if (!code) return undefined;
    return this.defs[this.language]?.[code] ?? this.defs[this.fallback]?.[code] ??
      Object.values(this.defs).map((bag) => bag?.[code]).find(Boolean);
  }
  text(code) {
    return this.get(code)?.text;
  }
  /** The term's text in the archetype's original language (web template ids come from it). */
  originalText(code) {
    return code ? this.defs[this.fallback]?.[code]?.text : undefined;
  }
}

/** Describe one data-type constraint under an ELEMENT's `value`. */
function describeDataType(o, terms) {
  const type = rmType(o) ?? "?";
  const dt = { type, details: [], codes: [] };

  if (type === "DV_CODED_TEXT") {
    const cp = (o.attributes ?? []).find((a) => attrName(a) === "defining_code")?.children?.[0];
    if (cp) collectCodePhrase(cp, dt, terms);
  } else if (type === "CODE_PHRASE") {
    collectCodePhrase(o, dt, terms);
  } else if (type === "DV_ORDINAL" || type === "DV_SCALE") {
    for (const item of o.list ?? []) {
      const code = v(item.symbol?._code_string) ?? v(item.symbol?.code_string);
      const t = terms.get(code);
      dt.codes.push({ value: v(item._value) ?? v(item.value), code, text: t?.text ?? code, description: t?.description });
    }
  } else if (type === "DV_QUANTITY") {
    const units = (o.list ?? []).map((q) => {
      const u = v(q._units) ?? v(q.units);
      return u === undefined ? undefined : unitLine(u, ivWords(q.magnitude), ivWords(q.precision));
    });
    pushGroup(dt, "Valid units", units);
  }

  // Primitive constraints on the data type's attributes (magnitude, value, formalism …).
  for (const a of o.attributes ?? []) {
    const name = attrName(a);
    if (name === "defining_code" && type === "DV_CODED_TEXT") continue;
    const main = name === "value" || name === "magnitude";
    for (const c of a.children ?? []) {
      const { list, pattern, range, assumed } = primParts(c);
      if (type === "DV_DURATION" && main && pattern && /^-?P(\d|T\d)/.test(pattern)) {
        // A single duration value (e.g. a 24-hour average's width), not a pattern.
        pushGroup(dt, "Fixed value", [pattern]);
      } else if (type === "DV_DURATION" && main && pattern) {
        const d = durationPattern(pattern);
        if (d.units.length) pushGroup(dt, "Allowed units", d.units.length === 7 ? ["any"] : d.units);
        else pushGroup(dt, "Pattern", [pattern]);
        pushGroup(dt, "Range", [d.range]);
      } else if (pattern) {
        pushGroup(dt, main ? "Pattern" : `${cap(name)} pattern`, [pattern]);
      }
      if (list) pushGroup(dt, main ? "Allowed values" : cap(name), list);
      if (range) {
        const fixed = /^= (.*)$/.exec(range);
        pushGroup(dt, fixed ? (main ? "Fixed value" : `${cap(name)} (fixed)`) : main ? "Range" : `${cap(name)} range`, [fixed ? fixed[1] : range]);
      }
      if (assumed !== undefined) pushGroup(dt, main ? "Default value" : `Default ${name.replace(/_/g, " ")}`, [String(assumed)]);
      if (!list && !pattern && !range && rmType(c) && !c.item) pushGroup(dt, cap(name), [rmType(c)]);
    }
  }

  // Default (assumed) value of the whole data type, e.g. a coded text or a quantity.
  const av = o.assumed_value ?? o._assumed_value;
  if (av && typeof av === "object") {
    const code = v(av.code_string) ?? v(av._code_string) ?? v(av.defining_code?.code_string);
    const text = code ? terms.get(code)?.text ?? code : av.magnitude !== undefined ? `${av.magnitude} ${v(av.units) ?? ""}`.trim() : v(av.value) ?? v(av);
    pushGroup(dt, "Default value", [text === undefined ? undefined : String(text)]);
  } else if (av !== undefined && av !== null) {
    pushGroup(dt, "Default value", [String(v(av))]);
  }

  if (type === "DV_QUANTITY") {
    const prop = v(o._property) ?? v(o.property);
    if (prop) pushGroup(dt, "Property", [openehrTerm(prop, v(o.property_terminology_id) ?? "openehr")]);
  }
  // Bindings of local value codes (at0004 → SNOMED-CT::…).
  for (const c of dt.codes) {
    if (c.code && !/::/.test(String(c.code))) c.bindings = terms.bindings?.(String(c.code));
  }
  return dt;
}

/** openEHR terminology code → rubric (all groups), from the bundled openEHR Terminology. */
export const OPENEHR_CODES = Object.fromEntries(Object.entries(OPENEHR_TERMS).map(([code, [rubric]]) => [code, rubric]));

/** `openehr::125::Pressure`: the views hide the `openehr::125::` part unless Paths is ticked. */
export const openehrTerm = (code, terminology = "openehr") =>
  `${terminology}::${code}::${(terminology === "openehr" && OPENEHR_CODES[code]) || ""}`.replace(/::$/, "");

/** Splits `openehr::125::Pressure` into its code prefix and its text. */
export const splitTerm = (s) => {
  const m = /^([\w.-]+::[\w.-]+::)(.+)$/s.exec(s);
  return m ? { code: m[1], text: m[2] } : { code: "", text: s };
};
/** A detail as text, with term codes kept only when asked for. */
export const detailText = (d, showCodes = true) => {
  const t = (x) => (showCodes ? x : splitTerm(x).text);
  return typeof d === "string" ? d : `${d.label}: ${d.items.map(t).join("; ")}`;
};

function collectCodePhrase(cp, dt, terms) {
  const termId = v(cp.terminology_id) ?? v(cp._terminology_id);
  const list = cp.code_list ?? [];
  if (termId === "openehr") {
    const codes = list.length ? list : [v(cp._constraint) ?? v(cp.constraint)].filter(Boolean);
    for (const code of codes) dt.codes.push({ code: `openehr::${code}`, text: OPENEHR_CODES[code] ?? code });
    return;
  }
  if (termId === "local" && list.length) {
    for (const code of list) {
      const t = terms.get(code);
      dt.codes.push({ code, text: t?.text ?? code, description: t?.description });
    }
    return;
  }
  const constraintRef = v(cp._constraint) ?? v(cp.constraint);
  if (constraintRef) {
    const t = terms.get(constraintRef) ?? terms.get(`ac${constraintRef}`);
    pushGroup(dt, "Terminology", [`${termId ? `${termId}: ` : ""}${t?.text ?? constraintRef}`]);
  } else if (termId) {
    pushGroup(dt, "Terminology", [`${termId}${list.length ? ` [${list.join(", ")}]` : ""}`]);
  }
}

function isSlot(o) {
  return Array.isArray(o?.includes) || Array.isArray(o?.excludes) || /SLOT/.test(o?.constructor?.name ?? "");
}

/**
 * The archetype slots (allow_archetype) an archetype's definition declares:
 * [{ path, code, attribute, includes: [regex source], excludes: [regex source], occurrences }].
 * `path` is the slot's own archetype path (…/items[at1025]); `attribute` the path of the
 * attribute it sits in (…/items), which is where a template puts the archetypes filling it.
 */
export function archetypeSlots(definition) {
  const out = [];
  const raw = (list) => (list ?? []).map((x) => v(x?.constraint?._pattern) ?? v(x?.constraint?.pattern) ?? v(x?.expression)).filter(Boolean).map(String);
  const walk = (o, path, depth) => {
    if (!o || depth > 60) return;
    for (const a of o.attributes ?? []) {
      const name = attrName(a);
      for (const c of a.children ?? []) {
        const id = nodeIdOf(c);
        const cpath = `${path}/${name}${id ? `[${id}]` : ""}`;
        if (isSlot(c)) {
          out.push({ path: cpath, code: id, attribute: `${path}/${name}`, includes: raw(c.includes), excludes: raw(c.excludes), occurrences: fmtOccurrences(c.occurrences) });
        } else {
          walk(c, cpath, depth + 1);
        }
      }
    }
  };
  walk(definition, "", 0);
  return out;
}

/**
 * Build the view tree from the definition.
 * Each node: { label, description, comment, rmType, nodeId, path, occurrences,
 *              dataTypes[], slot?, group?, children[] }
 */
export function buildViewTree(definition, terms) {
  const root = makeNode(definition, "", terms);
  root.children = childrenOf(definition, "", terms, true);
  return root;
}

function makeNode(o, path, terms) {
  const id = nodeIdOf(o);
  const t = terms.get(id);
  return {
    label: t?.text ?? rmType(o) ?? "?",
    wtName: terms.originalText?.(id),
    description: t?.description,
    comment: t?.comment,
    rmType: rmType(o),
    nodeId: id,
    path: path || "/",
    occurrences: fmtOccurrences(o.occurrences),
    bindings: terms.bindings?.(id, path || "/"),
    dataTypes: [],
    children: [],
  };
}

/** Children of a node; top-level RM attributes (data, protocol, state, …) become group nodes. */
function childrenOf(o, path, terms, topLevel = false) {
  const out = [];
  for (const a of o.attributes ?? []) {
    const name = attrName(a);
    const kids = [];
    for (const c of a.children ?? []) {
      const id = nodeIdOf(c);
      const cpath = `${path}/${name}${id ? `[${id}]` : ""}`;
      kids.push(...visit(c, cpath, terms));
    }
    if (!kids.length) continue;
    if (topLevel || !isTransparentAttr(o, name)) {
      out.push({ group: true, label: name, rmType: "attribute", path: `${path}/${name}`, dataTypes: [], children: kids });
    } else {
      out.push(...kids);
    }
  }
  return out;
}

/** Inside clinical nodes we only label attributes that are not the usual containers. */
function isTransparentAttr(o, name) {
  return ["items", "events", "data", "value", "description"].includes(name) || STRUCTURAL.has(rmType(o));
}

function visit(o, path, terms) {
  const type = rmType(o);
  const id = nodeIdOf(o);

  if (isSlot(o)) {
    const node = makeNode(o, path, terms);
    node.slot = {
      includes: (o.includes ?? []).flatMap((x) => cleanSlotPattern(v(x?.constraint?._pattern) ?? v(x?.constraint?.pattern) ?? v(x?.expression))),
      excludes: (o.excludes ?? []).flatMap((x) => cleanSlotPattern(v(x?.constraint?._pattern) ?? v(x?.constraint?.pattern) ?? v(x?.expression))),
    };
    if (!terms.get(id)) node.label = `${type} slot`;
    return [node];
  }

  if (STRUCTURAL.has(type)) {
    // Lift the structure's items/events straight into the parent.
    const out = [];
    for (const a of o.attributes ?? []) {
      for (const c of a.children ?? []) {
        const cid = nodeIdOf(c);
        out.push(...visit(c, `${path}/${attrName(a)}${cid ? `[${cid}]` : ""}`, terms));
      }
    }
    return out;
  }

  if (type === "ISM_TRANSITION") {
    // A pathway step: show the ISM state (and transition) it maps to, not the coded-text plumbing.
    const node = makeNode(o, path, terms);
    const codeOf = (attr) => {
      const dv = (o.attributes ?? []).find((a) => attrName(a) === attr)?.children?.[0];
      const cp = (dv?.attributes ?? []).find((a) => attrName(a) === "defining_code")?.children?.[0];
      const code = cp?.code_list?.[0] ?? v(cp?._constraint) ?? v(cp?.constraint);
      return code ? OPENEHR_CODES[code] ?? code : undefined;
    };
    node.ism = { state: codeOf("current_state"), transition: codeOf("transition") };
    return [node];
  }

  if (type === "ELEMENT") {
    const node = makeNode(o, path, terms);
    for (const a of o.attributes ?? []) {
      const name = attrName(a);
      if (name === "value") node.dataTypes.push(...(a.children ?? []).map((c) => describeDataType(c, terms)));
      else if (name === "null_flavour") continue;
      else if (name === "name") node.nameConstraint = (a.children ?? []).map((c) => describeDataType(c, terms));
    }
    return [node];
  }

  if (id) {
    const node = makeNode(o, path, terms);
    node.children = childrenOf(o, path, terms);
    return [node];
  }

  // Unnamed complex objects (e.g. a DV_* under ACTIVITY.timing): show as a data type on a pseudo node.
  if (type && /^DV_|^CODE_PHRASE$/.test(type)) {
    return [{ label: type, rmType: type, path, dataTypes: [describeDataType(o, terms)], children: [], anonymous: true }];
  }
  // Otherwise recurse transparently.
  return childrenOf(o, path, terms);
}

/** Archetype metadata for the header panel. */
export function buildMeta(arch, language, sourceText) {
  const desc = arch.description ?? {};
  const details = desc.details?.[language] ?? desc.details?.[originalLanguage(arch)] ?? Object.values(desc.details ?? {})[0] ?? {};
  const idFromSource = sourceText?.match(/^\s*(openEHR-[A-Za-z0-9_]+-[A-Za-z0-9_]+\.[A-Za-z0-9_\-]+\.v[0-9][\w.\-]*)\s*$/m)?.[1];
  const translations = Object.entries(arch.translations ?? {}).map(([lang, t]) => ({
    language: lang,
    author: t?.author?.name,
    organisation: t?.author?.organisation,
  }));
  return {
    archetypeId: idFromSource ?? v(arch.archetype_id),
    lifecycle: v(desc.lifecycle_state?._code_string) ?? v(desc.lifecycle_state),
    author: desc.original_author ?? {},
    otherContributors: desc.other_contributors ?? [],
    other: desc.other_details ?? {},
    purpose: details.purpose,
    use: details.use,
    misuse: details.misuse,
    keywords: details.keywords ?? [],
    copyright: details.copyright,
    translations,
  };
}

export function originalLanguage(arch) {
  return v(arch.original_language?._code_string) ?? v(arch.original_language?.code_string) ?? "en";
}

export function languagesOf(arch) {
  const langs = Object.keys(arch.ontology?.term_definitions ?? {});
  const orig = originalLanguage(arch);
  return [orig, ...langs.filter((l) => l !== orig)];
}

/**
 * Prepare ADL text for ehrtslib v0.21:
 * - normalise line endings;
 * - rewrite ADL 1.4 ordinal/scale shorthand (`1|[local::at0010],` lines), which
 *   its 1.4→2 converter passes through but its ADL 2 parser rejects, into the
 *   ADL 2 tuple form it does read. Real-valued items become DV_SCALE.
 */
export function prepareAdl(text) {
  const item = String.raw`[ \t]*(-?\d+(?:\.\d+)?)\|\[([\w.\-]+)::([\w.\-]+)\][ \t]*(?:,|;[ \t]*-?\d+(?:\.\d+)?)?[ \t]*(?:--[^\n]*)?\n`;
  const block = new RegExp(`^([ \\t]*)(?=-?\\d)(?:${item})+`, "gm");
  return String(text)
    .replace(/\r\n?/g, "\n")
    // `|>-10.0..<10.0|` loses its minus sign in v0.21's interval reader; `|> -10.0..` does not.
    .replace(/\|(>=|<=|>|<)-(?=\d)/g, "|$1 -")
    .replace(/\.\.(<=|<)-(?=\d)/g, "..$1 -")
    .replace(block, (whole, ind) => {
      const items = [...whole.matchAll(/(-?\d+(?:\.\d+)?)\|\[([\w.\-]+)::([\w.\-]+)\]/g)];
      const isScale = items.some((m) => m[1].includes("."));
      const rows = items.map((m) => `${ind}\t\t[{${isScale && !m[1].includes(".") ? `${m[1]}.0` : m[1]}}, {[${m[3]}]}]`).join(",\n");
      return `${ind}${isScale ? "DV_SCALE" : "DV_ORDINAL"} matches {\n${ind}\t[value, symbol] matches {\n${rows}\n${ind}\t}\n${ind}}\n`;
    });
}

// ---------- Comments ----------
// ehrtslib 0.21 drops term comments when it parses ADL (1.4 or 2), so they are read
// from the term_definitions section of the source text.

/** ADL text → { language: { code: comment } }. */
export function adlComments(text) {
  const src = String(text ?? "");
  const start = src.search(/\bterm_definitions\s*=/);
  if (start < 0) return {};
  const rest = src.slice(start);
  const end = rest.search(/\n\s*(term_bindings|constraint_definitions|constraint_bindings|value_sets|terminology_extracts|annotations|rules|component_terminologies)\b|\n(terminology|ontology|annotations|rules)\b/);
  const section = end > 0 ? rest.slice(0, end) : rest;
  const out = {};
  let lang, code;
  const re = /\["([^"]+)"\]\s*=\s*<|\bcomment\s*=\s*<"((?:[^"\\]|\\.)*)">/g;
  for (const m of section.matchAll(re)) {
    if (m[1] !== undefined) {
      if (/^(at|id|ac)[\d.]+$/.test(m[1])) code = m[1];
      else if (/^[a-z]{2,3}(-[A-Za-z0-9]+)?$/.test(m[1])) { lang = m[1]; code = undefined; }
      continue;
    }
    const c = m[2].replace(/\\(["\\])/g, "$1").replace(/\s+/g, " ").trim();
    if (lang && code && c && c !== "*") (out[lang] ??= {})[code] = c;
  }
  return out;
}

/** The archetype id from the ADL header (`archetype (adl_version=1.4) <id>`). */
export function adlArchetypeId(text) {
  return /^\s*(?:archetype|template|template_overlay|operational_template)\b[^\n]*\n\s*([A-Za-z][\w-]*-[\w]+-[\w]+\.[\w-]+\.v[\w.-]*)/m.exec(String(text ?? ""))?.[1];
}

/** Put comments from the source text back into a plain archetype's term definitions. */
export function mergeComments(arch, text) {
  const defs = arch?.ontology?.term_definitions ?? arch?.terminology?.term_definitions;
  if (!defs) return arch;
  for (const [lang, bag] of Object.entries(adlComments(text))) {
    for (const [code, c] of Object.entries(bag)) {
      const t = defs[lang]?.[code];
      if (t && !t.comment) t.comment = c;
    }
  }
  return arch;
}

/** Everything the page needs, from ADL text. `lib` is the ehrtslib parser bundle. */
export function analyse(lib, adlText, requestedLanguage) {
  adlText = prepareAdl(adlText);
  const result = lib.parseAdl(adlText);
  if (!result?.archetype) {
    return { errors: result?.errors?.length ? result.errors : ["The parser returned no archetype."], warnings: result?.warnings ?? [] };
  }
  const arch = mergeComments(toPlain(result.archetype), adlText);
  const languages = languagesOf(arch);
  const orig = languages[0];
  const language = languages.includes(requestedLanguage) ? requestedLanguage : orig;
  const terms = new TermLookup(arch.ontology, language, orig);
  const tree = buildViewTree(arch.definition, terms);
  // In ADL 1.4 an object with no `occurrences` is mandatory (1..1).
  if (result.detectedVersion === "1.4") {
    const fill = (n) => { if (!n.group && !n.anonymous && !n.occurrences) n.occurrences = "1..1"; n.children.forEach(fill); };
    tree.children.forEach(fill);
  }
  addWtPaths(tree);
  addAnnotations(tree, annotationsByPath(arch.annotations ? arch : { annotations: adlAnnotations(adlText) }, language, orig));
  const meta = buildMeta(arch, language, adlText);
  return {
    errors: result.errors ?? [],
    warnings: result.warnings ?? [],
    detectedVersion: result.detectedVersion,
    languages,
    language,
    meta,
    tree,
  };
}

// ---------- Annotations ----------

const plainValue = (x) => (typeof x === "string" ? x : v(x?.value) ?? v(x) ?? JSON.stringify(x));

/**
 * An archetype's annotations for one language as path → { key: value }.
 * ADL 2 nests them as documentation → language → path → items; ADL 1.4 adds `items` levels.
 */
export function annotationsByPath(arch, language, fallback) {
  const out = new Map();
  let doc = arch?.annotations;
  doc = doc?.documentation ?? doc?.items ?? doc;
  if (!doc || typeof doc !== "object") return out;
  const bag = doc[language] ?? doc[fallback] ?? Object.values(doc)[0];
  for (const [path, kv] of Object.entries(bag?.items ?? bag ?? {})) {
    const items = kv?.items ?? kv;
    if (!items || typeof items !== "object") continue;
    const clean = Object.fromEntries(Object.entries(items).map(([k, x]) => [k, plainValue(x)]));
    if (Object.keys(clean).length) out.set(path.replace(/\/$/, "") || "/", clean);
  }
  return out;
}

/**
 * The annotations section read from ADL text, as nested objects (documentation/items levels kept).
 * ehrtslib drops ADL 1.4 annotations, so this is the fallback.
 */
export function adlAnnotations(text) {
  const m = /^annotations\b[^\S\n]*(=\s*<)?/m.exec(text ?? "");
  if (!m) return undefined;
  const root = {};
  const stack = [root];
  let depth = m[1] ? 1 : 0;
  const re = /\["((?:[^"\\]|\\.)*)"\]\s*=\s*<\s*"((?:[^"\\]|\\.)*)"\s*>|\["((?:[^"\\]|\\.)*)"\]\s*=\s*<|(\w+)\s*=\s*<|(>)|^(\w+)\s*$/gm;
  re.lastIndex = m.index + m[0].length;
  const un = (x) => x.replace(/\\(.)/g, "$1");
  for (let t; (t = re.exec(text)); ) {
    const top = stack[stack.length - 1];
    if (t[1] !== undefined) top[un(t[1])] = un(t[2]);
    else if (t[3] !== undefined || t[4] !== undefined) {
      const k = t[3] !== undefined ? un(t[3]) : t[4];
      stack.push((top[k] = {}));
      depth++;
    } else if (t[5]) {
      stack.pop(); depth--;
      if (depth <= 0 || !stack.length) break;
    } else if (t[6] && depth === 0 && t[6] !== "annotations") break; // next section (ADL 2 style, no "= <")
  }
  return Object.keys(root).length ? root : undefined;
}

/** Puts annotations on the nodes they name (or the nearest node above, e.g. for …/value paths). */
export function addAnnotations(tree, byPath) {
  if (!byPath?.size) return tree;
  const nodes = new Map();
  const walk = (n) => { if (n.path && !n.group) nodes.set(n.path, n); (n.children ?? []).forEach(walk); };
  walk(tree);
  for (const [path, kv] of byPath) {
    let p = path, node = nodes.get(p);
    while (!node && p.includes("/")) { p = p.slice(0, p.lastIndexOf("/")) || "/"; node = nodes.get(p); if (p === "/") break; }
    node ??= tree;
    node.annotations = { ...(node.annotations ?? {}), ...kv };
  }
  return tree;
}

// ---------- Web template (FLAT) paths ----------

/** A web template node id: the name in lower snake case (Blood pressure → blood_pressure). */
export const wtId = (name) =>
  String(name ?? "")
    .replace(/[æÆ]/g, "ae").replace(/[øØ]/g, "o").replace(/ß/g, "ss")
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "node";

const repeats = (occ) => /\.\.(\*|[2-9]|\d\d+)$/.test(occ ?? "");

/**
 * Adds `wtPath` (e.g. blood_pressure/any_event:0/systolic) to a view tree that has none,
 * naming nodes the way web template tools do. Group rows (data, protocol …) add no step,
 * repeating nodes get :0, and a repeated name among siblings gets _2, _3 ….
 */
export function addWtPaths(tree) {
  const walk = (n, base) => {
    const seen = new Map();
    for (const c of n.children ?? []) {
      if (c.group) { walk(c, base); continue; }
      let id = wtId(c.wtName ?? c.label);
      const k = (seen.get(id) ?? 0) + 1;
      seen.set(id, k);
      if (k > 1) id += `_${k}`;
      c.wtPath = `${base}/${id}${repeats(c.occurrences) ? ":0" : ""}`;
      walk(c, c.wtPath);
    }
  };
  if (!tree || tree.wtPath) return tree;
  tree.wtPath = wtId(tree.wtName ?? tree.label);
  walk(tree, tree.wtPath);
  return tree;
}

// ---------- Templates (from an ehrtslib Web Template) ----------

const WT_DATA = /^(DV_|CODE_PHRASE$|PARTY_PROXY$|STRING$)/;

/**
 * One data type from a Web Template leaf.
 * `ordinalsFor(node)` supplies DV_ORDINAL/DV_SCALE items (value, code, text), which
 * ehrtslib's Web Template leaves unlabelled (ordinal) or empty (scale).
 */
const WT_DURATION_SUFFIX = { year: "years", month: "months", week: "weeks", day: "days", hour: "hours", minute: "minutes", second: "seconds" };

function wtDataType(n, lang, ordinalsFor) {
  const dt = { type: n.rmType, details: [], codes: [] };
  const durationUnits = [];
  if (n.rmType === "DV_ORDINAL" || n.rmType === "DV_SCALE") {
    const items = ordinalsFor?.(n);
    if (items?.length) { dt.codes.push(...items); return dt; }
  }
  for (const inp of n.inputs ?? []) {
    const list = inp.list ?? [];
    if (inp.type === "CODED_TEXT") {
      if (list.length) {
        for (const x of list) {
          const text = x.localizedLabels?.[lang] ?? x.label ??
            (inp.terminology === "openehr" ? OPENEHR_CODES[x.value] : undefined) ?? x.value;
          dt.codes.push({
            code: x.value, text, value: x.ordinal,
            description: x.localizedDescriptions?.[lang] ?? x.description,
          });
        }
      } else if (inp.terminology) {
        pushGroup(dt, "Terminology", [inp.terminology.replace(/^terminology:\/\//, "")]);
      }
      if (inp.listOpen) dt.details.push("Other text/coded text allowed");
      if (inp.defaultValue !== undefined) {
        const hit = list.find((x) => x.value === inp.defaultValue);
        pushGroup(dt, "Default value", [hit ? hit.localizedLabels?.[lang] ?? hit.label ?? hit.value : String(inp.defaultValue)]);
      }
      continue;
    }
    if (n.rmType === "DV_QUANTITY" && inp.suffix === "unit") {
      pushGroup(dt, "Valid units", list.map((u) => unitLine(u.value, wtRangeWords(u.validation?.range), wtRangeWords(u.validation?.precision))));
      if (inp.defaultValue !== undefined) pushGroup(dt, "Default unit", [String(inp.defaultValue)]);
      continue;
    }
    if (n.rmType === "DV_QUANTITY" && inp.suffix === "magnitude") {
      // Ranges are repeated per unit; only show here when there are no units.
      if (!(n.inputs ?? []).some((i) => i.suffix === "unit" && i.list?.length)) pushGroup(dt, "Range", [wtRangeWords(inp.validation?.range)]);
      if (inp.defaultValue !== undefined) pushGroup(dt, "Default value", [String(inp.defaultValue)]);
      continue;
    }
    if (WT_DURATION_SUFFIX[inp.suffix]) {
      const r = wtRangeWords(inp.validation?.range);
      durationUnits.push(`${WT_DURATION_SUFFIX[inp.suffix]}${r ? ` (${r})` : ""}`);
      if (inp.defaultValue !== undefined) pushGroup(dt, `Default ${WT_DURATION_SUFFIX[inp.suffix]}`, [String(inp.defaultValue)]);
      continue;
    }
    const main = !inp.suffix || inp.suffix === "value" || inp.suffix === "magnitude";
    const range = wtRangeWords(inp.validation?.range);
    if (range) {
      const fixed = /^= (.*)$/.exec(range);
      pushGroup(dt, fixed ? (main ? "Fixed value" : `${cap(inp.suffix)} (fixed)`) : main ? "Range" : `${cap(inp.suffix)} range`, [fixed ? fixed[1] : range]);
    }
    if (inp.validation?.pattern) pushGroup(dt, main ? "Pattern" : `${cap(inp.suffix)} pattern`, [inp.validation.pattern]);
    if (list.length && inp.type === "TEXT" && !["unit", "terminology"].includes(inp.suffix)) {
      pushGroup(dt, main ? "Allowed values" : cap(inp.suffix), list.map((x) => x.localizedLabels?.[lang] ?? x.label ?? x.value));
    }
    if (inp.listOpen && inp.type === "TEXT") dt.details.push("Other text allowed");
    if (inp.defaultValue !== undefined) pushGroup(dt, main ? "Default value" : `Default ${inp.suffix}`, [String(inp.defaultValue)]);
  }
  if (durationUnits.length) dt.details.unshift(group("Allowed units", durationUnits));
  return dt;
}

/**
 * View tree (same shape as for archetypes) from an ehrtslib Web Template.
 * Options: language, showContext (RM context fields such as time, language, subject),
 * ordinalsFor(node).
 */
export function fromWebTemplate(wt, { language, showContext = false, ordinalsFor } = {}) {
  const lang = language ?? wt.defaultLanguage;
  const conv = (n, base) => {
    const repeating = n.max === -1 || n.max > 1;
    const wtPath = base === undefined ? n.id : `${base}/${n.id}${repeating ? ":0" : ""}`;
    const isData = WT_DATA.test(n.rmType ?? "");
    const node = {
      label: n.localizedNames?.[lang] ?? n.localizedName ?? n.name,
      description: n.localizedDescriptions?.[lang],
      rmType: n.rmType,
      nodeId: n.nodeId,
      path: n.aqlPath,
      wtPath,
      occurrences: `${n.min ?? 0}..${n.max === -1 || n.max === undefined ? "*" : n.max}`,
      dataTypes: [],
      children: [],
      context: !!n.inContext,
    };
    if (/^openEHR-/.test(n.nodeId ?? "")) node.archetypeId = n.nodeId;
    if (n.annotations && Object.keys(n.annotations).length) node.annotations = n.annotations;
    const kids = (n.children ?? []).filter((c) => showContext || !c.inContext);
    if (isData) {
      node.dataTypes.push(wtDataType(n, lang, ordinalsFor));
    } else if (n.rmType === "ELEMENT" && kids.length && kids.every((c) => WT_DATA.test(c.rmType ?? ""))) {
      // A choice of data types: the children are the alternatives.
      node.dataTypes.push(...kids.map((c) => wtDataType(c, lang, ordinalsFor)));
    } else {
      node.children = groupByRmAttribute(n, kids.map((c) => conv(c, wtPath)));
    }
    return node;
  };
  return conv(wt.tree);
}

const ENTRY_RM = /^(OBSERVATION|EVALUATION|INSTRUCTION|ACTION|ADMIN_ENTRY|GENERIC_ENTRY)$/;

/**
 * The Web Template drops the RM attributes between an entry and its content (data,
 * state, protocol, activities, description, ism_transition). Put them back as group
 * nodes, as the archetype view does, from each child's path: every attribute under an
 * entry, and `state` under an event. RM context fields (time, subject …) stay as they are.
 */
function groupByRmAttribute(wtNode, children) {
  const isEntry = ENTRY_RM.test(wtNode.rmType ?? "");
  const isEvent = /EVENT$/.test(wtNode.rmType ?? "") && wtNode.rmType !== "EVENT_CONTEXT";
  if (!isEntry && !isEvent) return children;
  const base = (wtNode.aqlPath ?? "").replace(/\/$/, "");
  const attrOf = (c) => {
    if (c.context || !c.path?.startsWith(`${base}/`)) return undefined;
    const rest = c.path.slice(base.length);
    // An event the Web Template left out: its state still belongs under "state".
    if (isEntry && /^\/data(\[[^\]]*\])?\/events(\[[^\]]*\])?\/state\b/.test(rest)) return "state";
    const name = /^\/([a-z_]+)/.exec(rest)?.[1];
    return isEntry || name === "state" ? name : undefined;
  };
  const out = [];
  const groups = new Map();
  for (const c of children) {
    const name = attrOf(c);
    if (!name) { out.push(c); continue; }
    let g = groups.get(name);
    if (!g) {
      g = { group: true, label: name, rmType: "attribute", path: `${base}/${name}`, dataTypes: [], children: [] };
      groups.set(name, g);
      out.push(g);
    }
    g.children.push(c);
  }
  return out;
}

// ---------- Mind map ----------

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const DT_SHORT = (t) => t.replace(/^DV_/, "").replace(/_/g, " ").toLowerCase().replace(/^./, (c) => c.toUpperCase());

const MM_DT_FAMILY = (t) =>
  /CODED|ORDINAL|SCALE|CODE_PHRASE|BOOLEAN/.test(t) ? "coded" : /QUANTITY|COUNT|PROPORTION|DURATION/.test(t) ? "quantity" : /DATE|TIME/.test(t) ? "time" : "text";

/**
 * Markmap data (INode) built from the view tree; content is HTML.
 * Each label carries its description in `data-desc` (shown as a hover tooltip by the page),
 * and each code list / slot list is one boxed node rather than a fan of loose leaves.
 */
export function toMindmapData(tree, opts = {}) {
  const { showValues = true, showCodes = false, showOccurrences = true, showTypes = true, showArchetypeIds = true } = opts;
  const shortId = (id) => String(id).replace(/^openEHR-(EHR-)?/, "");
  const codeOf = (c) => String(c.code).replace(/^local::/, "");
  const tip = (n) => {
    const desc = n.description && !/^(\*|@ internal @)$/.test(n.description.trim()) && n.description !== n.label ? n.description : null;
    const parts = [desc, n.comment ? `Comment: ${n.comment}` : null, n.renamedFrom ? `Archetype name: ${n.renamedFrom}` : null,
      n.archetypeId ? n.archetypeId : null,
      ...(n.dataTypes ?? []).flatMap((d) => d.details.map((x) => detailText(x, showCodes)))];
    const text = parts.filter(Boolean).join("\n\n");
    return text ? ` data-desc="${esc(text)}"` : "";
  };
  // Badges for archetype roots (solid) and slots (dashed), after FilesetToMarkmap.py.
  const nameHtml = (n) => {
    if (n.group) return `<i>${esc(n.label)}</i>`;
    if (n.slotGroup || n.slot) return `<span class="mm-badge slot">${esc(n.label)}</span>`;
    if (n.archetypeId) return `<span class="mm-badge">${esc(n.label)}</span>`;
    return `<b>${esc(n.label)}</b>`;
  };
  // One allowed code goes inline ("= Oral"), not in a box of its own.
  const single = (n) => (n.dataTypes?.length === 1 && n.dataTypes[0].codes?.length === 1 ? n.dataTypes[0].codes[0] : null);
  const conv = (n) => {
    const bits = [`<span class="mm-label"${tip(n)}>${nameHtml(n)}</span>`];
    if (showOccurrences && n.occurrences && !n.group) bits.push(`<span class="mm-occ">${esc(n.occurrences)}</span>`);
    if (showTypes && n.dataTypes?.length) bits.push(`<span class="mm-meta">${esc(n.dataTypes.map((d) => DT_SHORT(d.type)).join(" | "))}</span>`);
    if (n.slotGroup) bits.push(`<span class="mm-meta">${n.slotGroup.count} alternatives</span>`);
    if (n.slot) bits.push(`<span class="mm-meta">open slot</span>`);
    if (n.missing) bits.push(`<span class="mm-meta">not found</span>`);
    const one = showValues ? single(n) : null;
    if (one) bits.push(`<span class="mm-one">= ${showCodes && one.code ? `<span class="mm-ccode">${esc(codeOf(one))}::</span>` : ""}${esc(one.text)}</span>`);
    if (showArchetypeIds && n.archetypeId) bits.push(`<br><span class="mm-arch">${esc(shortId(n.archetypeId))}</span>`);
    // Nodes the template removes (0..0) are left out, as the script does.
    const children = (n.children ?? []).filter((c) => c.occurrences !== "0..0").map(conv);
    if (showValues) {
      for (const d of n.dataTypes ?? []) {
        if (!d.codes?.length || one) continue;
        const rows = d.codes.map((c) => {
          const desc = c.description && c.description !== c.text ? ` data-desc="${esc(c.description)}"` : "";
          return `<div class="mm-code"${desc}>${c.value !== undefined ? `<span class="mm-val">[${esc(c.value)}]</span>` : ""}${showCodes && c.code ? `<span class="mm-ccode">${esc(codeOf(c))}::</span>` : ""}${esc(c.text)}</div>`;
        }).join("");
        children.push({ content: `<div class="mm-box" data-family="${MM_DT_FAMILY(d.type)}">${rows}</div>`, children: [] });
      }
      if (n.slot) {
        const rows = (n.slot.includes.length ? n.slot.includes : ["any"]).map((i) => `<div class="mm-code">${esc(i)}</div>`).join("");
        children.push({ content: `<div class="mm-box" data-family="slot">${rows}</div>`, children: [] });
      }
    }
    return { content: bits.join(" "), children };
  };
  return conv(tree);
}

/** Same tree as Markdown (paste into Markmap, Xmind, Obsidian …). */
export function toMarkdown(tree, meta) {
  const lines = [`# ${tree.label}`, ""];
  if (meta?.archetypeId) lines.push(`<!-- ${meta.archetypeId} -->`, "");
  const walk = (n, depth) => {
    const pad = "  ".repeat(depth);
    let line = `${pad}- ${n.group ? `*${n.label}*` : `**${n.label}**`}`;
    if (n.dataTypes?.length) line += ` — ${n.dataTypes.map((d) => DT_SHORT(d.type)).join(" | ")}`;
    if (n.occurrences && !n.group) line += ` [${n.occurrences}]`;
    lines.push(line);
    for (const d of n.dataTypes ?? []) for (const c of d.codes ?? []) lines.push(`${pad}  - ${c.value !== undefined ? c.value + " · " : ""}${c.text}`);
    if (n.slot) for (const inc of n.slot.includes) lines.push(`${pad}  - slot: ${inc}`);
    for (const ch of n.children ?? []) walk(ch, depth + 1);
  };
  for (const ch of tree.children ?? []) walk(ch, 0);
  return lines.join("\n");
}

// ---------- Source URLs ----------

/**
 * Turn a GitHub/GitLab/Codeberg page link into a URL a browser may fetch (CORS-enabled).
 * Returns { fetchUrl, viewUrl, host, owner, repo, ref, path }.
 * Note: a ref that contains "/" cannot be told apart from the path in blob links;
 * the first segment is taken as the ref.
 */
export function resolveSourceUrl(input) {
  const s = String(input ?? "").trim();
  let u;
  try { u = new URL(s); } catch { return { fetchUrl: s, viewUrl: s }; }
  const parts = u.pathname.split("/").filter(Boolean).map(decodeURIComponent);

  if (u.hostname === "github.com" && parts.length >= 5 && (parts[2] === "blob" || parts[2] === "raw")) {
    const [owner, repo, , ref, ...rest] = parts;
    const path = rest.join("/");
    return { host: "github", owner, repo, ref, path, fetchUrl: `https://raw.githubusercontent.com/${owner}/${repo}/${ref}/${encPath(path)}`, viewUrl: s };
  }
  if (u.hostname === "raw.githubusercontent.com" && parts.length >= 4) {
    let [owner, repo, ref, ...rest] = parts;
    if (ref === "refs" && (rest[0] === "heads" || rest[0] === "tags")) { ref = rest[1]; rest = rest.slice(2); }
    const path = rest.join("/");
    return { host: "github", owner, repo, ref, path, fetchUrl: s, viewUrl: `https://github.com/${owner}/${repo}/blob/${ref}/${encPath(path)}` };
  }
  if (u.hostname === "codeberg.org" && parts.length >= 6 && (parts[2] === "src" || parts[2] === "raw") && ["branch", "tag", "commit"].includes(parts[3])) {
    const [owner, repo, , , ref, ...rest] = parts;
    const path = rest.join("/");
    return {
      host: "codeberg", owner, repo, ref, path,
      // The plain /raw/ URLs send no CORS header; the API's raw endpoint does.
      fetchUrl: `https://codeberg.org/api/v1/repos/${owner}/${repo}/raw/${encPath(path)}?ref=${encodeURIComponent(ref)}`,
      viewUrl: `https://codeberg.org/${owner}/${repo}/src/${parts[3]}/${ref}/${encPath(path)}`,
    };
  }
  if (u.hostname === "gitlab.com") {
    // gitlab.com/<group>[/<subgroup>…]/<project>/-/blob|raw/<ref>/<path>
    const dash = parts.indexOf("-");
    if (dash >= 2 && (parts[dash + 1] === "blob" || parts[dash + 1] === "raw") && parts.length >= dash + 4) {
      const owner = parts.slice(0, dash - 1).join("/");
      const repo = parts[dash - 1];
      const ref = parts[dash + 2];
      const path = parts.slice(dash + 3).join("/");
      return {
        host: "gitlab", owner, repo, ref, path,
        // The plain /-/raw/ URLs send no CORS header; the API's raw endpoint does.
        fetchUrl: gitlabRawUrl(owner, repo, ref, path),
        viewUrl: `https://gitlab.com/${owner}/${repo}/-/blob/${ref}/${encPath(path)}`,
      };
    }
  }
  return { fetchUrl: s, viewUrl: s };
}

const encPath = (p) => p.split("/").map(encodeURIComponent).join("/");

/** GitLab API id of a project: its full path, URL-encoded. */
export const gitlabProjectId = (owner, repo) => encodeURIComponent(`${owner}/${repo}`);

/** CORS-enabled URL of a file's contents on gitlab.com. */
export const gitlabRawUrl = (owner, repo, ref, path) =>
  `https://gitlab.com/api/v4/projects/${gitlabProjectId(owner, repo)}/repository/files/${encodeURIComponent(path)}/raw?ref=${encodeURIComponent(ref)}`;
