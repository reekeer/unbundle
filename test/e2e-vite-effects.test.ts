import { afterAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { projectLayout } from "../src/layout.ts";
import { OutputTree } from "../src/output.ts";
import { splitEntry } from "../src/refine/entry.ts";
import { brokenImports, read, removeRuns, runOn } from "./support/run.ts";

afterAll(removeRuns);

test("recovers and runs the actual HTML module entry and its side-effect import from an offline Vite capture", async () => {
  const dir = await mkdtemp(join(tmpdir(), "unbundle-editable-"));
  const url = "http://127.0.0.1:1";
  const har = join(dir, "site.har");
  const entry = (path: string, mimeType: string, text: string) => ({
    request: { method: "GET", url: url + path },
    response: { status: 200, content: { mimeType, text } },
  });
  try {
    await Bun.write(har, JSON.stringify({ log: { entries: [
      entry("/", "text/html", '<!doctype html><html><body><main id="app"></main><script type="module" crossorigin src="/assets/index-ABCD1234.js"></script></body></html>'),
      entry("/assets/index-ABCD1234.js", "text/javascript", 'import "./register-EFGH5678.js";document.querySelector("#app").textContent=globalThis.fixtureHeading;'),
      entry("/assets/register-EFGH5678.js", "text/javascript", 'globalThis.fixtureHeading="Before editing recovered source";'),
    ] } }));
    const { outDir, manifest } = await runOn(url, { har, crawlDepth: 0, webcrack: false });
    expect(manifest.bundler.adapter).toBe("vite");
    expect(manifest.summary.requests).toBe(0);
    expect(manifest.coverage.status).toBe("complete");
    expect(manifest.coverage.missingModules).toEqual([]);
    expect(manifest.preview?.mode).toBe("vite");
    expect(await brokenImports(outDir)).toEqual([]);
    const main = manifest.modules.find((module) => module.id === "index-ABCD1234")?.localPath;
    const register = manifest.modules.find((module) => module.id === "register-EFGH5678")?.localPath;
    expect(main).toBeDefined();
    expect(register).toBeDefined();
    expect(await read(outDir, "index.html")).toContain(`src="/${main}"`);
    expect(await read(outDir, "index.html")).not.toContain("/assets/index-ABCD1234.js");

    const render = () => {
      const script = `const root = {};
        globalThis.document = { querySelector(selector) { if (selector !== "#app") throw new Error(selector); return root; } };
        await import(${JSON.stringify(pathToFileURL(join(outDir, main!)).href)});
        console.log(root.textContent);`;
      const child = Bun.spawnSync([process.execPath, "-e", script], { cwd: outDir });
      if (child.exitCode !== 0) throw new Error(child.stderr.toString());
      return child.stdout.toString().trim();
    };
    expect(render()).toBe("Before editing recovered source");
    await Bun.write(join(outDir, register!), 'globalThis.fixtureHeading = "After editing recovered source";');
    expect(render()).toBe("After editing recovered source");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);

test("layout rewrites executable specifiers without dropping side effects or changing ordinary strings", () => {
  const tree = new OutputTree();
  tree.add({
    path: "js/scripts/start.js",
    kind: "module",
    renamable: false,
    content: `import "../utils/init.js";
export const dataKey = "../utils/init.js";
export const asset = new URL("../utils/init.js", import.meta.url);
export const templateLoader = () => import(\`../utils/init.js\`);`,
  });
  tree.add({ path: "js/utils/init.js", kind: "module", renamable: false, content: "globalThis.fixtureReady = true;" });
  projectLayout(tree, "vite");
  const code = tree.all().find((file) => file.path === "src/_chunks/scripts/start.js")?.content;
  expect(code).toContain('import "../../utils/init.js";');
  expect(code).toContain('dataKey = "../utils/init.js"');
  expect(code).toContain('new URL("../../utils/init.js", import.meta.url)');
  expect(code).toContain('import("../../utils/init.js")');
});


test("entry splitting does not discard initialization imports", () => {
  const tree = new OutputTree();
  const content = `import "./init.js";
const a = 1, b = 2;
function c() { return a; }
function d() { return b; }
function e() { return c() + d(); }
function f() { return e(); }
createUi().mount(f());
export { f };`;
  tree.add({ path: "js/index.js", kind: "module", content, renamable: false });
  expect(splitEntry(tree).size).toBe(0);
  expect(tree.all()[0]?.content).toBe(content);
});
