// Turns an archetype parsed by ehrtslib into a simple view model:
// a tree of clinical nodes (name, description, occurrences, data types,
// coded values, slots) plus the archetype's metadata.
// No DOM here, so it runs in the browser and in Node alike.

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

/** Text of a primitive constraint (C_STRING, C_INTEGER, C_DURATION, …). */
function fmtPrimitive(p) {
  const item = p?.item ?? p;
  if (!item) return undefined;
  if (Array.isArray(item.list)) return item.list.map((x) => (typeof x === "object" ? fmtInterval(x) ?? JSON.stringify(x) : x)).join(", ");
  const pat = v(item._pattern) ?? v(item.pattern);
  if (pat !== undefined) return String(pat);
  const range = fmtInterval(item.range ?? item);
  return range;
}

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

export class TermLookup {
  constructor(ontology, language, fallbackLanguage) {
    this.defs = ontology?.term_definitions ?? {};
    this.language = language;
    this.fallback = fallbackLanguage;
  }
  get(code) {
    if (!code) return undefined;
    return this.defs[this.language]?.[code] ?? this.defs[this.fallback]?.[code] ??
      Object.values(this.defs).map((bag) => bag?.[code]).find(Boolean);
  }
  text(code) {
    return this.get(code)?.text;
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
    const prop = v(o._property) ?? v(o.property);
    if (prop) dt.details.push(`property: ${o.property_terminology_id ?? "openehr"}::${prop}`);
    for (const q of o.list ?? []) {
      const units = v(q._units) ?? v(q.units);
      const parts = [units ? `units ${units}` : null];
      const mag = fmtInterval(q.magnitude);
      if (mag) parts.push(`range ${mag}`);
      const prec = fmtInterval(q.precision);
      if (prec) parts.push(`precision ${prec}`);
      dt.details.push(parts.filter(Boolean).join(" · "));
    }
  }

  // Generic: primitive constraints on the data type's attributes (magnitude, value, formalism …).
  for (const a of o.attributes ?? []) {
    const name = attrName(a);
    if (name === "defining_code" && type === "DV_CODED_TEXT") continue;
    for (const c of a.children ?? []) {
      const t = fmtPrimitive(c);
      if (t) dt.details.push(`${name}: ${t}`);
      else if (rmType(c) && !c.item) dt.details.push(`${name}: ${rmType(c)}`);
    }
  }
  return dt;
}

/** openEHR terminology codes that commonly appear in archetypes. */
export const OPENEHR_CODES = {
  // ISM states
  524: "initial", 526: "planned", 527: "postponed", 528: "cancelled", 529: "scheduled", 245: "active",
  530: "suspended", 531: "aborted", 532: "completed", 533: "expired",
  // event math functions
  144: "maximum", 145: "minimum", 146: "mean", 147: "change", 148: "total", 149: "variation",
  267: "mode", 268: "median", 521: "decrease", 522: "increase", 640: "actual",
  // composition category
  431: "persistent", 433: "event", 451: "episodic",
  // null flavours
  253: "unknown", 271: "no information", 272: "masked", 273: "not applicable",
};

function collectCodePhrase(cp, dt, terms) {
  const termId = v(cp.terminology_id) ?? v(cp._terminology_id);
  const list = cp.code_list ?? [];
  if (termId === "openehr") {
    const codes = list.length ? list : [v(cp._constraint) ?? v(cp.constraint)].filter(Boolean);
    for (const code of codes) dt.codes.push({ code: `openehr::${code}`, text: OPENEHR_CODES[code] ?? `openehr::${code}` });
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
    dt.details.push(`terminology${termId ? ` ${termId}` : ""}: ${t?.text ?? constraintRef}`);
  } else if (termId) {
    dt.details.push(`terminology: ${termId}${list.length ? ` [${list.join(", ")}]` : ""}`);
  }
}

