import { afterAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { brokenImports, exists, read, removeRuns, runOn } from "./support/run.ts";

afterAll(removeRuns);

const origin = "http://127.0.0.1:1";
const main = "/assets/index-ABCD1234.js";
const register = "/assets/register-EFGH5678.js";
const html = `<!doctype html><html><body><main id="app"></main><script type="module" crossorigin src="${main}"></script></body></html>`;
const harResponse = (path: string, mimeType: string, text: string) => ({
  request: { method: "GET", url: origin + path },
  response: { status: 200, content: { mimeType, text } },
});
const sourceMap = (sources: string[], content?: Array<string | null>) => JSON.stringify({
  version: 3, names: [], sources,
  mappings: sources.length > 1 ? "AAAA;ACAA" : "AAAA",
  ...(content ? { sourcesContent: content } : {}),
});

async function offlineCapture(entries: ReturnType<typeof harResponse>[]) {
  const dir = await mkdtemp(join(tmpdir(), "unbundle-partial-map-"));
  const har = join(dir, "site.har");
  try {
    await Bun.write(har, JSON.stringify({ log: { entries: [harResponse("/", "text/html", html), ...entries] } }));
    return await runOn(origin, { har, crawlDepth: 0, webcrack: false });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("a partial Vite map keeps exact originals as evidence and recovers one editable compiled graph", async () => {
  const originalMain = 'import "./register.js"\r\n\r\nexport const   title="BEFORE"\r\n';
  const originalRegister = 'globalThis.fixtureReady  =  "READY"\r\n';
  const { outDir, manifest } = await offlineCapture([
    harResponse(main, "text/javascript", 'import "./register-EFGH5678.js";\ndocument.querySelector("#app").textContent=globalThis.fixtureReady+":BEFORE";\n//# sourceMappingURL=index-ABCD1234.js.map'),
    harResponse(register, "text/javascript", 'globalThis.fixtureReady="READY";\n//# sourceMappingURL=register-EFGH5678.js.map'),
    harResponse(main + ".map", "application/json", sourceMap(["../src/main.js", "../src/render.js"], [originalMain, null])),
    harResponse(register + ".map", "application/json", sourceMap(["../src/register.js"], [originalRegister])),
  ]);
  expect(manifest.summary.requests).toBe(0);
  expect(manifest.summary.sourceMaps).toEqual({ maps: 2, sources: 2, missingContent: 1 });
  expect(manifest.coverage.status).toBe("possibly-incomplete");
  expect(manifest.coverage.sourceMapGaps).toEqual([{ assetUrl: origin + main, mapUrl: origin + main + ".map", missingSources: ["../src/render.js"] }]);
  expect(manifest.coverage.missingModules).toEqual([]);
  expect(manifest.preview?.mode).toBe("vite");
  expect(await brokenImports(outDir)).toEqual([]);
  expect(await read(outDir, ".unbundle/original-sources/src/main.js")).toBe(originalMain);
  expect(await read(outDir, ".unbundle/original-sources/src/register.js")).toBe(originalRegister);
  expect(await exists(outDir, "src/main.js")).toBe(false);
  expect(await exists(outDir, "src/render.js")).toBe(false);
  expect(manifest.files.find((file) => file.url === origin + main)).toMatchObject({ via: "unpack", sourceMap: origin + main + ".map" });
  expect(manifest.files.find((file) => file.url === origin + register)).toMatchObject({ via: "unpack", sourceMap: origin + register + ".map" });
  const executable = manifest.modules.find((module) => module.chunkUrl === origin + main)!.localPath!;
  expect(await read(outDir, "index.html")).toContain(`src="/${executable}"`);
  expect(await read(outDir, executable)).not.toContain("sourceMappingURL=");
  expect(await read(outDir, ".chunks" + main)).toContain("sourceMappingURL=index-ABCD1234.js.map");
  const render = () => {
    const script = `const app = {}; globalThis.document = { querySelector: () => app };
      await import(${JSON.stringify(pathToFileURL(join(outDir, executable)).href)}); console.log(app.textContent);`;
    const child = Bun.spawnSync([process.execPath, "-e", script], { cwd: outDir });
    if (child.exitCode !== 0) throw new Error(child.stderr.toString());
    return child.stdout.toString().trim();
  };
  expect(render()).toBe("READY:BEFORE");
  const path = join(outDir, executable);
  await Bun.write(path, (await read(outDir, executable)).replace("BEFORE", "AFTER"));
  expect(render()).toBe("READY:AFTER");
  expect(await read(outDir, ".unbundle/original-sources/src/main.js")).toBe(originalMain);
}, 30_000);

test("a map without any sourcesContent remains visible in coverage, and a complete map still exposes originals", async () => {
  const compiled = 'document.querySelector("#app").textContent="COMPILED";';
  const original = 'document.querySelector("#app").textContent = "ORIGINAL";';
  const capture = (map: string) => offlineCapture([
    harResponse(main, "text/javascript", compiled),
    harResponse(main + ".map", "application/json", map),
  ]);
  const absent = await capture(sourceMap(["../src/main.js"]));
  expect(absent.manifest.summary.sourceMaps).toEqual({ maps: 1, sources: 0, missingContent: 1 });
  expect(absent.manifest.coverage.status).toBe("possibly-incomplete");
  expect(absent.manifest.coverage.sourceMapGaps).toEqual([{ assetUrl: origin + main, mapUrl: origin + main + ".map", missingSources: ["../src/main.js"] }]);
  expect(absent.manifest.files.find((file) => file.url === origin + main)).toMatchObject({ via: "unpack", sourceMap: origin + main + ".map" });

  const complete = await capture(sourceMap(["../src/main.js"], [original]));
  expect(complete.manifest.summary.sourceMaps).toEqual({ maps: 1, sources: 1, missingContent: 0 });
  expect(complete.manifest.coverage.status).toBe("complete");
  expect(complete.manifest.coverage.sourceMapGaps).toBeUndefined();
  expect(complete.manifest.files.find((file) => file.url === origin + main)).toMatchObject({ via: "sourcemap", sourceMap: origin + main + ".map" });
  expect(complete.manifest.sources[0]?.localPath).not.toContain(".unbundle/original-sources/");
  expect(await read(complete.outDir, complete.manifest.sources[0]!.localPath)).toContain("ORIGINAL");
}, 30_000);
