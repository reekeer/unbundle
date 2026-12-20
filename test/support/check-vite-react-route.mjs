// Opt-in: bun test/support/check-vite-react-route.mjs /path/to/toolchain [chromium executable]
// The toolchain must already have Vite 8.4.4, React + ReactDOM 19.2.4,
// @vitejs/plugin-react, playwright-core, and a local Chromium. This never installs them.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, realpath, rm, symlink } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { read, removeRuns, runOn } from "./run.ts";
import { startFixtureServer } from "./server.ts";

const [toolchain, executablePath] = process.argv.slice(2);
if (!toolchain) throw new Error("Pass a preinstalled toolchain directory and, optionally, a Chromium executable.");
const root = await realpath(resolve(toolchain));
const modules = join(root, "node_modules");
const packages = createRequire(join(root, "package.json"));
for (const [name, version] of [["vite", "8.4.4"], ["react", "19.2.4"], ["react-dom", "19.2.4"]]) {
  assert.equal(packages(`${name}/package.json`).version, version, `preinstalled ${name} fixture version`);
}
packages.resolve("@vitejs/plugin-react");
const { chromium } = packages("playwright-core");
const vite = join(dirname(packages.resolve("vite/package.json")), "bin/vite.js");
const base = "/work/";
const home = "ROUTE_HOME_724";
const details = "ROUTE_DETAILS_385";
const edited = "RECOVERED_EDIT_516";
const offline = { ...process.env, npm_config_offline: "true" };

async function linkModules(folder) {
  const destination = join(folder, "node_modules");
  await mkdir(destination, { recursive: true });
  // Keep each project's Vite cache in its own temporary directory, not in the toolchain.
  for (const name of await readdir(modules)) if (!name.startsWith(".")) {
    await symlink(join(modules, name), join(destination, name), "junction");
  }
  const local = createRequire(join(folder, "package.json"));
  for (const name of ["vite", "react", "react-dom/client", "@vitejs/plugin-react"]) local.resolve(name);
}

async function build(folder) {
  const command = Bun.spawnSync(["node", vite, "build", "--manifest"], { cwd: folder, env: offline, stdout: "inherit", stderr: "inherit" });
  assert.equal(command.exitCode, 0, "Vite production build");
  return Bun.file(join(folder, "dist/.vite/manifest.json")).json();
}

async function withLauncher(folder, mode, check) {
  const reservation = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null, { status: 404 }) });
  const entry = `http://127.0.0.1:${reservation.port}${base}`;
  const env = { ...offline, PORT: String(reservation.port) };
  reservation.stop(true);
  const launcher = Bun.spawn(["node", ".unbundle/start.mjs", mode], { cwd: folder, env, stdout: "inherit", stderr: "inherit" });
  try {
    for (let attempt = 0; attempt < 100; attempt++) {
      assert.equal(launcher.exitCode, null, `${mode} launcher is running`);
      const response = await fetch(entry).catch(() => null);
      if (response?.ok && (await response.text()).includes("History Route Fixture")) return await check(entry);
      await Bun.sleep(80);
    }
    throw new Error(`${mode} launcher did not serve the authored fixture`);
  } finally {
    if (launcher.exitCode === null) launcher.kill();
    await launcher.exited;
  }
}