function isSlot(o) {
  return Array.isArray(o?.includes) || Array.isArray(o?.excludes) || /SLOT/.test(o?.constructor?.name ?? "");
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
    description: t?.description,
    comment: t?.comment,
    rmType: rmType(o),
    nodeId: id,
    path: path || "/",
    occurrences: fmtOccurrences(o.occurrences),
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

/** Everything the page needs, from ADL text. `lib` is the ehrtslib parser bundle. */
export function analyse(lib, adlText, requestedLanguage) {
  adlText = prepareAdl(adlText);
  const result = lib.parseAdl(adlText);
  if (!result?.archetype) {
    return { errors: result?.errors?.length ? result.errors : ["The parser returned no archetype."], warnings: result?.warnings ?? [] };
  }
  const arch = toPlain(result.archetype);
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

// ---------- Templates (from an ehrtslib Web Template) ----------

const WT_DATA = /^(DV_|CODE_PHRASE$|PARTY_PROXY$|STRING$)/;

/** Web Template validation range → `0..<1000`, `>=0`. */
function fmtWtRange(r) {
  if (!r) return undefined;
  const has = (x) => x !== undefined && x !== null;
  if (has(r.min) && has(r.max)) {
    if (r.min === r.max) return String(r.min);
    return `${r.minOp === ">" ? ">" : ""}${r.min}..${r.maxOp === "<" ? "<" : ""}${r.max}`;
  }
  if (has(r.min)) return `${r.minOp ?? ">="}${r.min}`;
  if (has(r.max)) return `${r.maxOp ?? "<="}${r.max}`;
  return undefined;
}

/**
 * One data type from a Web Template leaf.
 * `ordinalsFor(node)` supplies DV_ORDINAL/DV_SCALE items (value, code, text), which
 * ehrtslib's Web Template leaves unlabelled (ordinal) or empty (scale).
 */
function wtDataType(n, lang, ordinalsFor) {
  const dt = { type: n.rmType, details: [], codes: [] };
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
        dt.details.push(`terminology: ${inp.terminology.replace(/^terminology:\/\//, "")}`);
      }
      continue;
    }
    if (n.rmType === "DV_QUANTITY" && inp.suffix === "unit") {
      for (const u of list) {
        const parts = [`units ${u.value}`];
        const range = fmtWtRange(u.validation?.range);
        if (range) parts.push(`range ${range}`);
        const prec = fmtWtRange(u.validation?.precision);
        if (prec) parts.push(`precision ${prec}`);
        dt.details.push(parts.join(" · "));
      }
      continue;
    }
    if (n.rmType === "DV_QUANTITY" && inp.suffix === "magnitude") {
      // Ranges are repeated per unit; only show here when there are no units.
      if (!(n.inputs ?? []).some((i) => i.suffix === "unit" && i.list?.length)) {
        const range = fmtWtRange(inp.validation?.range);
        if (range) dt.details.push(`magnitude ${range}`);
      }
      continue;
    }
    const label = inp.suffix ?? "value";
    const range = fmtWtRange(inp.validation?.range);
    if (range) dt.details.push(`${label}: ${range}`);
    if (inp.validation?.pattern) dt.details.push(`${label} pattern: ${inp.validation.pattern}`);
    if (list.length && inp.type === "TEXT" && !["unit", "terminology"].includes(inp.suffix)) {
      dt.details.push(`${label}: ${list.map((x) => x.label ?? x.value).join(", ")}`);
    }
    if (inp.defaultValue !== undefined && inp.suffix !== "unit") dt.details.push(`default ${label}: ${inp.defaultValue}`);
  }
  return dt;
}

/**
 * View tree (same shape as for archetypes) from an ehrtslib Web Template.
 * Options: language, showContext (RM context fields such as time, language, subject),
 * ordinalsFor(node).
 */
export function fromWebTemplate(wt, { language, showContext = false, ordinalsFor } = {}) {
  const lang = language ?? wt.defaultLanguage;
  const conv = (n) => {
    const isData = WT_DATA.test(n.rmType ?? "");
    const node = {
      label: n.localizedNames?.[lang] ?? n.localizedName ?? n.name,
      description: n.localizedDescriptions?.[lang],
      rmType: n.rmType,
      nodeId: n.nodeId,
      path: n.aqlPath,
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
      node.children = kids.map(conv);
    }
    return node;
  };
  return conv(wt.tree);
}

// ---------- Mind map ----------

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const DT_SHORT = (t) => t.replace(/^DV_/, "").replace(/_/g, " ").toLowerCase();

const MM_DT_FAMILY = (t) =>
  /CODED|ORDINAL|SCALE|CODE_PHRASE|BOOLEAN/.test(t) ? "coded" : /QUANTITY|COUNT|PROPORTION|DURATION/.test(t) ? "quantity" : /DATE|TIME/.test(t) ? "time" : "text";

/**
 * Markmap data (INode) built from the view tree; content is HTML.
 * Each label carries its description in `data-desc` (shown as a hover tooltip by the page),
 * and each code list / slot list is one boxed node rather than a fan of loose leaves.
 */
export function toMindmapData(tree, opts = {}) {
  const { showValues = true, showCodes = false } = opts;
  const codeOf = (c) => String(c.code).replace(/^(openehr|local)::/, "");
  const tip = (n) => {
    const parts = [n.description, n.renamedFrom ? `Archetype name: ${n.renamedFrom}` : null, n.archetypeId ? n.archetypeId : null,
      ...(n.dataTypes ?? []).flatMap((d) => d.details.map((x) => `${DT_SHORT(d.type)}: ${x}`))];
    const text = parts.filter((p) => p && p !== "@ internal @" && p !== n.label).join("\n");
    return text ? ` data-desc="${esc(text)}"` : "";
  };
  const conv = (n) => {
    const name = n.group ? `<i>${esc(n.label)}</i>` : `<b>${esc(n.label)}</b>`;
    const bits = [`<span class="mm-label"${tip(n)}>${name}</span>`];
    if (n.dataTypes?.length) bits.push(`<span class="mm-meta">${esc(n.dataTypes.map((d) => DT_SHORT(d.type)).join(" | "))}</span>`);
    if (n.occurrences && n.occurrences !== "0..1" && n.occurrences !== "1..1" && !n.group) bits.push(`<span class="mm-meta">[${esc(n.occurrences)}]</span>`);
    if (n.slot) bits.push(`<span class="mm-meta">slot</span>`);
    if (n.missing) bits.push(`<span class="mm-meta">not found</span>`);
    const children = (n.children ?? []).map(conv);
    if (showValues) {
      for (const d of n.dataTypes ?? []) {
        if (!d.codes?.length) continue;
        const rows = d.codes.map((c) => {
          const desc = c.description && c.description !== c.text ? ` data-desc="${esc(c.description)}"` : "";
          return `<div class="mm-code"${desc}>${c.value !== undefined ? `<span class="mm-val">${esc(c.value)}</span>` : ""}${showCodes && c.code ? `<span class="mm-ccode">${esc(codeOf(c))}::</span>` : ""}${esc(c.text)}</div>`;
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
 * Turn a GitHub/Codeberg page link into a URL a browser may fetch (CORS-enabled).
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
  return { fetchUrl: s, viewUrl: s };
}

const encPath = (p) => p.split("/").map(encodeURIComponent).join("/");
