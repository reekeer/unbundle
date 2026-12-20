import { afterAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scanLoaders } from "../src/browser/coverage.ts";
import { OutputTree } from "../src/output.ts";
import { relocateViteMediaUrls } from "../src/refine/vite-media-urls.ts";
import type { Asset } from "../src/types.ts";
import { read, removeRuns, runOn } from "./support/run.ts";

afterAll(removeRuns);

test("only remaps a proven module-relative URL, not opaque strings or a different URL binding", () => {
  const tree = new OutputTree();
  const origin = "http://127.0.0.1:1";
  const chunkUrl = `${origin}/demo/assets/js/index-ABCD1234.js`;
  const code = `export const actual = new URL("../media/hero.svg", import.meta.url).href;
export const ordinary = "../media/hero.svg";
export const noCapture = new URL("../media/missing.svg", import.meta.url).href;
export const noPublishedUse = new URL("../media/other.svg", import.meta.url).href;
export const explicitBase = new URL("../media/hero.svg", document.baseURI).href;
export const absolute = new URL("/demo/assets/media/hero.svg", import.meta.url).href;
export const alternate = (URL) => new URL("../media/hero.svg", import.meta.url).href;`;
  const add = (path: string) => tree.add({ path, content: code, kind: "module", renamable: false });
  const app = add("src/index.js");
  const ambiguous = add("src/merged.js");
  const noOwner = add("src/source.js");
  const asset: Asset = {
    ref: { url: chunkUrl, type: "module", initiator: "har" }, finalUrl: chunkUrl,
    body: 'export const original = new URL(`../media/hero.svg`,import.meta.url).href; export const missing = new URL(`../media/missing.svg`,import.meta.url).href; export const alternate = (URL)=>new URL(`../media/other.svg`,import.meta.url).href;',
    contentType: "application/javascript", headers: new Headers(),
  };
  const files = [
    { localPath: app.path, chunkUrl, parts: [ambiguous.path] },
    { localPath: ambiguous.path, chunkUrl: `${origin}/demo/assets/js/other-JKLM4567.js` },
  ];
  const paths = new Map([
    ["/demo/assets/media/hero.svg", "/assets/media/hero.svg"],
    ["/demo/assets/media/other.svg", "/assets/media/other.svg"],
  ]);
  relocateViteMediaUrls(tree, files, new Map([[chunkUrl, asset]]), paths, origin);
  expect(app.content).toBe(code.replace('URL("../media/hero.svg", import.meta.url)', 'URL(import.meta.env.BASE_URL + "assets/media/hero.svg", import.meta.url)'));
  expect(ambiguous.content).toBe(code);
  expect(noOwner.content).toBe(code);
});

test("coverage recognizes only the exact published Vite media resource", () => {
  const code = `const known = new URL(import.meta.env.BASE_URL + "assets/media/hero.svg", import.meta.url);
const missing = new URL(import.meta.env.BASE_URL + "assets/media/missing.svg", import.meta.url);
const dynamic = new URL(import.meta.env.BASE_URL + imageName, import.meta.url);
const otherBase = new URL(import.meta.env.BASE + "assets/media/hero.svg", import.meta.url);
const shadowed = (URL) => new URL(import.meta.env.BASE_URL + "assets/media/hero.svg", import.meta.url);`;
  const baseline = scanLoaders("src/index.js", code).loaders;
  expect(baseline.map((loader) => loader.line)).toEqual([1, 2, 3, 4, 5]);
  const verified = scanLoaders("src/index.js", code, new Set(["assets/media/hero.svg"])).loaders;
  expect(verified.map((loader) => [loader.kind, loader.line])).toEqual([2, 3, 4, 5].map((line) => ["url-import-meta", line]));
});

test("offline Vite recovery preserves a nested emitted asset URL after moving its entry", async () => {
  const dir = await mkdtemp(join(tmpdir(), "unbundle-vite-relative-media-"));
  const origin = "http://127.0.0.1:1";
  const har = join(dir, "site.har");
  const js = `const relList = document.createElement('link').relList;
if (relList.supports("modulepreload")) { document.body.dataset.feature = "seen"; }
const href = new URL(\`../media/hero-1234.svg\`, import.meta.url).href;
document.querySelector("img").src = href;
document.body.dataset.ordinary = "../media/hero-1234.svg";`;
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="13"/>';
  const entry = (path: string, mimeType: string, text: string) => ({
    request: { method: "GET", url: origin + path }, response: { status: 200, content: { mimeType, text } },
  });
  try {
    await Bun.write(har, JSON.stringify({ log: { entries: [
      entry("/demo/", "text/html", '<html><body><img><script type="module" crossorigin src="./assets/js/index-ABCD1234.js"></script></body></html>'),
      entry("/demo/assets/js/index-ABCD1234.js", "text/javascript", js),
      entry("/demo/assets/media/hero-1234.svg", "image/svg+xml", svg),
    ] } }));
    const { outDir, manifest } = await runOn(`${origin}/demo/`, { har, crawlDepth: 0, webcrack: false });
    expect(manifest.summary.requests).toBe(0);
    expect(manifest.preview?.mode).toBe("vite");
    expect(manifest.preview?.publicMedia).toEqual(["/demo/assets/media/hero-1234.svg"]);
    expect(manifest.coverage.unresolvedLoaders).toEqual([]);
    const main = manifest.modules.find((module) => module.chunkUrl.endsWith("index-ABCD1234.js"))?.localPath;
    expect(main).toBeDefined();
    const source = await read(outDir, main!);
    expect(source).toContain('new URL(import.meta.env.BASE_URL + "assets/media/hero-1234.svg", import.meta.url)');
    expect(source).toContain('dataset.ordinary = "../media/hero-1234.svg"');
    expect(await read(outDir, "public/assets/media/hero-1234.svg")).toBe(svg);
    const archive = manifest.preview?.routes.find(([path]) => path.endsWith("index-ABCD1234.js"))?.[1];
    expect(await read(outDir, archive!)).toContain('new URL(`../media/hero-1234.svg`, import.meta.url)');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);
