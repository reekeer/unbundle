import { afterAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exists, read, removeRuns, runOn } from "./support/run.ts";

afterAll(removeRuns);

const origin = "http://127.0.0.1:1";
const start = "/_app/immutable/entry/start.ABCD1234.js";
const app = "/_app/immutable/entry/app.EFGH5678.js";
const layout = "/_app/immutable/nodes/0.ABCD1234.js";
const home = "/_app/immutable/nodes/2.ABCD1234.js";
const about = "/_app/immutable/nodes/3.ABCD1234.js";
const homeSource = '<script>\r\n  import Counter from "$lib/Counter.svelte";\r\n</script>\r\n<h1>CATALOG_HOME</h1>\r\n<Counter />\r\n';
const aboutSource = "<h1>CATALOG_ABOUT</h1>\n";
const sourceMap = (sources: Record<string, string | null>) => JSON.stringify({
  version: 3, names: [], sources: Object.keys(sources), sourcesContent: Object.values(sources), mappings: "AAAA",
});
const record = (path: string, mimeType: string, text: string) => ({
  request: { method: "GET", url: origin + path },
  response: { status: 200, content: { mimeType, text } },
});
const page = (leaf: number, data = "[null,null]") =>
  `<!doctype html><html><body><main><h1>Captured</h1><a href="/">Home</a><a href="/about">About</a></main>
<script>__sveltekit_sample = {base:""}; Promise.all([import("${start}"), import("${app}")]).then(([kit,app]) =>
  kit.start(app, document.currentScript.parentElement, {node_ids:[0,${leaf}],data:${data},form:null,error:null}));</script></body></html>`;

async function fixture(options: { incomplete?: boolean; serverData?: boolean; extraSource?: string; missingImport?: boolean } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "unbundle-kit-source-"));
  const har = join(dir, "site.har");
  const captures = [
    record("/", "text/html", page(2, options.serverData ? '[null,{type:"data",data:{title:"server"}}]' : undefined)),
    record("/about", "text/html", page(3)),
  ];
  const chunk = (path: string, code: string, sources: Record<string, string | null>) => {
    captures.push(record(path, "text/javascript", code), record(`${path}.map`, "application/json", sourceMap(sources)));
  };
  chunk(start, "export function start() {}", { "../../node_modules/@sveltejs/kit/src/runtime/start.js": "export function start() {}" });
  chunk(app, 'const index = {"/":[2],"/about":[3]}; export {index as dictionary};', { "../../generated/client.js": "export const nodes = [];" });
  chunk(layout, "export const component = () => {};", {
    "../../src/routes/+layout.js": "export const prerender = true;\n",
    "../../src/routes/+layout.svelte": "<script>let {children} = $props();</script><nav><a href=\"/about\">About</a></nav>{@render children()}",
  });
  chunk(home, "export const component = () => {};", {
    "../../src/routes/+page.svelte": options.incomplete ? null : options.missingImport ? homeSource.replace("Counter.svelte", "Missing.svelte") : homeSource,
    "../../src/lib/Counter.svelte": "<script>let count = $state(0);</script><button onclick={() => ++count}>{count}</button>",
    ...(options.extraSource ? { [options.extraSource]: "export const extra = true;" } : {}),
  });
  chunk(about, "export const component = () => {};", { "../../src/routes/about/+page.svelte": aboutSource });
  try {
    await Bun.write(har, JSON.stringify({ log: { entries: captures } }));
    return await runOn(origin, { har, crawlDepth: 1, webcrack: false });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("places complete prerendered SvelteKit originals in an editable build scaffold", async () => {
  const { outDir, manifest } = await fixture();
  expect(manifest.bundler.adapter).toBe("sveltekit");
  expect(manifest.summary.requests).toBe(0);
  expect(manifest.preview?.mode).toBe("static");
  expect(manifest.sourceReadiness).toEqual({ status: "source-build-configured", framework: "sveltekit", routes: ["/", "/about"], buildVerification: "not-run" });
  expect(await read(outDir, "src/routes/+page.svelte")).toBe(homeSource);
  expect(await read(outDir, "src/routes/about/+page.svelte")).toBe(aboutSource);
  expect(await read(outDir, "src/app.html")).toContain("%sveltekit.body%");
  expect(await exists(outDir, "src/src/routes/+page.svelte")).toBe(false);
  expect(manifest.sources.some((source) => source.localPath === "src/routes/+page.svelte")).toBe(true);
  const pkg = JSON.parse(await read(outDir, "package.json"));
  expect(pkg.scripts).toMatchObject({ dev: "vite dev", build: "vite build", start: "node .unbundle/start.mjs" });
  expect(pkg.devDependencies).toHaveProperty("@sveltejs/adapter-static");
  expect(JSON.parse(await read(outDir, ".unbundle/sveltekit-source.json"))).toMatchObject({ routes: ["/", "/about"], buildVerification: "not-run" });
}, 30_000);

test("does not claim a source build for missing files, server state or unhandled first-party entry points", async () => {
  for (const options of [{ incomplete: true }, { serverData: true }, { extraSource: "../../src/hooks.client.js" }, { missingImport: true }]) {
    const { outDir, manifest } = await fixture(options);
    expect(manifest.preview?.mode).toBe("static");
    expect(manifest.sourceReadiness.status).not.toBe("source-build-configured");
    const pkg = JSON.parse(await read(outDir, "package.json"));
    expect(pkg.scripts.build).toBeUndefined();
    expect(pkg.scripts.start).toBe("node .unbundle/start.mjs");
    expect(await exists(outDir, "svelte.config.js")).toBe(false);
    expect(await exists(outDir, ".unbundle/sveltekit-source.json")).toBe(false);
  }
}, 30_000);
