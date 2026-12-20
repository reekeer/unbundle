import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { OutputTree } from "../src/output.ts";
import { splitAngularEntry } from "../src/refine/angular-entry.ts";

const main = `import { Component } from "@angular/core";
import { bootstrapApplication } from "@angular/platform-browser";
import { dependency } from "./dependency";
globalThis.fixtureTrace.push("runtime");
const outlet = { dependency };
@Component({ selector: "app-root", imports: [outlet], template: "<main>root</main>" })
class ar {
  static ready = globalThis.fixtureTrace.push("root-class");
}
bootstrapApplication(ar, { providers: [outlet] }).catch((error) => { throw error; });`;

function project(mainCode = main, deps = 'globalThis.fixtureTrace.push("dependency"); export const dependency = 4;'): OutputTree {
  const tree = new OutputTree();
  tree.add({ path: "src/main.ts", content: mainCode, kind: "module", renamable: false });
  tree.add({ path: "src/dependency.ts", content: deps, kind: "module", renamable: false });
  return tree;
}

async function run(folder: string, tree: OutputTree, triggerLazy = false) {
  await mkdir(folder, { recursive: true });
  await Bun.write(join(folder, "tsconfig.json"), '{"compilerOptions":{"experimentalDecorators":true}}');
  const packages = {
    core: `globalThis.fixtureTrace.push("core"); export function Component(metadata) { return (target) => {
      globalThis.fixtureTrace.push("decorator:" + target.name); target.metadata = metadata;
    }; }
    export async function ɵinternalCreateApplication({ root, providers, platformRef, arity }) {
      globalThis.fixtureTrace.push("bootstrap:" + root.name);
      globalThis.fixtureResult = [root.metadata.imports[0] === providers[0], platformRef, arity];
    }`,
    "platform-browser": `globalThis.fixtureTrace.push("platform"); export async function bootstrapApplication(root, options) {
      globalThis.fixtureTrace.push("bootstrap:" + root.name);
      globalThis.fixtureResult = [root.metadata.template, root.metadata.imports[0] === options.providers[0], options.providers[0].dependency];
      if (root.open) globalThis.fixtureOpen = async () => [await root.open(), await options.providers[0].open()];
    }`,
  };
  for (const [pkg, code] of Object.entries(packages)) {
    const path = join(folder, "node_modules/@angular", pkg);
    await mkdir(path, { recursive: true });
    await Bun.write(join(path, "package.json"), '{"type":"module","exports":"./index.js"}');
    await Bun.write(join(path, "index.js"), code);
  }
  for (const file of tree.all()) {
    const path = join(folder, file.path);
    await mkdir(dirname(path), { recursive: true });
    await Bun.write(path, file.content);
  }
  const lazy = triggerLazy ? "globalThis.fixtureResult.push(await globalThis.fixtureOpen());" : "";
  const result = Bun.spawnSync([process.execPath, "-e", `globalThis.fixtureTrace=[]; await import("./src/main.ts"); ${lazy} console.log(JSON.stringify([globalThis.fixtureTrace, globalThis.fixtureResult]));`], { cwd: folder });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return JSON.parse(result.stdout.toString());
}

