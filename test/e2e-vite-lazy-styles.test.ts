import { afterAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { read, removeRuns, runOn } from "./support/run.ts";

afterAll(removeRuns);

const origin = "http://127.0.0.1:1";
const entry = "/assets/index-ABCD1234.js";
const a = "/assets/pane-a-EFGH5678.js";
const b = "/assets/pane-b-JKLM7890.js";
const custom = "/assets/custom-ZYXW9876.js";
const initial = "/assets/index-00000000.css";
const aCss = "/assets/pane-a-11111111.css";
const bCss = "/assets/pane-b-22222222.css";
const customCss = "/assets/custom-33333333.css";
const chunkPaths = [a, aCss, b, bCss, custom, customCss].map((path) => path.slice(1));
const captures = (path: string, mimeType: string, text: string) => ({
  request: { method: "GET", url: origin + path },
  response: { status: 200, content: { mimeType, text } },
});
const source = `const __vite__mapDeps=(i,m=__vite__mapDeps,d=(m.f||(m.f=${JSON.stringify(chunkPaths)})))=>i.map(i=>d[i]);
function preload(load, deps) {
  return load().catch(error => { const e = new Event("vite:preloadError"); window.dispatchEvent(e); throw error; });
}
function customLoader(load, deps) { console.log(deps); return load(); }
window.loadA = async () => { const {message} = await preload(async () => { const {message} = await import("./pane-a-EFGH5678.js"); return {message}; }, __vite__mapDeps([0,1])); return message(); };
window.loadB = async () => { const {message} = await preload(async () => { const {message} = await import("./pane-b-JKLM7890.js"); return {message}; }, __vite__mapDeps([2,3])); return message(); };
window.customLoader = () => customLoader(() => import("./custom-ZYXW9876.js"), __vite__mapDeps([4,5]));`;

async function fixture(linked = "", compiled = source) {
  const dir = await mkdtemp(join(tmpdir(), "unbundle-vite-lazy-css-"));
  const har = join(dir, "site.har");
  try {
    await Bun.write(har, JSON.stringify({ log: { entries: [
      captures("/", "text/html", `<!doctype html><html><head><link href="${initial}" rel="stylesheet">${linked}</head><body><main class="panel"></main><script type="module" crossorigin src="${entry}"></script></body></html>`),
      captures(entry, "text/javascript", compiled),
      captures(a, "text/javascript", 'export function message() { return "opened alpha"; }'),
      captures(b, "text/javascript", 'export function message() { return "opened beta"; }'),
      captures(custom, "text/javascript", 'export function message() { return "custom path"; }'),
      captures(initial, "text/css", ".panel { --initial-rule: 1; }"),
      captures(aCss, "text/css", ".panel { --alpha-only: 1; }"),
      captures(bCss, "text/css", ".panel { --beta-only: 1; }"),
      captures(customCss, "text/css", ".panel { --unproven: 1; }"),
    ] } }));
    return await runOn(origin, { har, crawlDepth: 0, webcrack: false });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("keeps directly associated Vite lazy styles out of the initial stylesheet", async () => {
  const { outDir, manifest } = await fixture();
  expect(manifest.summary.requests).toBe(0);
  expect(manifest.preview?.mode).toBe("vite");
  const modulePath = (href: string) => manifest.modules.find((m) => m.chunkUrl === origin + href)?.localPath ?? "";
  const stylePath = (href: string) => manifest.files.find((f) => f.url === origin + href)?.localPath ?? "";
  const alpha = stylePath(aCss), beta = stylePath(bCss);
  expect(alpha).toMatch(/^src\/assets\/css\/lazy\//);
  expect(beta).toMatch(/^src\/assets\/css\/lazy\//);
  const start = await read(outDir, modulePath(entry));
  expect(start).not.toContain("/css/lazy/");
  expect(await read(outDir, modulePath(a))).toContain(`@/${alpha.slice(4)}`);
  expect(await read(outDir, modulePath(b))).toContain(`@/${beta.slice(4)}`);
  expect(await read(outDir, alpha)).toContain("--alpha-only");
  expect(await read(outDir, beta)).toContain("--beta-only");
  const merged = await read(outDir, stylePath(initial));
  expect(merged).toContain("--initial-rule");
  expect(merged).not.toContain("--alpha-only");
  expect(merged).not.toContain("--beta-only");
  expect(stylePath(customCss)).toBe(stylePath(initial));
  expect(merged).toContain("--unproven");
}, 30_000);

test("a stylesheet linked by initial HTML is not also attached to the lazy module", async () => {
  const { outDir, manifest } = await fixture(`<link href="${aCss}" rel="stylesheet">`);
  const css = manifest.files.find((f) => f.url === origin + aCss)?.localPath ?? "";
  expect(css).toBe("src/assets/css/app.css");
  expect(await read(outDir, css)).toContain("--alpha-only");
  const chunk = manifest.modules.find((m) => m.chunkUrl === origin + a)?.localPath ?? "";
  expect(await read(outDir, chunk)).not.toContain(".css");
}, 30_000);

test("a stylesheet also referenced by a custom preload call remains unclassified", async () => {
  const { outDir, manifest } = await fixture("", source.replace("__vite__mapDeps([4,5])", "__vite__mapDeps([4,5,1])"));
  const path = (href: string) => manifest.files.find((f) => f.url === origin + href)?.localPath ?? "";
  expect(path(aCss)).toBe("src/assets/css/app.css");
  expect(path(bCss)).toMatch(/^src\/assets\/css\/lazy\//);
  expect(await read(outDir, path(aCss))).toContain("--alpha-only");
}, 30_000);
