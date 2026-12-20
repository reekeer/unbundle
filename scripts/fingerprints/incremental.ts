import { strict as assert } from "node:assert";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { buildBytes, loadBytes, validateBytes, type GroupConfig, type Index, type RuleDefinition, type Rules } from "@reekeer/sigdb";
import { CLASS_INDEX, COMPONENT_INDEX, FINGERPRINT_SCHEMA, FUNCTION_INDEX, fileKey } from "../../src/refine/fingerprint.ts";

const DATASET = "unbundle library fingerprints";
const INDEXES = ["main", FUNCTION_INDEX, CLASS_INDEX, COMPONENT_INDEX] as const;
type IndexName = (typeof INDEXES)[number];
const GROUPS: Record<IndexName, readonly string[]> = {
  main: ["features"],
  [FUNCTION_INDEX]: ["features", "links"],
  [CLASS_INDEX]: ["features"],
  [COMPONENT_INDEX]: ["names"],
};

function object(value: unknown, label: string): Record<string, unknown> {
  assert(value && typeof value === "object" && !Array.isArray(value), `${label} must be an object`);
  return value as Record<string, unknown>;
}

function text(value: unknown, label: string): string {
  assert(typeof value === "string" && value.length, `${label} must be a non-empty string`);
  return value;
}

function strings(value: unknown, label: string): string[] {
  assert(Array.isArray(value) && value.every((v) => typeof v === "string" && v.length), `${label} must be a list of non-empty strings`);
  return value;
}

function readDelta(input: unknown, previous: Set<string>) {
  const json = object(input, "Extraction");
  assert.equal(json.schema, FINGERPRINT_SCHEMA, "Unsupported extraction schema");
  assert(!("components" in json || "icons" in json), "Use extraction rules without --components or --icons");
  assert(Array.isArray(json.packages) && json.packages.length, "Extraction has no packages");
  const added = new Set<string>();
  const rules: Record<IndexName, Map<string, RuleDefinition>> = { main: new Map(), functions: new Map(), classes: new Map(), components: new Map() };
  for (const raw of json.packages) {
    const pkg = object(raw, "Package");
    const name = text(pkg.package, "Package name");
    const version = text(pkg.version, `${name} version`);
    assert(!previous.has(name), `Base already contains package ${name}`);
    assert(!added.has(name), `Extraction repeats package ${name}`);
    added.add(name);
    const files = new Set<string>();
    for (const [index, property] of [["main", "files"], [FUNCTION_INDEX, "functions"], [CLASS_INDEX, "classes"]] as const) {
      for (const [key, rawRule] of Object.entries(object(pkg[property], `${name} ${property}`))) {
        assert(!rules[index].has(key), `Duplicate ${index} rule: ${key}`);
        const rule = object(rawRule, `${index} rule ${key}`);
        for (const [group, values] of Object.entries(rule)) if (group !== "data") {
          assert(GROUPS[index].includes(group), `Unsupported ${index} rule group: ${group}`);
          strings(values, `${key} ${group}`);
        }
        const data = object(rule.data, `${key} data`);
        if (index === "main") {
          const file = text(data.file, `${key} file`);
          assert(data.package === name && data.version === version && typeof data.entry === "boolean" &&
            key === fileKey({ package: name, version, file }), `File rule does not match package/file: ${key}`);
          files.add(key);
        } else {
          const file = text(data.file, `${key} file owner`);
          text(data.name, `${key} symbol name`);
          assert(files.has(file) && key.startsWith(`${file}#`), `Symbol rule is not owned by an added file: ${key}`);
          if (index === FUNCTION_INDEX) assert(data.kind === "export" || data.kind === "local", `Unsupported function kind: ${key}`);
        }
        rules[index].set(key, rule);
      }
    }
    assert(files.size > 0, `Extraction contains no file rules for ${name}`);
  }
  return { added, rules };
}

function exportRules(index: Index, name: IndexName): Rules {
  const groups = index.items.map(() => new Map<string, string[]>());
  const firstSeen = index.items.map(() => new Set<string>());
  for (let id = 0; id < index.patternTotal; id++) {
    const pattern = index.pattern(id);
    const spec = index.groups.get(pattern.group);
    assert(GROUPS[name].includes(pattern.group) && spec?.kind === "list" && spec.match === "exact" && !spec.ignoreCase && !spec.trim,
      `Unsupported ${name} pattern group: ${pattern.group}`);
    assert(pattern.itemIds.length > 0, `Unlinked pattern in ${name}`);
    // Create groups in the order each rule introduced its first new pattern.
    // Reused patterns must not move an entire group ahead of that order.
    firstSeen[pattern.itemIds[0]!]!.add(pattern.group);
    for (const item of pattern.itemIds) {
      const byGroup = groups[item]!;
      let texts = byGroup.get(pattern.group);
      if (!texts) byGroup.set(pattern.group, texts = []);
      texts.push(pattern.text);
    }
  }
  return new Map(index.items.map((item, id) => {
    const ordered = new Map<string, unknown>([["data", item.data]]);
    for (const group of firstSeen[id]!) ordered.set(group, groups[id]!.get(group)!);
    for (const [group, values] of groups[id]!) if (!ordered.has(group)) ordered.set(group, values);
    return [item.key, ordered];
  }));
}

function groupConfig(index: Index): Map<string, GroupConfig> {
  return new Map([...index.groups].map(([key, spec]) => [key, {
    kind: spec.kind, match: spec.match, ignore_case: spec.ignoreCase, trim: spec.trim,
  }]));
}

