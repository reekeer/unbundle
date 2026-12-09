import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BASE, identified, runSite, serve, serveDirectory, TIMEOUT } from "./support/e2e.ts";
import { brokenImports, exists, modulePath, read, runOn, unresolvedModules } from "./support/run.ts";

describe("coverage", () => {
  test("CSS fonts and images are saved byte-for-byte and their URLs survive stylesheet merging", async () => {
    const root = await mkdtemp(join(tmpdir(), "unbundle-media-"));
    const bytes = new Uint8Array([0, 255, 128, 1, 0, 87, 79, 70, 50]);
    try {
      await Bun.write(join(root, "index.html"), '<html><link rel="stylesheet" href="/static/css/app.css"><link rel="preload" as="font" href="/static/media/font.woff2"></html>');
      await Bun.write(join(root, "static/css/app.css"), '@import "../theme.css";@font-face{font-family:Onest;src:url(../media/font.woff2) format("woff2");unicode-range:U+400-45F}.hero{background:url("../media/image.png#view")}.inline{background:url(data:image/png;base64,AA==)}');
      await Bun.write(join(root, "static/theme.css"), '@font-face{font-family:Onest;src:url(./media/latin.woff2);unicode-range:U+0-FF}');
      for (const name of ["font.woff2", "latin.woff2", "image.png"]) await Bun.write(join(root, "static/media", name), bytes);
      const { outDir, manifest } = await runOn(serveDirectory(root).url, { webcrack: false, rename: false, format: false, crawlDepth: 0 });
      const media = manifest.files.filter((f) => f.type === "media" && f.status === "ok");
      expect(media).toHaveLength(3);
      for (const file of media) {
        expect(file.localPath).toMatch(/^src\/assets\/media\//);
        expect(new Uint8Array(await Bun.file(join(outDir, file.localPath!)).arrayBuffer())).toEqual(bytes);
      }
      const css = await read(outDir, "src/assets/css/app.css");
      expect(css).toContain("../media/font.woff2");
      expect(css).toContain("../media/latin.woff2");
      expect(css).toContain("../media/image.png#view");
      expect(css).toContain("data:image/png;base64,AA==");
      expect(css.match(/font-family:Onest/g)).toHaveLength(2);
      expect(manifest.coverage.failedResources).toEqual([]);
      expect(JSON.parse(await read(outDir, ".vscode/settings.json"))["files.exclude"][".unbundle"]).toBe(false);
      expect(await exists(outDir, ".unbundle/manifest.json")).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, TIMEOUT);

  test("partially unpacked chunks make coverage incomplete even without missing imports", async () => {
    const root = await mkdtemp(join(tmpdir(), "unbundle-partial-"));
    try {
      await Bun.write(join(root, "index.html"), '<html><script src="/_next/static/chunks/app.js"></script></html>');
      await Bun.write(join(root, "_next/static/chunks/app.js"), 'globalThis.TURBOPACK.push([document.currentScript,1,t=>{t.s(["answer",0,42])},2,unknown()]);');
      const { manifest } = await runOn(serveDirectory(root).url, { webcrack: false, rename: false, format: false, crawlDepth: 0 });
      expect(manifest.coverage.missingModules).toEqual([]);
      expect(manifest.coverage.status).toBe("possibly-incomplete");
      expect(manifest.coverage.unrecoveredChunks.map((u) => new URL(u).pathname)).toEqual(["/_next/static/chunks/app.js"]);
      expect(manifest.summary.degraded).toBe(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, TIMEOUT);

  test("redirected pages outside the crawl scope do not contribute scripts or routes", async () => {
    const externalRequests: string[] = [];
    const external = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch(req) {
      externalRequests.push(new URL(req.url).pathname);
      return new Response('<html><script src="/external.js"></script><script>window.foreign=true</script><a href="/foreign">foreign</a></html>', { headers: { "content-type": "text/html" } });
    } });
    const requests: string[] = [];
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch(req) {
      const path = new URL(req.url).pathname;
      requests.push(path);
      if (path === "/linked" || path === "/from-code") return Response.redirect(`http://127.0.0.1:${external.port}/landing`);
      if (path === "/app.js") return new Response('window.route="/from-code";', { headers: { "content-type": "application/javascript" } });
      if (path === "/") return new Response('<html><a href="/linked">go</a><script src="/app.js"></script></html>', { headers: { "content-type": "text/html" } });
      return new Response("missing", { status: 404 });
    } });
    try {
      const { manifest } = await runOn(`http://127.0.0.1:${server.port}/`, { webcrack: false, rename: false, format: false });
      expect(manifest.summary.pages).toBe(1);
      expect(requests).toContain("/linked");
      expect(requests).toContain("/from-code");
      expect(externalRequests).not.toContain("/external.js");
      expect(externalRequests).not.toContain("/foreign");
      expect(manifest.files.some((f) => f.url.includes(`:${external.port}/`))).toBe(false);
    } finally {
      server.stop(true);
      external.stop(true);
    }
  }, TIMEOUT);

  test(
    "a lazy chunk that cannot be loaded makes the result visibly incomplete",
    async () => {
      const probe = await runOn(serve("site-next", { mount: BASE, serveMaps: false }).url, { webcrack: false, rename: false, format: false });
      const lazy = probe.manifest.modules.find((m) => m.name === "summarize")!;
      const chunk = new URL(lazy.chunkUrl).pathname.split("/").pop()!;
      const server = serve("site-next", { mount: BASE, serveMaps: false, fail: (p) => (p.endsWith(`/${chunk}`) ? 404 : null) });
      const { outDir, manifest } = await runOn(server.url, { webcrack: false, format: false });
      expect(manifest.coverage.status).toBe("possibly-incomplete");
      expect(manifest.coverage.failedResources.some((u) => u.endsWith(`/${chunk}`))).toBe(true);
      const missing = manifest.coverage.missingModules.find((m) => m.missingId === lazy.id);
      expect(missing).toBeDefined();
      expect(await read(outDir, missing!.module)).toContain(`_missing/module-${lazy.id}.js`);
      expect(await read(outDir, `src/_chunks/_missing/module-${lazy.id}.js`)).toContain("was not loaded");
      expect(await read(outDir, "src/_chunks/_missing/README.md")).toContain(`module ${lazy.id}`);
    },
    TIMEOUT,
  );

  test(
    "unknown runtime loaders on a plain site are reported with file and line",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "unbundle-loader-site-"));
      await Bun.write(
        join(root, "index.html"),
        `<!doctype html><html><head><script src="/app.js"></script></head><body><script>
var flag = location.hash; var s = document.createElement("script"); s.src = "/feature-" + flag + ".js"; document.head.appendChild(s);
</script></body></html>`,
      );
      await Bun.write(join(root, "app.js"), `window.boot = function (name) { return import("/pages/" + name + ".js"); };\nwindow.hint = "/static/extra.js";\n`);
      const server = serveDirectory(root);
      const { manifest } = await runOn(server.url, { webcrack: false, rename: false, format: false, crawlDepth: 0 });
      expect(manifest.bundler.adapter).toBeNull();
      expect(manifest.coverage.status).toBe("possibly-incomplete");
      const kinds = manifest.coverage.unresolvedLoaders.map((l) => `${l.kind} ${l.file}`);
      expect(kinds).toContain("script-element src/_chunks/scripts/inline/index-1.js");
      expect(kinds).toContain("dynamic-import src/app.js");
      expect(manifest.coverage.unresolvedLoaders.every((l) => l.line > 0 && l.snippet.length > 0)).toBe(true);
      expect(manifest.coverage.seenButNotLoaded.map((u) => new URL(u.url).pathname)).toEqual(["/static/extra.js"]);
      await rm(root, { recursive: true, force: true });
    },
    TIMEOUT,
  );
});
