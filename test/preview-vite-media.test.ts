import { afterAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OutputTree } from "../src/output.ts";
import { writeProjectFiles } from "../src/project.ts";
import { writePreview } from "../src/preview/write.ts";
import type { Asset, FileEntry, Page, ResourceType } from "../src/types.ts";
import { read, removeRuns, runOn } from "./support/run.ts";

afterAll(removeRuns);

test("editable Vite media under a mounted base is exported without changing snapshot routes", async () => {
  const tree = new OutputTree();
  const url = new URL("http://127.0.0.1:1/demo/");
  const script = new URL("/demo/assets/index-ABCD1234.js", url);
  const html = `<html><head><link rel="icon" href="/demo/mark.svg"></head><body><img src="/demo/mark.svg"><img src="/demo/assets/hero-1234.svg"><img src="/demo/variant.svg"><script type="module" src="${script.pathname}"></script></body></html>`;
  const page: Page = { requestedUrl: url, url, baseUrl: url, html, status: 200, headers: new Headers() };
  const app = 'document.querySelector("img").dataset.capturedUrl = "/demo/assets/hero-1234.svg";';
  tree.add({ path: "src/index.js", content: app, kind: "module", renamable: false });
  writeProjectFiles(tree, {
    host: url.hostname, adapter: "vite", typescript: false, versions: new Map(), html, base: "/demo/",
    viteEntry: { path: "src/index.js", url: script.href, baseUrl: url.href },
  });
  const sourceBody = '<svg xmlns="http://www.w3.org/2000/svg" width="13"/>';
  const sourceBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
  const assets = new Map<string, Asset>();
  const entries: FileEntry[] = [];
  const capture = (name: string, type: ResourceType, contentType = "image/svg+xml", bytes?: Uint8Array) => {
    const ref = new URL(name, url);
    const path = `.chunks/${ref.pathname.split("/").at(-1)}`;
    const body = bytes ? "" : sourceBody;
    assets.set(ref.href, { ref: { url: ref.href, type, initiator: "har" }, finalUrl: ref.href, body, bytes, contentType, headers: new Headers() });
    const file = tree.add({ path, content: body, bytes, kind: "raw", renamable: false });
    entries.push({ url: ref.href, status: "ok", type, localPath: file.path, via: "copy" });
  };
  capture("mark.svg", "media");
  capture("assets/hero-1234.svg", "other");
  capture("assets/binary.png", "other", "image/png", sourceBytes);
  capture("variant.svg", "media");
  capture("variant.svg?color=blue", "media");
  capture("api-avatar.svg", "fetch");
  capture("/shared/outside.svg", "media");
  capture("http://127.0.0.1:2/demo/foreign.svg", "media");
  capture("Case.svg", "media");
  capture("case.svg", "media");

  const preview = await writePreview(tree, [page], assets, entries, "vite", "/demo/");
  expect(preview.mode).toBe("vite");
  expect(preview.publicMedia).toEqual(["/demo/mark.svg", "/demo/assets/hero-1234.svg", "/demo/assets/binary.png"]);
  expect(preview.routes.find(([path]) => path === "/demo/mark.svg")?.[1]).toBe("preview/assets/demo/mark.svg");
  const outputs = new Map(tree.all().map((file) => [file.path, file]));
  expect([...outputs.keys()].filter((path) => path.startsWith("public/")).sort()).toEqual(["public/assets/binary.png", "public/assets/hero-1234.svg", "public/mark.svg"]);
  expect(outputs.get("public/assets/hero-1234.svg")?.content).toBe(sourceBody);
  expect(outputs.get("public/assets/binary.png")?.bytes).toEqual(sourceBytes);
  expect(outputs.get("index.html")?.content).toContain('src="/mark.svg"');
  expect(outputs.get("index.html")?.content).toContain('href="/mark.svg"');
  expect(outputs.get("index.html")?.content).toContain('src="/assets/hero-1234.svg"');
  expect(outputs.get("index.html")?.content).toContain('src="%BASE_URL%variant.svg"');
  expect(outputs.get("preview/index.html")?.content).toContain('src="/demo/mark.svg"');
  expect(outputs.get("src/index.js")?.content).toBe(app);
});

test("an offline Vite capture keeps text SVG intact in native and public output", async () => {
  const dir = await mkdtemp(join(tmpdir(), "unbundle-vite-media-"));
  const url = "http://127.0.0.1:1";
  const har = join(dir, "site.har");
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="13" height="23"/>';
  const fixture = (path: string, mimeType: string, text: string) => ({
    request: { method: "GET", url: url + path }, response: { status: 200, content: { mimeType, text } },
  });
  try {
    await Bun.write(har, JSON.stringify({ log: { entries: [
      fixture("/demo/", "text/html", '<html><body><img id="logo" src="/demo/mark.svg"><script type="module" crossorigin src="/demo/assets/index-ABCD1234.js"></script></body></html>'),
      fixture("/demo/assets/index-ABCD1234.js", "text/javascript", 'document.querySelector("#logo").alt="recovered";'),
      fixture("/demo/mark.svg", "image/svg+xml", svg),
    ] } }));
    const { outDir, manifest } = await runOn(`${url}/demo/`, { har, crawlDepth: 0, webcrack: false });
    expect(manifest.summary.requests).toBe(0);
    expect(manifest.preview?.publicMedia).toEqual(["/demo/mark.svg"]);
    const nativePath = manifest.files.find((file) => file.url === `${url}/demo/mark.svg`)?.localPath;
    expect(nativePath).toBe("src/assets/media/mark.svg");
    expect(await read(outDir, nativePath!)).toBe(svg);
    expect(await read(outDir, "public/mark.svg")).toBe(svg);
    expect(await read(outDir, "index.html")).toContain('src="/mark.svg"');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);
