import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { force: true, recursive: true })));
});

async function preview(mode: "static" | "vite") {
  const root = await mkdtemp(join(tmpdir(), "unbundle-preview-launcher-"));
  roots.push(root);
  await mkdir(join(root, ".unbundle"));
  await writeFile(join(root, ".unbundle", "preview.json"), JSON.stringify({ mode, entry: "/", editable: "preview/", routes: [] }));
  const launcher = await Bun.build({ entrypoints: [join(import.meta.dir, "../src/preview/server.ts")], target: "node", format: "esm", external: ["vite"] });
  expect(launcher.success).toBe(true);
  await writeFile(join(root, ".unbundle", "start.mjs"), await launcher.outputs[0]!.text());
  return root;
}

function run(root: string, args: string[], env: Record<string, string | undefined> = {}) {
  const node = Bun.which("node");
  expect(node).not.toBeNull();
  return Bun.spawnSync([node!, ".unbundle/start.mjs", ...args], { cwd: root, env: { ...process.env, ...env }, timeout: 5000 });
}

test("explicit source mode does not silently serve a snapshot", async () => {
  const root = await preview("static");
  const noEntry = run(root, ["--source"]);
  expect(noEntry.exitCode).toBe(1);
  expect(noEntry.stderr.toString()).toContain("no runnable recovered source entry");
  const conflict = run(root, ["--source", "--snapshot"]);
  expect(conflict.exitCode).toBe(1);
  expect(conflict.stderr.toString()).toContain("not both");
});

test("a Vite startup error fails instead of appearing to serve the source", async () => {
  const root = await preview("vite");
  await mkdir(join(root, "node_modules/vite"), { recursive: true });
  await writeFile(join(root, "node_modules/vite/package.json"), '{"type":"module","exports":"./index.js"}');
  await writeFile(join(root, "node_modules/vite/index.js"), 'export async function createServer() { throw new Error("fixture start failure"); }');
  const outcome = run(root, []);
  expect(outcome.exitCode).toBe(1);
  expect(outcome.stderr.toString()).toContain("fixture start failure");
  expect(outcome.stderr.toString()).toContain("--snapshot");
  expect(outcome.stdout.toString()).not.toContain("Preview:");
});

test("missing Vite under bun run invokes the native Bun installer path", async () => {
  if (process.platform === "win32") return;
  const root = await preview("vite");
  const installer = join(root, "fixture-bun");
  await writeFile(installer, '#!/bin/sh\nprintf "installer args: %s\\n" "$*"\nexit 12\n', { mode: 0o700 });
  const outcome = run(root, [], { npm_execpath: installer, npm_config_user_agent: "bun/1.4.2" });
  expect(outcome.exitCode).toBe(1);
  expect(outcome.stdout.toString()).toContain("installer args: install --ignore-scripts");
  expect(outcome.stderr.toString()).toContain("bun install exited with 12");
});
