import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { trackedPackages } from "../scripts/fingerprints/extract.ts";
import { entryExports, identifyModule, loadFingerprints, packageVersions, printModule } from "../src/refine/fingerprint.ts";
import provenance from "./fingerprint-data-provenance.json";

const names = new Set(provenance.map((entry) => entry.package));
// Set this to a prepopulated node_modules with the exact archived packages in the provenance file.
const modules = process.env.UNBUNDLE_TEST_FINGERPRINT_DATA_MODULES;

test("the shipped base contains the verified data and UI packages at their recorded versions", async () => {
  const { packages } = trackedPackages();
  const database = await loadFingerprints();
  const versions = packageVersions(database);
  for (const entry of provenance) {
    expect(packages.filter((name) => name === entry.package)).toEqual([entry.package]);
    expect(versions.get(entry.package)).toBe(entry.version);
    expect(entryExports(database, entry.package, true, entry.version)).toContain(entry.export);
  }
});

async function minify(file: string): Promise<string> {
  const output = await Bun.build({
    entrypoints: [file], format: "esm", target: "browser", minify: true,
    external: ["*"], define: { "process.env.NODE_ENV": '"production"' },
  });
  if (!output.success || !output.outputs[0]) throw new Error(output.logs.map(String).join("\n"));
  return output.outputs[0].text();
}

test.skipIf(!modules)("published minified artifacts match the shipped database without claiming similar app code", async () => {
  const input = resolve(modules!);
  const database = await loadFingerprints();
  for (const entry of provenance) {
    const packageDir = join(input, entry.package);
    const manifest = await Bun.file(join(packageDir, "package.json")).json();
    expect([manifest.name, manifest.version]).toEqual([entry.package, entry.version]);
    for (const artifact of entry.artifacts) {
      const code = await minify(join(packageDir, artifact));
      expect(identifyModule(printModule(code), database)?.package).toBe(entry.package);
    }
  }

  const samples = [
    `import Fuse from "fuse.js";
      export function searchNotes(items, query) {
        return new Fuse(items, { keys: ["title"], includeScore: true }).search(query).map(({ item, score }) => ({ id: item.id, score }));
      }`,
    `import Dexie from "dexie";
      import { openDB } from "idb";
      export async function noteCount(name, useDexie) {
        if (useDexie) { const store = new Dexie(name); store.version(1).stores({ notes: "id" }); return store.table("notes").count(); }
        const store = await openDB(name, 1, { upgrade(db) { db.createObjectStore("notes"); } });
        return store.count("notes");
      }`,
    `import { List } from "react-window";
      import { Virtuoso } from "react-virtuoso";
      export function createRows(React, items, compact) {
        const render = (i) => React.createElement("p", { key: items[i].id }, items[i].title);
        return compact ? React.createElement(List, { rowCount: items.length, rowHeight: 24, rowComponent: ({ index }) => render(index) })
          : React.createElement(Virtuoso, { totalCount: items.length, itemContent: render });
      }`,
    `import { useForm } from "@tanstack/react-form";
      import { FormApi } from "@tanstack/form-core";
      import Select from "react-select";
      export function useCategoryFilter(options) {
        const form = useForm({ defaultValues: { category: null } });
        const groups = options.filter(({ label }) => label.length > 0);
        return { form, groups, Select, makeStandaloneForm: () => new FormApi({ defaultValues: { category: null } }) };
      }`,
  ];
  const dir = await mkdtemp(join(tmpdir(), "unbundle-fingerprint-data-"));
  try {
    for (const [i, source] of samples.entries()) {
      const file = join(dir, `app-${i}.js`);
      await Bun.write(file, source);
      const match = identifyModule(printModule(await minify(file)), database);
      expect(names.has(match?.package ?? "")).toBe(false);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);
