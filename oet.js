// Ocean Template Editor (.oet) templates, shown by grafting each archetype's
// view tree into the slot its filler names and applying the template's rules
// (occurrences, exclusions, renames, hide-on-form, value restrictions).
// ehrtslib v0.21's OET compiler can't fill slots without node ids (such as
// COMPOSITION.content), so this works on the view trees instead.

import { prepareAdl, toPlain, TermLookup, buildViewTree, languagesOf, mergeComments, addWtPaths, addAnnotations, annotationsByPath, adlAnnotations, v } from "./model.js?v=2026-12-09.32";

const FILLER_TAGS = new Set(["Content", "Items", "Item", "Context", "Activity", "Description"]);

const decode = (s) => String(s ?? "")
  .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");

function attrs(src) {
  const out = {};
  for (const m of src.matchAll(/([\w:]+)\s*=\s*"([^"]*)"/g)) out[m[1]] = decode(m[2]);
  return out;
}

/** Parse an OET into { name, rootArchetypeId, rules, fillers, meta }. */
export function parseOet(xml) {
  const text = String(xml).replace(/<!--[\s\S]*?-->/g, "");
  const doc = { name: undefined, rootArchetypeId: undefined, rules: [], fillers: [], meta: {} };
  const stack = []; // open elements: { tag, node }
  let textBuf = "";
  const re = /<(\/?)([\w:]+)([^>]*?)(\/?)>|([^<]+)/g;
  for (const m of text.matchAll(re)) {
    if (m[5] !== undefined) { textBuf += m[5]; continue; }
    const [, closing, rawTag, rest, selfClosing] = m;
    const tag = rawTag.replace(/^\w+:/, "");
    if (!closing) {
      const a = attrs(rest);
      const parent = stack.at(-1);
      let node = null;
      if (tag === "definition") {
        doc.rootArchetypeId = a.archetype_id;
        node = doc;
      } else if (FILLER_TAGS.has(tag) && a.archetype_id) {
        node = { archetypeId: a.archetype_id, path: a.path, name: a.name, conceptName: a.concept_name, min: num(a.min), max: num(a.max), rules: [], fillers: [] };
        (parent?.node?.fillers ?? doc.fillers).push(node);
      } else if (tag === "Rule") {
        node = { path: a.path, min: num(a.min), max: num(a.max), name: a.name, hide: a.hide_on_form === "true", includedValues: [], excludedValues: [], fillers: [] };
        (parent?.node?.rules ?? doc.rules).push(node);
      }
      stack.push({ tag, node: node ?? parent?.node ?? null, own: !!node });
      textBuf = "";
      if (selfClosing) stack.pop();
    } else {
      const top = stack.pop();
      const val = decode(textBuf.trim());
      const owner = stack.at(-1)?.node;
      if (top?.tag === "includedValues" && owner?.includedValues) owner.includedValues.push(val);
      else if (top?.tag === "excludedValues" && owner?.excludedValues) owner.excludedValues.push(val);
      else if (top?.tag === "name" && stack.length === 1 && !doc.name) doc.name = val;
      else if (["purpose", "use", "misuse", "lifecycle_state"].includes(top?.tag) && val) doc.meta[top.tag] ??= val;
      textBuf = "";
    }
  }
  // original_author name / organisation (<item><key>…</key><value>…</value></item>)
  const author = /<original_author>([\s\S]*?)<\/original_author>/.exec(text)?.[1] ?? "";
  for (const m of author.matchAll(/<key>([^<]*)<\/key>\s*<value>([^<]*)<\/value>/g)) doc.meta[`author_${m[1]}`] = decode(m[2]);
  return doc;
}

const num = (s) => (s === undefined || s === "" ? undefined : Number(s));

function fmtOcc(min, max, fallback) {
  if (min === undefined && max === undefined) return fallback;
  const [lo, hi] = (fallback ?? "0..*").split("..");
  return `${min ?? lo}..${max === undefined ? hi : max < 0 ? "*" : max}`;
}

/** path → { node, parent } for a view tree. */
function indexTree(tree) {
  const idx = new Map();
  const walk = (n, parent) => {
    if (n.path && !idx.has(n.path)) idx.set(n.path, { node: n, parent });
    for (const c of n.children ?? []) walk(c, n);
  };
  walk(tree, null);
  return idx;
}

function removeNode(parent, node) {
  if (!parent) return;
  parent.children = parent.children.filter((c) => c !== node);
}

/** Apply OET rules to one archetype's view tree (paths relative to its root). */
function applyRules(tree, rules, warnings, label) {
  for (const rule of rules) {
    const idx = indexTree(tree);
    const hit = idx.get(rule.path);
    const targets = hit ? [hit] : [];
    if (!hit && rule.max === 0) {
      // A structural node (e.g. ITEM_TREE) that the view lifts away: exclude everything under it.
      for (const [p, entry] of idx) if (p.startsWith(`${rule.path}/`)) targets.push(entry);
    }
    if (!targets.length) {
      if (rule.max === 0 || rule.name || rule.includedValues.length) warnings.push(`${label}: rule path not found ${rule.path}`);
      continue;
    }
    for (const { node, parent } of targets) {
      if (rule.max === 0) { removeNode(parent, node); continue; }
      if (rule.min !== undefined || rule.max !== undefined) node.occurrences = fmtOcc(rule.min, rule.max, node.occurrences);
      if (rule.name && rule.name !== node.label) { node.renamedFrom = node.label; node.label = rule.name; }
      if (rule.hide) node.hidden = true;
      if (rule.includedValues.length || rule.excludedValues.length) restrictValues(node, rule);
    }
  }
}