test("isolates the root component without changing initialization order or directive identity", async () => {
  const dir = await mkdtemp(join(tmpdir(), "unbundle-angular-entry-"));
  try {
    const original = await run(join(dir, "original"), project());
    const tree = project();
    const split = splitAngularEntry(tree);
    expect(split).toEqual({ entry: "src/main.ts", component: "src/app/app.component.ts", runtime: "src/_chunks/angular-runtime.ts" });
    const files = new Map(tree.all().map((file) => [file.path, file.content]));
    expect(files.get(split!.entry)).toContain("bootstrapApplication(AppComponent");
    expect(files.get(split!.entry)).not.toContain('fixtureTrace.push("runtime")');
    expect(files.get(split!.component)).toContain("export { ar as AppComponent }");
    expect(files.get(split!.runtime)).toContain('from "../dependency"');
    expect(await run(join(dir, "split"), tree)).toEqual(original);
    expect(original).toEqual([["core", "platform", "dependency", "runtime", "root-class", "decorator:ar", "bootstrap:ar"], ["<main>root</main>", true, 4]]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

const localBootstrap = main.replace('import { bootstrapApplication } from "@angular/platform-browser";\n', 'import { ɵinternalCreateApplication } from "@angular/core";\n')
  .replace("@Component(", `function createProvidersConfig(options, forwardedContext) {
  return { providers: options.providers, platformRef: forwardedContext?.platformRef };
}
async function bootstrapApplication(root, options, context) {
  return ɵinternalCreateApplication({ root, ...createProvidersConfig(options, context), arity: bootstrapApplication.length });
}
@Component(`);

test("recovers an evidenced optional local bootstrap parameter without changing its runtime arity", async () => {
  const dir = await mkdtemp(join(tmpdir(), "unbundle-angular-arity-"));
  try {
    const original = await run(join(dir, "original"), project(localBootstrap));
    const tree = project(localBootstrap);
    const split = splitAngularEntry(tree);
    expect(split).not.toBeNull();
    const runtime = tree.all().find((file) => file.path === split!.runtime)?.content;
    expect(runtime).toContain("function bootstrapApplication(root, options, context?)");
    expect(runtime).toContain("function createProvidersConfig(options, forwardedContext)");
    expect(await run(join(dir, "split"), tree)).toEqual(original);
    expect(original).toEqual([["core", "dependency", "runtime", "root-class", "decorator:ar", "bootstrap:ar"], [true, null, 3]]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("does not type a local bootstrap parameter as optional when its omission is not proven", () => {
  for (const code of [
    localBootstrap.replace("forwardedContext?.platformRef", "forwardedContext.platformRef"),
    localBootstrap.replace("forwardedContext?.platformRef", "forwardedContext?.platformRef ?? arguments[1].platformRef"),
    localBootstrap.replace("createProvidersConfig(options, context)", "createProvidersConfig(...options, context)"),
    localBootstrap.replace("createProvidersConfig(options, context)", "createProvidersConfig(options, differentContext(context))"),
  ]) {
    const tree = project(code);
    const split = splitAngularEntry(tree);
    expect(split).not.toBeNull();
    expect(tree.all().find((file) => file.path === split!.runtime)?.content).toContain("function bootstrapApplication(root, options, context)");
  }
});

const guardedRouter = main.replace("const outlet = { dependency };", `
class OutletIdentity {
  #id;
  constructor(id) { this.#id = id; }
  same(other) { return this.#id === other.#id; }
}
const named = new OutletIdentity("named");
const primary = new OutletIdentity("primary");
function containsNamed(outlets, excluded) {
  return outlets.some((candidate) => excluded === undefined || !candidate.same(excluded));
}
function splitGroup(outlets, excluded) {
  return containsNamed(outlets, excluded);
}
const outlet = { dependency: [dependency, splitGroup([named]), splitGroup([named], named), splitGroup([named], primary), splitGroup.length] };`);

test("restores an omitted router helper argument only when forwarding reaches an explicit undefined guard", async () => {
  const dir = await mkdtemp(join(tmpdir(), "unbundle-angular-router-arity-"));
  try {
    const tree = project(guardedRouter);
    const split = splitAngularEntry(tree)!;
    expect(split).not.toBeNull();
    const runtime = tree.all().find((file) => file.path === split.runtime)?.content;
    expect(runtime).toContain("function splitGroup(outlets, excluded?)");
    const before = await run(join(dir, "before"), project(guardedRouter));
    expect(await run(join(dir, "after"), tree)).toEqual(before);
    expect(before[1]).toEqual(["<main>root</main>", true, [4, true, false, true, 2]]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("does not infer optionality from shadowed undefined, a reversed guard, or an unguarded reference", () => {
  for (const code of [
    guardedRouter.replace("const named =", 'const undefined = "custom";\nconst named ='),
    guardedRouter.replace("excluded === undefined ||", "excluded === undefined &&"),
    guardedRouter.replace("return outlets.some", "console.log(excluded.id); return outlets.some"),
  ]) {
    const tree = project(code);
    const split = splitAngularEntry(tree)!;
    expect(split).not.toBeNull();
    expect(tree.all().find((file) => file.path === split.runtime)?.content).toContain("function splitGroup(outlets, excluded)");
  }
});

test("keeps the original Angular entry when a root reference would cross a cycle or escape the split", () => {
  const inbound = project(main, 'import "./main"; export const dependency = 4;');
  expect(splitAngularEntry(inbound)).toBeNull();
  expect(inbound.all()[0]?.content).toBe(main);
  const escaping = main.replace("const outlet", "const readRoot = () => ar;\nconst outlet");
  const escaped = project(escaping);
  expect(splitAngularEntry(escaped)).toBeNull();
  expect(escaped.all()[0]?.content).toBe(escaping);
});

test("rebases direct deferred imports in both Angular's root component and runtime providers", async () => {
  const code = main.replace("const outlet = { dependency };", 'const outlet = { dependency, open: () => import(`./route-feature.component`).then((m) => m.value) };')
    .replace("  static ready", '  static open() { return import("./view-feature").then((m) => m.value); }\n  static ready');
  const seeded = () => {
    const tree = project(code);
    for (const name of ["route", "view"]) tree.add({
      path: `src/${name}-feature${name === "route" ? ".component" : ""}.ts`, kind: "module", renamable: false,
      content: `globalThis.fixtureTrace.push("${name}-feature"); export const value = "${name}";`,
    });
    return tree;
  };
  const dir = await mkdtemp(join(tmpdir(), "unbundle-angular-deferred-"));
  try {
    const tree = seeded();
    const split = splitAngularEntry(tree)!;
    expect(split).not.toBeNull();
    const files = new Map(tree.all().map((file) => [file.path, file.content]));
    expect(files.get(split.component)).toContain('import("../view-feature")');
    expect(files.get(split.runtime)).toContain('import("../route-feature.component")');
    expect(await run(join(dir, "after-start"), tree)).toEqual(await run(join(dir, "before-start"), seeded()));
    const baseline = await run(join(dir, "before-open"), seeded(), true);
    expect(await run(join(dir, "after-open"), tree, true)).toEqual(baseline);
    expect(baseline[0].slice(0, 6)).toEqual(["core", "platform", "dependency", "runtime", "root-class", "decorator:ar"]);
    expect(baseline[0].slice(-2).sort()).toEqual(["route-feature", "view-feature"]);
    expect(baseline[1].at(-1)).toEqual(["view", "route"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("keeps the original entry for computed, self-referential or eager imports", () => {
  for (const extra of [
    'const read = (path) => import(path);',
    'const read = () => import(`./main`);',
    'const read = () => import("./unknown-feature");',
    'void import("./dependency");',
    '(() => import("./dependency"))();',
  ]) {
    const code = main.replace("const outlet", `${extra}\nconst outlet`);
    const tree = project(code);
    expect(splitAngularEntry(tree)).toBeNull();
    expect(tree.all()[0]?.content).toBe(code);
  }
  const inbound = project(main, 'export const open = () => import(`./main`); export const dependency = 4;');
  expect(splitAngularEntry(inbound)).toBeNull();
});
