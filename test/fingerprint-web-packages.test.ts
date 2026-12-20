import { expect, test } from "bun:test";
import { build, type Rules } from "@reekeer/sigdb";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLASS_GROUPS, CLASS_INDEX, entryExports, FILE_GROUPS, FINGERPRINT_SCHEMA, FUNCTION_GROUPS, FUNCTION_INDEX, identifyModule, loadFingerprints, printModule, withFingerprints } from "../src/refine/fingerprint.ts";

const exportsByPackage = new Map([
  ["@tanstack/virtual-core", "Virtualizer"],
  ["@tanstack/react-virtual", "useVirtualizer"],
  ["@tanstack/vue-virtual", "useVirtualizer"],
  ["@xyflow/react", "ReactFlow"],
  ["@xyflow/system", "getBezierPath"],
]);
const extractor = join(import.meta.dir, "../scripts/fingerprints/extract.ts");
const modules = process.env.UNBUNDLE_TEST_FINGERPRINT_MODULES;

function extract(args: string[]): string {
  const result = Bun.spawnSync([process.execPath, extractor, ...args]);
  if (result.exitCode !== 0) throw new Error(result.stderr.toString() || result.stdout.toString());
  return result.stdout.toString();
}

async function minify(entrypoint: string): Promise<string> {
  const result = await Bun.build({
    entrypoints: [entrypoint], target: "browser", format: "esm", minify: true,
    external: ["*"], define: { "process.env.NODE_ENV": '"production"' },
  });
  if (!result.success || !result.outputs[0]) throw new Error(result.logs.map(String).join("\n"));
  return result.outputs[0].text();
}

test("the SIGDB factory list contains the new Virtual and Flow packages once", () => {
  const { packages } = JSON.parse(extract(["--list"])) as { packages: string[] };
  for (const name of exportsByPackage.keys()) expect(packages.filter((pkg) => pkg === name)).toEqual([name]);
});

test.skipIf(!modules)("published minified Virtual and Flow modules match without misidentifying similar application code", async () => {
  const dir = await mkdtemp(join(tmpdir(), "unbundle-web-sigdb-"));
  const output = join(dir, "rules.json");
  const database = join(dir, "web.sigdb");
  try {
    extract(["--modules", modules!, "--out", output]);
    const extracted = await Bun.file(output).json() as { packages: Array<{ package: string; version: string; files: Rules; functions: Rules; classes: Rules }> };
    const selected = extracted.packages.filter((item) => exportsByPackage.has(item.package));
    expect(new Set(selected.map((item) => item.package))).toEqual(new Set(exportsByPackage.keys()));
    build(selected.map((pkg) => pkg.files), database, {
      groups: FILE_GROUPS,
      indexes: {
        [FUNCTION_INDEX]: { rules: selected.map((pkg) => pkg.functions), groups: FUNCTION_GROUPS },
        [CLASS_INDEX]: { rules: selected.map((pkg) => pkg.classes), groups: CLASS_GROUPS },
      },
      metadata: { schema: FINGERPRINT_SCHEMA, packages: selected.map((pkg) => pkg.package).sort() },
    });
    const patch = await loadFingerprints(database);
    const total = withFingerprints(await loadFingerprints(), patch.files);
    for (const [name, symbol] of exportsByPackage) {
      const file = patch.files.find((candidate) => candidate.specifier === name)!;
      expect(file?.entry).toBe(true);
      expect(entryExports(patch, name)).toContain(symbol);
      const path = join(modules!, name, file.file);
      const source = await Bun.file(path).text();
      const minified = await minify(path);
      expect(minified.length).toBeLessThan(source.length);
      expect(identifyModule(printModule(minified), patch)).toMatchObject({ package: name, specifier: name, entry: true });
      expect(identifyModule(printModule(minified), total)?.package).toBe(name);
    }

    const applicationFixtures = [
      `import { useVirtualizer } from "@tanstack/react-virtual";
      export function useViewportRows(items, scrollElement) {
        const view = useVirtualizer({ count: items.length, getScrollElement: () => scrollElement.current, estimateSize: () => 28, overscan: 3 });
        return { rows: view.getVirtualItems().map(({ index }) => items[index]), padding: view.getTotalSize() };
      }`,
      `import { computed } from "vue";
      import { useVirtualizer } from "@tanstack/vue-virtual";
      export function useVirtualMenu(options) {
        const list = useVirtualizer(computed(() => ({ count: options.rows.value.length, estimateSize: () => 24, getScrollElement: () => options.el.value })));
        return computed(() => list.value.getVirtualItems().map((cell) => [cell.index, cell.start]));
      }`,
      `import { ReactFlow, useNodesState } from "@xyflow/react";
      import { getBezierPath } from "@xyflow/system";
      export function useEditor(initial) {
        const [nodes, setNodes, onNodesChange] = useNodesState(initial);
        const nodesById = new Map(nodes.map((node) => [node.id, node]));
        return { ReactFlow, nodesById, setNodes, onNodesChange, calculatePath: getBezierPath };
      }`,
    ];
    for (const [i, source] of applicationFixtures.entries()) {
      const file = join(dir, `app-${i}.js`);
      await Bun.write(file, source);
      const printed = printModule(await minify(file));
      expect(identifyModule(printed, patch)).toBeNull();
      expect(exportsByPackage.has(identifyModule(printed, total)?.package ?? "")).toBe(false);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);
