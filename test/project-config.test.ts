import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OutputTree, writeTree } from "../src/output.ts";
import { writeProjectFiles } from "../src/project.ts";

const tsc = process.env.UNBUNDLE_TEST_TSC ?? join(import.meta.dir, "../node_modules/typescript/bin/tsc");

test.each([
  { adapter: "angular", name: "Angular", typescript: true },
  { adapter: "nuxt", name: "Nuxt", typescript: true },
  { adapter: "vite", name: "Vite", typescript: true },
  { adapter: null, name: "plain JavaScript", typescript: false },
])("generated project alias routes resolve without baseUrl in $name", async ({ adapter, typescript }) => {
  const dir = await mkdtemp(join(tmpdir(), "unbundle-generated-config-"));
  const root = adapter === "nuxt" ? "app" : "src";
  const ext = typescript ? "ts" : "js";
  const vendor = adapter === "nuxt" ? "~~/vendor" : "@vendor";
  const config = typescript ? "tsconfig.json" : "jsconfig.json";
  const tree = new OutputTree();
  const add = (path: string, content: string) => tree.add({ path, content, kind: "module", renamable: false });
  add(`${root}/dir/main.${ext}`, [
    'import { app } from "@/route";',
    'import { app as local } from "~/route";',
    `import { shared } from "${vendor}/kit";`,
    'import { shared as direct } from "local-kit";',
    'import { app as relative } from "local-route";',
    'import { app as absolute } from "absolute-route";',
    "export const entries = [app, local, shared, direct, relative, absolute];",
  ].join("\n"));
  add(`${root}/route.${ext}`, 'export const app = "app";');
  add(`vendor/kit.${ext}`, 'export const shared = "kit";');
  writeProjectFiles(tree, {
    host: "fixture.test", adapter, typescript, versions: new Map(),
    aliases: new Map([["local-kit", `vendor/kit.${ext}`], ["local-route", `./${root}/route.${ext}`], ["absolute-route", join(dir, root, `route.${ext}`)]]),
  });
  try {
    await writeTree(dir, tree.all());
    const { compilerOptions } = JSON.parse(await Bun.file(join(dir, config)).text());
    expect(compilerOptions.baseUrl).toBeUndefined();
    expect(compilerOptions.ignoreDeprecations).toBeUndefined();
    expect(compilerOptions.paths["local-kit"]).toEqual([`./vendor/kit.${ext}`]);
    const result = Bun.spawnSync([process.execPath, tsc, "-p", config, "--pretty", "false", ...(!typescript ? ["--checkJs"] : [])], { cwd: dir });
    expect(result.stdout.toString() + result.stderr.toString()).toBe("");
    expect(result.exitCode).toBe(0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);
