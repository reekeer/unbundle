import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { moduleFileName } from "../src/unpack/ast.ts";
import { unpackWrappedBundle } from "../src/unpack/wrappers.ts";

const factory = `
const __commonJS = (init, cached) => () => {
  if (!cached) { cached = { exports: {} }; init(cached.exports, cached); }
  return cached.exports;
};
const load = __commonJS((exports) => { globalThis.fixtureInitializations++; exports.label = "shared"; });`;
const url = "http://127.0.0.1:1/assets/index-ABCD1234.js";

test("cross-chunk callable exports get the already-extracted provider without rerunning its factory", async () => {
  const result = unpackWrappedBundle(`${factory}\nconst eager = load();\nexport { eager, load as getShared };`, url, "vite");
  expect(result?.diagnostics.level).toBe("full");
  const entry = result?.modules.find((mod) => mod.id === "index-ABCD1234");
  expect(entry?.deps).toContain("index-ABCD1234~bundle-accessors");
  expect(result?.modules.find((mod) => mod.nameHint === "bundleAccessors")?.deps).toEqual(["index-ABCD1234~load"]);
  const dir = await mkdtemp(join(tmpdir(), "unbundle-wrapped-accessors-"));
  try {
    for (const mod of result!.modules) await Bun.write(join(dir, moduleFileName(mod.id)), mod.code);
    await Bun.write(join(dir, "lazy.mjs"), `import { getShared } from "./${moduleFileName(entry!.id)}"; export const fromLazy = getShared();`);
    const proof = Bun.spawnSync([process.execPath, "-e", `globalThis.fixtureInitializations=0;
      const entry = await import("./${moduleFileName(entry!.id)}");
      const lazy = await import("./lazy.mjs");
      console.log(JSON.stringify([entry.eager === lazy.fromLazy, entry.getShared() === lazy.fromLazy, lazy.fromLazy.label, globalThis.fixtureInitializations]));`], { cwd: dir });
    expect(proof.exitCode).toBe(0);
    expect(JSON.parse(proof.stdout.toString())).toEqual([true, true, "shared", 1]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("wrappers that only escape lazily or are used as arbitrary values are left to unsplit ESM", () => {
  for (const code of [
    `${factory}\nexport { load };`,
    `${factory}\nexport function route() { return load(); }\nexport { load };`,
    `${factory}\nif (window.flag) load();\nexport { load };`,
    `${factory}\nconst eager = load(); register(load);\nexport { load };`,
    `${factory}\nconst eager = load();\nexport default load;`,
    `${factory}\nconst loadModule = 1; const eager = load();\nexport { load, loadModule };`,
  ]) expect(unpackWrappedBundle(code, url, "vite")).toBeNull();
  const onlyCalled = unpackWrappedBundle(`${factory}\nexport const eager = load();`, url, "vite");
  expect(onlyCalled?.modules.map((mod) => mod.id)).toEqual(["index-ABCD1234~load", "index-ABCD1234"]);
});
