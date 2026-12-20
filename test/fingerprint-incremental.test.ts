import { expect, test } from "bun:test";
import { buildBytes, loadBytes, type BuildOptions } from "@reekeer/sigdb";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendFingerprints } from "../scripts/fingerprints/incremental.ts";
import { CLASS_GROUPS, CLASS_INDEX, COMPONENT_GROUP, COMPONENT_INDEX, FILE_GROUPS, FINGERPRINT_SCHEMA, FUNCTION_GROUPS, FUNCTION_INDEX, fileKey } from "../src/refine/fingerprint.ts";

const release = (name: string) => {
  const file = { package: name, version: "1.0.0", file: "index.js", entry: true, specifier: name, names: ["generate"] };
  const key = fileKey(file);
  return {
    package: name, version: file.version,
    files: { [key]: { data: file, features: ["G:Map", "S:feature label"] } },
    functions: {
      [`${key}#0:generate`]: { data: { file: key, name: "generate", kind: "export" }, features: ["A:1", "P:get"], links: ["read"] },
      [`${key}#1:refresh`]: { data: { file: key, name: "refresh", kind: "local" }, features: ["P:has"], links: ["read", "schedule"] },
    },
    classes: { [`${key}#class:View`]: { data: { file: key, name: "View" }, features: ["P:render"] } },
  };
};
const existing = release("previous-release");
const added = release("new-widget");
const extraction = { schema: FINGERPRINT_SCHEMA, packages: [added] };

function fixture(options: Partial<BuildOptions> = {}) {
  return buildBytes(existing.files, {
    groups: FILE_GROUPS,
    indexes: {
      [FUNCTION_INDEX]: { rules: existing.functions, groups: FUNCTION_GROUPS },
      [CLASS_INDEX]: { rules: existing.classes, groups: CLASS_GROUPS },
      [COMPONENT_INDEX]: {
        rules: { "previous-release/PreviousCard": { data: { package: existing.package, name: "PreviousCard" }, [COMPONENT_GROUP]: ["PreviousCard"] } },
        groups: { [COMPONENT_GROUP]: {} },
      },
    },
    metadata: { schema: FINGERPRINT_SCHEMA, dataset: "unbundle library fingerprints", packages: [existing.package], provenance: { retained: true } },
    ...options,
  });
}

test("appends deterministically without changing old keys, pattern IDs or links", () => {
  const input = fixture();
  const { bytes, packages, files } = appendFingerprints(input, extraction);
  expect(packages).toBe(1);
  expect(files).toBe(1);
  expect(Buffer.from(bytes).equals(Buffer.from(appendFingerprints(input, extraction).bytes))).toBe(true);
  const old = loadBytes(input);
  const result = loadBytes(bytes);
  expect(result.metadata).toEqual({ ...old.metadata, packages: [added.package, existing.package] });
  expect(result.indexNames).toEqual(old.indexNames);
  expect(result.sectionDigests()[`index/${COMPONENT_INDEX}`]).toBe(old.sectionDigests()[`index/${COMPONENT_INDEX}`]);
  for (const name of old.indexNames) {
    const before = old.index(name);
    const after = result.index(name);
    expect(after.items.slice(0, before.items.length)).toEqual([...before.items]);
    for (let id = 0; id < before.patternTotal; id++) {
      const { itemIds, ...pattern } = after.pattern(id);
      const previous = before.pattern(id);
      expect({ ...pattern, itemIds: itemIds.filter((item) => item < before.items.length) }).toEqual({ ...previous, itemIds: [...previous.itemIds] });
    }
  }
  const hits = result.matchTokens("features", ["G:Map", "S:feature label"]);
  expect(hits.get(0)).toBe(2);
  expect(hits.get(1)).toBe(2);
});

test("rejects stale inputs, invalid ownership and format extensions instead of dropping rules", () => {
  const input = fixture();
  expect(() => appendFingerprints(input, { ...extraction, schema: 99 })).toThrow("Unsupported extraction schema");
  expect(() => appendFingerprints(input, { ...extraction, icons: {} })).toThrow("without --components or --icons");
  expect(() => appendFingerprints(input, { ...extraction, packages: [existing] })).toThrow("Base already contains package previous-release");
  expect(() => appendFingerprints(input, { ...extraction, packages: [added, added] })).toThrow("Extraction repeats package new-widget");
  expect(() => appendFingerprints(input, { ...extraction, packages: [{ ...added, classes: existing.classes }] })).toThrow("not owned by an added file");
  expect(() => appendFingerprints(fixture({ sections: { unsupported: { note: "Must not disappear" } } }), extraction)).toThrow("unsupported extra sections");
});

test("the command writes only a new output and leaves the base and existing outputs unchanged", async () => {
  const dir = await mkdtemp(join(tmpdir(), "unbundle-sigdb-incremental-"));
  const base = join(dir, "base.sigdb"), rules = join(dir, "rules.json"), out = join(dir, "new.sigdb");
  const script = join(import.meta.dir, "../scripts/fingerprints/incremental.ts");
  const run = (path: string) => Bun.spawnSync([process.execPath, script, "--base", base, "--rules", rules, "--out", path]);
  const input = fixture();
  try {
    await Bun.write(base, input);
    await Bun.write(rules, JSON.stringify(extraction));
    expect(run(base).stderr.toString()).toContain("Output already exists");
    const successful = run(out);
    expect(successful.stderr.toString()).toBe("");
    expect(successful.exitCode).toBe(0);
    expect(successful.stdout.toString()).toContain("1 new package");
    const beforeRetry = await Bun.file(out).bytes();
    expect(run(out).exitCode).not.toBe(0);
    expect(await Bun.file(out).bytes()).toEqual(beforeRetry);
    expect(Buffer.from(await Bun.file(base).bytes()).equals(Buffer.from(input))).toBe(true);
    await Bun.write(rules, JSON.stringify({ ...extraction, packages: [existing] }));
    const rejected = join(dir, "rejected.sigdb");
    expect(run(rejected).exitCode).not.toBe(0);
    expect(await Bun.file(rejected).exists()).toBe(false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
