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

test("isolates the root component without changing initialization order or directive identity", async () => {
  const dir = await mkdtemp(join(tmpdir(), "unbundle-angular-entry-"));
  try {
    const run = async (label: string, tree: OutputTree) => {
      const folder = join(dir, label);
      await mkdir(folder, { recursive: true });
      await Bun.write(join(folder, "tsconfig.json"), '{"compilerOptions":{"experimentalDecorators":true}}');
      const packages = {
        core: `globalThis.fixtureTrace.push("core"); export function Component(metadata) { return (target) => {
          globalThis.fixtureTrace.push("decorator:" + target.name); target.metadata = metadata;
        }; }`,
        "platform-browser": `globalThis.fixtureTrace.push("platform"); export async function bootstrapApplication(root, options) {
          globalThis.fixtureTrace.push("bootstrap:" + root.name);
          globalThis.fixtureResult = [root.metadata.template, root.metadata.imports[0] === options.providers[0], options.providers[0].dependency];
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
      const result = Bun.spawnSync([process.execPath, "-e", 'globalThis.fixtureTrace=[]; await import("./src/main.ts"); console.log(JSON.stringify([globalThis.fixtureTrace, globalThis.fixtureResult]))'], { cwd: folder });
      if (result.exitCode !== 0) throw new Error(result.stderr.toString());
      return JSON.parse(result.stdout.toString());
    };
    const original = await run("original", project());
    const tree = project();
    const split = splitAngularEntry(tree);
    expect(split).toEqual({ entry: "src/main.ts", component: "src/app/app.component.ts", runtime: "src/_chunks/angular-runtime.ts" });
    const files = new Map(tree.all().map((file) => [file.path, file.content]));
    expect(files.get(split!.entry)).toContain("bootstrapApplication(AppComponent");
    expect(files.get(split!.entry)).not.toContain('fixtureTrace.push("runtime")');
    expect(files.get(split!.component)).toContain("export { ar as AppComponent }");
    expect(files.get(split!.runtime)).toContain('from "../dependency"');
    expect(await run("split", tree)).toEqual(original);
    expect(original).toEqual([["core", "platform", "dependency", "runtime", "root-class", "decorator:ar", "bootstrap:ar"], ["<main>root</main>", true, 4]]);
  } finally {
    await rm(dir, { recursive: true, force: true });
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
