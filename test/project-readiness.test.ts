import { expect, test } from "bun:test";
import { OutputTree } from "../src/output.ts";
import { describeReadiness, projectReadiness } from "../src/project-readiness.ts";
import { writeProjectFiles } from "../src/project.ts";
import { writeSvelteKitSources } from "../src/refine/sveltekit-source.ts";
import type { OutputFile } from "../src/types.ts";

const file = (path: string, content: string, kind: OutputFile["kind"] = "module"): OutputFile => ({ path, content, kind, renamable: false });
const index = (src: string) => file("index.html", `<html><body><script src="${src}" type="module"></script></body></html>`, "data");
const pkg = file("package.json", '{"scripts":{"start":"node .unbundle/start.mjs","build":"vite build"}}', "data");
const launcher = file(".unbundle/start.mjs", 'console.log("fixture launcher");', "data");
const source = file("src/main.ts", 'document.title = "Offline fixture";');

test("package metadata, archived originals and vendor files do not establish recovered project source", () => {
  const readiness = projectReadiness([
    pkg, launcher, index("/src/main.ts"),
    file(".unbundle/original-sources/src/main.ts", "export const archived = true;", "raw"),
    file("src/vendor/kit.js", "export const kit = true;"),
    file("src/runtime.js", "export const kit = true;", "raw"),
  ], "vite");
  expect(readiness).toEqual({ status: "snapshot-only", buildVerification: "not-run" });
});

test("exported source is distinguished from a configured or tested launch", () => {
  const vue = file("app/app.vue", "<template><p>Offline fixture</p></template>", "source");
  for (const [files, mode] of [
    [[pkg, launcher, vue], "static"],
    [[pkg, launcher, index("/src/missing.ts"), source], "vite"],
    [[pkg, index("/src/main.ts"), source], "vite"],
    [[launcher, index("/src/main.ts"), source], "vite"],
    [[pkg, launcher, index("/src/main.ts"), source], "static"],
  ] as const) {
    expect(projectReadiness(files, mode)).toEqual({ status: "source-exported", buildVerification: "not-run" });
  }
});

test("configured preview names an emitted source entry without promising the project builds", () => {
  const readiness = projectReadiness([
    pkg, launcher, index("/src/main.ts?fixture"),
    file("src/main.ts", 'import "./not-emitted.ts";\ndocument.title = "Offline fixture";'),
  ], "vite");
  expect(readiness).toEqual({ status: "source-preview-configured", entry: "src/main.ts", buildVerification: "not-run" });
  expect(describeReadiness(readiness)).toBe("source preview configured (src/main.ts); build not run");
});

test("the real project writer supplies both evidence files for the reported Vite entry", () => {
  const tree = new OutputTree();
  tree.add(source);
  writeProjectFiles(tree, {
    host: "fixture.test",
    adapter: "vite",
    typescript: true,
    versions: new Map(),
    html: "<html><body><main>Offline fixture</main></body></html>",
  });
  tree.add(launcher);
  expect(projectReadiness(tree.all(), "vite")).toEqual({
    status: "source-preview-configured", entry: "src/main.ts", buildVerification: "not-run",
  });
});

test("a SvelteKit build needs the proven route plan and its real emitted scaffold", () => {
  const tree = new OutputTree();
  const routes = ["/", "/about"];
  writeSvelteKitSources(tree, {
    routes,
    files: [
      ["src/routes/+layout.js", "export const prerender = true;"],
      ["src/routes/+page.svelte", "<h1>Home</h1>"],
      ["src/routes/about/+page.svelte", "<h1>About</h1>"],
    ].map(([path, content]) => ({ path: path!, content: content!, previous: new Set<string>() })),
  });
  writeProjectFiles(tree, { host: "fixture.test", adapter: "sveltekit", svelteKitSource: true, typescript: false, versions: new Map() });
  tree.add(launcher);
  const files = tree.all();
  const result = projectReadiness(files, "static", routes);
  expect(result).toEqual({ status: "source-build-configured", framework: "sveltekit", routes, buildVerification: "not-run" });
  expect(describeReadiness(result)).toBe("SvelteKit source build configured (npm run build); npm start serves snapshot; build not run");

  const unconfigured = { status: "source-exported", buildVerification: "not-run" } as const;
  expect(projectReadiness(files, "static")).toEqual(unconfigured); // Even a plausible marker cannot replace the verified plan.
  const replace = (path: string, value: string) => files.map((item) => item.path === path ? { ...item, content: value } : item);
  const marker = ".unbundle/sveltekit-source.json";
  const fakeRoutes = JSON.parse(files.find((item) => item.path === marker)!.content);
  fakeRoutes.routes = ["/", "/forged"];
  for (const corrupt of [
    files.filter((item) => item.path !== marker),
    files.filter((item) => item.path !== "src/routes/about/+page.svelte"),
    replace(marker, JSON.stringify(fakeRoutes)),
    replace("vite.config.js", "export default {};"),
    replace("package.json", pkg.content),
  ]) expect(projectReadiness(corrupt, "static", routes)).toEqual(unconfigured);
});
