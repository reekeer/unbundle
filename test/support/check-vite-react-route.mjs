// Opt-in: bun test/support/check-vite-react-route.mjs <toolchain> [chromium]
// Packed: bun test/support/check-vite-react-route.mjs --packed <cli-node_modules> <toolchain> [chromium]
// Minimal packed HAR smoke: bun test/support/check-vite-react-route.mjs --packed-smoke <cli-node_modules>
// The toolchain must already have Vite 8.4.4, React + ReactDOM 19.2.4,
// @vitejs/plugin-react, playwright-core, and a local Chromium. Packed mode also
// needs Node, npm, tar, and the CLI's preinstalled dependencies. No installs.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, realpath, rm, symlink } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { startFixtureServer } from "./server.ts";

const args = process.argv.slice(2);
const smoke = args[0] === "--packed-smoke";
const packed = smoke || args[0] === "--packed";
if (packed) args.shift();
const cliModules = packed ? args.shift() : undefined;
const [toolchain, executablePath, ...extra] = args;
if ((packed && !cliModules) || (smoke ? args.length !== 0 : !toolchain || extra.length)) {
  throw new Error("Usage: bun test/support/check-vite-react-route.mjs [--packed <preinstalled-cli-node_modules>] <preinstalled-vite-toolchain> [chromium], or --packed-smoke <preinstalled-cli-node_modules>.");
}
const base = "/work/";
const home = "ROUTE_HOME_724";
const details = "ROUTE_DETAILS_385";
const edited = "RECOVERED_EDIT_516";
let offline = { ...process.env, npm_config_offline: "true" };
const read = (folder, file) => Bun.file(join(folder, file)).text();