function compareIndex(base: Index, built: Index, delta: Map<string, RuleDefinition>): void {
  const count = base.items.length;
  assert.deepEqual([...built.groups], [...base.groups], `${base.name} group configuration changed`);
  assert.equal(built.items.length, count + delta.size, `${base.name} item count differs`);
  for (let id = 0; id < count; id++) {
    assert.deepEqual(built.items[id], base.items[id], `${base.name} original item ${id} changed`);
  }
  const actual = built.items.slice(count).map(() => new Map<string, string[]>());
  for (let id = 0; id < built.patternTotal; id++) {
    const pattern = built.pattern(id);
    const originalItems = pattern.itemIds.filter((item) => item < count);
    if (id < base.patternTotal) {
      const old = base.pattern(id);
      assert.equal(pattern.group, old.group, `${base.name} original pattern group ${id} changed`);
      assert.equal(pattern.text, old.text, `${base.name} original pattern ${id} changed`);
      assert.deepEqual(originalItems, old.itemIds, `${base.name} original links for pattern ${id} changed`);
    } else assert.equal(originalItems.length, 0, `${base.name} new pattern links to an original item`);
    for (const item of pattern.itemIds) if (item >= count) {
      const byGroup = actual[item - count]!;
      let values = byGroup.get(pattern.group);
      if (!values) byGroup.set(pattern.group, values = []);
      values.push(pattern.text);
    }
  }
  assert(built.patternTotal >= base.patternTotal, `${base.name} original patterns were lost`);
  let newId = 0;
  for (const [key, rule] of delta) {
    assert.deepEqual(built.items[count + newId], { key, data: rule.data }, `${base.name} new item differs: ${key}`);
    const expected = new Map(Object.entries(rule).flatMap(([group, values]) =>
      group !== "data" && Array.isArray(values) && values.length ? [[group, [...new Set(values)].sort()] as const] : [],
    ));
    const received = new Map([...actual[newId]!.entries()].map(([group, values]) => [group, values.sort()]));
    assert.deepEqual(received, expected, `${base.name} new rule differs: ${key}`);
    newId++;
  }
}

/** Append new packages to an Unbundle exact-list SIGDB without remapping existing rule IDs. */
export function appendFingerprints(input: Uint8Array, extraction: unknown): { bytes: Uint8Array; packages: number; files: number } {
  const base = loadBytes(input, { verifyHash: true });
  assert(base.metadata.schema === FINGERPRINT_SCHEMA && base.metadata.dataset === DATASET, "Unsupported base fingerprint schema");
  assert.deepEqual(base.indexNames, [...INDEXES], "Unsupported base indexes");
  const sections = INDEXES.map((name) => `index/${name}`);
  const digests = base.sectionDigests();
  assert.deepEqual(Object.keys(digests), sections, "Base contains unsupported extra sections");
  const previous = strings(base.metadata.packages, "Base package metadata");
  assert.deepEqual(previous, [...new Set(previous)].sort(), "Base package metadata is not unique and sorted");
  const recorded = new Set(base.items.map((item) => text(object(item.data, "Base file data").package, "Base file package")));
  assert.deepEqual(recorded, new Set(previous), "Base file packages do not match package metadata");
  const { added, rules } = readDelta(extraction, recorded);
  const index = (name: IndexName) => {
    const old = base.index(name);
    for (const key of rules[name].keys()) assert(!old.item(key), `Base already has ${name} rule: ${key}`);
    return { rules: [exportRules(old, name), rules[name]], groups: groupConfig(old) };
  };
  const main = index("main");
  const metadata = { ...base.metadata, packages: [...previous, ...added].sort() };
  const bytes = buildBytes(main.rules, {
    groups: main.groups,
    indexes: { [FUNCTION_INDEX]: index(FUNCTION_INDEX), [CLASS_INDEX]: index(CLASS_INDEX), [COMPONENT_INDEX]: index(COMPONENT_INDEX) },
    metadata,
  });
  const validation = validateBytes(bytes, { verifyHash: true });
  assert(validation.ok, validation.errors.join("; "));
  const result = loadBytes(bytes, { verifyHash: true });
  assert.deepEqual(result.metadata, metadata, "Output metadata differs");
  assert.deepEqual(result.indexNames, [...INDEXES], "Output indexes differ");
  const outputDigests = result.sectionDigests();
  assert.deepEqual(Object.keys(outputDigests), sections, "Output contains unexpected sections");
  const components = `index/${COMPONENT_INDEX}`;
  assert.equal(outputDigests[components], digests[components], "Untouched component index differs");
  for (const name of INDEXES) compareIndex(base.index(name), result.index(name), rules[name]);
  return { bytes, packages: added.size, files: rules.main.size };
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({ options: { base: { type: "string" }, rules: { type: "string" }, out: { type: "string" } } });
    const { base, rules, out } = values;
    assert(base && rules && out, "Usage: bun run fingerprints:incremental --base <base.sigdb> --rules <rules.json> --out <new.sigdb>");
    assert(!existsSync(out), `Output already exists: ${out}`);
    const result = appendFingerprints(readFileSync(base), JSON.parse(readFileSync(rules, "utf8")));
    writeFileSync(out, result.bytes, { flag: "wx" });
    console.log(`Wrote ${out}: ${result.packages} new packages, ${result.files} new file rules`);
  } catch (error) {
    console.error(`fingerprints:incremental: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