async function verify(browser, entry, lazyPath, heading = details) {
  const page = await browser.newPage();
  try {
    const origin = new URL(entry).origin;
    await page.route("**/*", (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    const requests = new Set();
    const errors = [];
    page.on("request", (request) => requests.add(new URL(request.url()).pathname));
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => {
      if (/invalid hook call|already been passed to createRoot/i.test(message.text())) errors.push(message.text());
    });
    await page.goto(entry);
    await page.getByRole("heading", { name: home, exact: true }).waitFor();
    assert.ok(!requests.has(lazyPath), "lazy component is absent from startup requests");
    await page.locator("#increment").click();
    assert.equal(await page.locator("#count").textContent(), "1");
    await page.locator("#details").click();
    await page.getByRole("heading", { name: heading, exact: true }).waitFor();
    assert.equal(new URL(page.url()).pathname, `${base}details`);
    assert.ok(requests.has(lazyPath), "click fetched the actual lazy component");
    assert.equal(await page.locator("#detailCount").textContent(), "2");
    await page.locator("#incrementDetails").click();
    assert.equal(await page.locator("#detailCount").textContent(), "5");
    await page.goBack();
    await page.getByRole("heading", { name: home, exact: true }).waitFor();
    assert.equal(new URL(page.url()).pathname, base);
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
}

const tmp = await mkdtemp(join(tmpdir(), "unbundle-react-route-"));
let browser;
let deployed;
try {
  const original = join(tmp, "original");
  await mkdir(join(original, "src"), { recursive: true });
  for (const [file, contents] of Object.entries({
    "package.json": '{"private":true,"type":"module"}',
    "vite.config.js": `import { defineConfig } from "vite"; export default defineConfig({ base: ${JSON.stringify(base)} });`,
    "index.html": '<!doctype html><html><head><title>History Route Fixture</title></head><body><main id="root"></main><script type="module" src="/src/main.jsx"></script></body></html>',
    "src/main.jsx": `import React, {lazy, Suspense, useState, useEffect} from 'react';
import {createRoot} from 'react-dom/client';
const Details = lazy(() => import('./Details.jsx'));
function Home() {
  const [count, setCount] = useState(0);
  return <section><h1>${home}</h1><button id="increment" onClick={() => setCount(count+1)}>increment</button><output id="count">{count}</output></section>;
}
function App() {
  const base = import.meta.env.BASE_URL;
  const [page, setPage] = useState(location.pathname);
  useEffect(() => {
    const update = () => setPage(location.pathname);
    addEventListener('popstate', update);
    return () => removeEventListener('popstate', update);
  }, []);
  return <><a id="details" href={base+'details'} onClick={(event) => {
    event.preventDefault();
    history.pushState({}, '', event.currentTarget.href);
    setPage(location.pathname);
  }}>open details</a><Suspense fallback={<p>Loading</p>}>{page.endsWith('/details') ? <Details/> : <Home/>}</Suspense></>;
}
createRoot(document.getElementById('root')).render(<App/>);`,
    "src/Details.jsx": `import React, {useState} from 'react';
export default function Details() {
  const [value, setValue] = useState(2);
  return <section><h1>${details}</h1><button id="incrementDetails" onClick={() => setValue(value+3)}>increment details</button><output id="detailCount">{value}</output></section>;
}`,
  })) await Bun.write(join(original, file), contents);
  await linkModules(original);
  const published = await build(original);
  const publishedDetails = published["src/Details.jsx"];
  assert.ok(publishedDetails?.isDynamicEntry);
  const originalDist = join(original, "dist");
  deployed = startFixtureServer({ root: originalDist, mount: base });
  const entry = `${deployed.url}/`;
  const har = join(tmp, "fixture.har");
  const entries = [];
  for await (const file of new Bun.Glob("**/*.{html,js}").scan({ cwd: originalDist })) {
    entries.push({
      request: { method: "GET", url: new URL(file === "index.html" ? "" : file, entry).href },
      response: { status: 200, content: { mimeType: file.endsWith(".html") ? "text/html" : "application/javascript", text: await read(originalDist, file) } },
    });
  }
  await Bun.write(har, JSON.stringify({ log: { entries } }));
  const { outDir, manifest } = await runOn(entry, { har, crawlDepth: 0 });
  assert.equal(manifest.summary.requests, 0, "recovery cannot fetch from the running fixture");
  assert.deepEqual(deployed.requests, []);
  assert.equal(manifest.preview?.mode, "vite");
  assert.equal(manifest.sourceReadiness.status, "source-preview-configured");
  assert.deepEqual(manifest.recovery ?? [], []);
  const detailsPath = manifest.modules.find((module) => new URL(module.chunkUrl).pathname === `${base}${publishedDetails.file}`)?.localPath;
  assert.ok(detailsPath);
  const generated = await Bun.file(join(outDir, "package.json")).json();
  for (const name of ["react", "react-dom"]) assert.equal(generated.dependencies[name], "19.2.4");
  assert.equal(generated.scripts.start, "node .unbundle/start.mjs");
  assert.equal(generated.scripts.build, "vite build");
  await linkModules(outDir);
  browser = await chromium.launch({ executablePath, args: ["--disable-component-update", "--disable-background-networking"] });
  await verify(browser, entry, `${base}${publishedDetails.file}`);
  await withLauncher(outDir, "--source", async (url) => {
    const lazy = `${base}${detailsPath}`;
    await verify(browser, url, lazy);
    const source = await read(outDir, detailsPath);
    assert.ok(source.includes(details));
    await Bun.write(join(outDir, detailsPath), source.replace(details, edited));
    for (let attempt = 0; attempt < 60; attempt++) {
      if ((await (await fetch(new URL(lazy, url))).text()).includes(edited)) return verify(browser, url, lazy, edited);
      await Bun.sleep(80);
    }
    throw new Error("edited lazy component was not served");
  });
  await withLauncher(outDir, "--snapshot", (url) => verify(browser, url, `${base}${publishedDetails.file}`));
  const rebuilt = await build(outDir);
  const rebuiltDetails = rebuilt[detailsPath];
  assert.ok(rebuiltDetails?.isDynamicEntry);
  const production = startFixtureServer({ root: join(outDir, "dist"), mount: base });
  try {
    await verify(browser, `${production.url}/`, `${base}${rebuiltDetails.file}`, edited);
  } finally {
    production.stop();
  }
  console.log("React route gate passed: offline recovery, lazy hooks and Back, source edit, unchanged snapshot, edited production build.");
} finally {
  deployed?.stop();
  await browser?.close();
  await removeRuns();
  await rm(tmp, { recursive: true, force: true });
}
