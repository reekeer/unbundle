import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brokenImports } from "./support/run.ts";

test("checks named imports from recovered TypeScript with optional parameters", async () => {
  const dir = await mkdtemp(join(tmpdir(), "unbundle-import-check-"));
  try {
    await Bun.write(join(dir, "src/main.ts"), 'import { bootstrap } from "./runtime"; bootstrap("root");');
    await Bun.write(join(dir, "src/runtime.ts"), "export function bootstrap(root: string, context?: object) { return context ?? root; }");
    expect(await brokenImports(dir)).toEqual([]);
    await Bun.write(join(dir, "src/main.ts"), 'import { missing } from "./runtime"; missing("root");');
    expect(await brokenImports(dir)).toEqual(["src/main.ts: ./runtime has no export missing"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