function restrictValues(node, rule) {
  const inc = rule.includedValues, exc = rule.excludedValues;
  const codeOf = (s) => s.replace(/^.*::/, "");
  let filtered = false;
  for (const d of node.dataTypes ?? []) {
    if (!d.codes?.length) continue;
    const before = d.codes.length;
    if (inc.length && d.codes.some((c) => inc.map(codeOf).includes(c.code))) d.codes = d.codes.filter((c) => inc.map(codeOf).includes(c.code));
    if (exc.length) d.codes = d.codes.filter((c) => !exc.map(codeOf).includes(c.code));
    filtered ||= d.codes.length !== before;
  }
  if (!filtered) {
    // Text constraints: list the allowed / excluded strings.
    const dt = node.dataTypes?.[0];
    if (dt) {
      if (inc.length) dt.details.push({ label: "Allowed values", items: [...inc] });
      if (exc.length) dt.details.push({ label: "Excluded values", items: [...exc] });
    }
  }
}

/**
 * Build the view tree for a parsed OET.
 * `archetypeText(id)` returns ADL text (or undefined); `lib` is ehrtslib.
 */
export function buildOetView(lib, oet, archetypeText, language) {
  const warnings = [];
  const parsed = new Map(); // id → plain archetype
  const getArch = (id) => {
    if (!parsed.has(id)) {
      const text = archetypeText(id);
      let arch = null;
      if (text) {
        try { arch = mergeComments(toPlain(lib.parser.parseAdl(prepareAdl(text)).archetype), text); }
        catch (e) { warnings.push(`${id}: ${String(e.message).slice(0, 200)}`); }
      }
      parsed.set(id, arch);
    }
    return parsed.get(id);
  };

  const languages = new Set();
  const treeFor = (id) => {
    const arch = getArch(id);
    if (!arch) return null;
    const langs = languagesOf(arch);
    langs.forEach((l) => languages.add(l));
    const terms = new TermLookup(arch.ontology, langs.includes(language) ? language : langs[0], langs[0]);
    const tree = buildViewTree(arch.definition, terms);
    // ADL 1.4: no occurrences means mandatory.
    const fill = (n) => { if (!n.group && !n.anonymous && !n.occurrences) n.occurrences = "1..1"; n.children.forEach(fill); };
    tree.children.forEach(fill);
    addAnnotations(tree, annotationsByPath(arch.annotations ? arch : { annotations: adlAnnotations(archetypeText(id)) }, terms.language, langs[0]));
    tree.archetypeId = id;
    return tree;
  };

  /** Fill an archetype tree's slots with its fillers (recursively), then apply its rules. */
  const assemble = (id, spec) => {
    const tree = treeFor(id);
    if (!tree) return null;
    // Group fillers by slot path, keeping order.
    const bySlot = new Map();
    for (const f of spec.fillers ?? []) {
      if (!bySlot.has(f.path)) bySlot.set(f.path, []);
      bySlot.get(f.path).push(f);
    }
    for (const [slotPath, fillers] of bySlot) {
      const idx = indexTree(tree);
      const hit = idx.get(slotPath);
      const built = fillers.map((f) => {
        const sub = assemble(f.archetypeId, f) ??
          // Archetype not found: keep a marker so the template's shape stays visible.
          { label: f.conceptName ?? f.archetypeId, archetypeId: f.archetypeId, missing: true, dataTypes: [], children: [] };
        sub.label = f.name || sub.label;
        if (f.name) sub.wtName = f.name;
        sub.occurrences = fmtOcc(f.min, f.max, hit?.node?.occurrences ?? "0..*");
        sub.path = `${slotPath}[${f.archetypeId}]`;
        return sub;
      });
      if (!hit) {
        warnings.push(`${id}: slot path not found ${slotPath}`);
        tree.children.push(...built);
        continue;
      }
      // Replace the slot (or the group holding an id-less slot) with its fillers.
      const { node, parent } = hit;
      if (node.slot && parent) {
        const i = parent.children.indexOf(node);
        parent.children.splice(i, 1, ...built);
      } else {
        node.children.push(...built);
      }
    }
    applyRules(tree, spec.rules ?? [], warnings, id);
    return tree;
  };

  const tree = assemble(oet.rootArchetypeId, oet);
  if (!tree) throw new Error(`The template's root archetype ${oet.rootArchetypeId} could not be loaded.`);
  tree.label = oet.name ?? tree.label;
  addWtPaths(tree);
  return { tree, warnings, languages: [...languages] };
}

export function oetMeta(oet) {
  const m = oet.meta ?? {};
  return {
    archetypeId: oet.name,
    lifecycle: m.lifecycle_state,
    author: { name: m.author_name, organisation: m.author_organisation },
    other: {},
    purpose: m.purpose, use: m.use, misuse: m.misuse,
    keywords: [], translations: [],
  };
}

export { v };