function runChecked(command, cwd, env, label) {
  const result = Bun.spawnSync(command, { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  assert.equal(result.exitCode, 0, [label, result.stdout.toString(), result.stderr.toString()].join("\n"));
  return result.stdout.toString();
}

async function stagePackedCli(tmp) {
  const binaries = Object.fromEntries(["node", "npm", "tar"].map((name) => {
    const path = Bun.which(name);
    if (!path) throw new Error("Packed route gate needs preinstalled " + name + " on PATH.");
    return [name, path];
  }));
  const dependencies = await realpath(resolve(cliModules)).catch((cause) => {
    throw new Error("Missing preinstalled Unbundle node_modules: " + cliModules, { cause });
  });
  const checkout = fileURLToPath(new URL("../../", import.meta.url));
  const pkg = await Bun.file(join(checkout, "package.json")).json();
  for (const name of Object.keys(pkg.dependencies)) {
    assert.ok(await Bun.file(join(dependencies, name, "package.json")).exists(),
      "missing preinstalled Unbundle dependency " + name + " in " + cliModules);
  }
  const artifacts = JSON.parse(runChecked(
    [binaries.npm, "pack", "--offline", "--ignore-scripts", "--json", "--pack-destination", tmp],
    checkout, { ...offline, npm_config_cache: join(tmp, "npm-cache") }, "local npm pack",
  ));
  assert.equal(artifacts.length, 1, "pack produced one archive");
  const [artifact] = artifacts;
  assert.equal(artifact.name, pkg.name);
  assert.equal(artifact.version, pkg.version);
  assert.equal(artifact.filename, basename(artifact.filename));
  assert.ok(artifact.filename.endsWith(".tgz"));

  const unpacked = join(tmp, "packed");
  await mkdir(unpacked);
  runChecked([binaries.tar, "--no-same-owner", "-xzf", join(tmp, artifact.filename), "-C", unpacked],
    tmp, offline, "extract the local npm tarball");
  const packageDir = await realpath(join(unpacked, "package"));
  assert.equal(packageDir, join(await realpath(unpacked), "package"));
  const packaged = await Bun.file(join(packageDir, "package.json")).json();
  assert.equal(packaged.name, pkg.name);
  assert.equal(packaged.version, pkg.version);
  assert.deepEqual(packaged.dependencies, pkg.dependencies);
  assert.equal(packaged.bin?.unbundle, "bin/unbundle.mjs");
  for (const file of [packaged.bin.unbundle, "src/cli.ts", "fingerprints.sigdb", "icons.sigdb"]) {
    const path = join(packageDir, file);
    assert.equal(await realpath(path), path, file + " must come from the tarball");
    assert.ok(await Bun.file(path).exists(), "tarball contains " + file);
  }
  await symlink(dependencies, join(packageDir, "node_modules"), "junction");

  // Give the public Node launcher this already running Bun, never its npx
  // fallback. The generated preview likewise cannot invoke an installer.
  const programs = join(tmp, "offline-bin");
  await mkdir(programs);
  await symlink(await realpath(binaries.node), join(programs, "node"), "file");
  await symlink(await realpath(process.execPath), join(programs, "bun"), "file");
  offline = { ...offline, PATH: programs };
  for (const name of ["NODE_PATH", "NODE_OPTIONS", "UNBUNDLE_FINGERPRINTS", "npm_execpath", "npm_config_user_agent"]) delete offline[name];
  console.log("Checking packed " + packaged.name + "@" + packaged.version + " from " + artifact.filename + " (offline).");
  return { bin: join(packageDir, packaged.bin.unbundle), version: packaged.version };
}

async function recoverPacked(tmp, cli, entry, har, extra = []) {
  const output = join(tmp, "packed-recovery");
  // cwd is not the checkout, and this branch never imports its run() helper.
  runChecked(["node", cli.bin, entry, "--har", har, "--depth", "0", "--out", output,
    "--workers", "0", "--retries", "0", "--timeout", "10000", "--quiet", ...extra], tmp, offline, "recover through the unpacked npm bin");
  const directories = await readdir(output, { withFileTypes: true });
  assert.equal(directories.length, 1, "packed CLI writes one recovered project");
  assert.ok(directories[0].isDirectory(), "packed CLI output must be a directory");
  const outDir = join(output, directories[0].name);
  const manifest = await Bun.file(join(outDir, ".unbundle/manifest.json")).json();
  assert.deepEqual(manifest.tool, { name: "unbundle", version: cli.version });
  assert.equal(manifest.input, entry);
  return { outDir, manifest };
}

async function packedModuleSmoke() {
  const tmp = await mkdtemp(join(tmpdir(), "unbundle-packed-smoke-"));
  try {
    const cli = await stagePackedCli(tmp);
    const entry = "http://127.0.0.1:1/";
    const script = "/assets/index-ABCD1234.js";
    const original = "PACKED_SOURCE_419";
    const edited = "PACKED_EDIT_621";
    const har = join(tmp, "fixture.har");
    const capture = (url, mimeType, text) => ({
      request: { method: "GET", url },
      response: { status: 200, content: { mimeType, text } },
    });
    await Bun.write(har, JSON.stringify({ log: { entries: [
      capture(entry, "text/html", '<!doctype html><html><body><main id="app"></main><script type="module" crossorigin src="' + script + '"></script></body></html>'),
      capture(new URL(script, entry).href, "application/javascript", 'document.querySelector("#app").textContent = "' + original + '";'),
    ] } }));
    const { outDir, manifest } = await recoverPacked(tmp, cli, entry, har, ["--no-webcrack"]);
    assert.equal(manifest.bundler.adapter, "vite");
    assert.equal(manifest.summary.requests, 0);
    assert.deepEqual(manifest.coverage.missingModules, []);
    const localPath = manifest.modules.find((module) => new URL(module.chunkUrl).pathname === script)?.localPath;
    assert.ok(localPath, "packed CLI recovered the authored entry module");
    assert.ok((await read(outDir, "index.html")).includes('src="/' + localPath + '"'));
    const sourcePath = await realpath(join(outDir, localPath));
    assert.ok(sourcePath.startsWith(await realpath(outDir) + sep), "entry is inside packed recovery");
    const source = await Bun.file(sourcePath).text();
    assert.ok(source.includes(original));
    const harness = 'const root = {}; globalThis.document = { querySelector: () => root }; await import('
      + JSON.stringify(pathToFileURL(sourcePath).href) + '); console.log(root.textContent);';
    const render = () => runChecked(["node", "--input-type=module", "-e", harness], outDir, offline,
      "run only the authored recovered module in Node").trim();
    assert.equal(render(), original);
    await Bun.write(sourcePath, source.replace(original, edited));
    assert.equal(render(), edited);
    console.log("Packed HAR module smoke passed: offline recovery and edited module execution. Full React/Vite browser gate NOT RUN.");
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

if (smoke) {
  await packedModuleSmoke();
  process.exit(0);
}

const root = await realpath(resolve(toolchain));
const modules = join(root, "node_modules");
const packages = createRequire(join(root, "package.json"));
for (const [name, version] of [["vite", "8.4.4"], ["react", "19.2.4"], ["react-dom", "19.2.4"]]) {
  assert.equal(packages(`${name}/package.json`).version, version, `preinstalled ${name} fixture version`);
}
packages.resolve("@vitejs/plugin-react");
const { chromium } = packages("playwright-core");
const vite = join(dirname(packages.resolve("vite/package.json")), "bin/vite.js");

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
let removeSourceRuns;
try {
  const packagedCli = packed ? await stagePackedCli(tmp) : undefined;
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
  let recovery;
  if (packagedCli) recovery = await recoverPacked(tmp, packagedCli, entry, har);
  else {
    const { runOn, removeRuns } = await import("./run.ts");
    removeSourceRuns = removeRuns;
    recovery = await runOn(entry, { har, crawlDepth: 0 });
  }
  const { outDir, manifest } = recovery;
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
  console.log((packed ? "Packed CLI" : "Source") + " React route gate passed: offline recovery, lazy hooks and Back, source edit, unchanged snapshot, edited production build.");
} finally {
  deployed?.stop();
  await browser?.close();
  await removeSourceRuns?.();
  await rm(tmp, { recursive: true, force: true });
}
