import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { OutputTree } from "../src/output.ts";
import { localizeUnknownPackageImports, publishReadableExports } from "../src/refine/exports.ts";

const pkg = "@fixture/operators";
const path = `js/node_modules/${pkg}/index.js`;
const packageFile = (name: string) => name === pkg ? path : null;
const packageExport = (name: string, exported: string) => name === pkg && exported === "measure" ? pkg : null;

function fixture(vendor: string) {
  const tree = new OutputTree();
  const app = tree.add({ path: "js/main.js", content: `import { x as n } from "${pkg}";\nconsole.log(n());`, kind: "module", renamable: false });
  tree.add({ path, content: vendor, kind: "module", library: true, renamable: false });
  return { tree, app };
}

test("keeps the original vendored binding when a public name collides with a different local", async () => {
  const { tree, app } = fixture('function x() { return "other"; }\nfunction op() { return "original"; }\nexport { op as x, x as measure };');
  publishReadableExports(tree, packageExport);
  expect(app.content).toContain("x as n");
  expect(app.content).not.toContain("measure");
  expect(localizeUnknownPackageImports(tree, packageFile, packageExport)).toBe(1);
  expect(app.content).toContain(`"./node_modules/${pkg}/index.js"`);
  const dir = await mkdtemp(join(tmpdir(), "unbundle-export-provenance-"));
  try {
    for (const file of tree.all()) {
      const target = join(dir, file.path);
      await mkdir(dirname(target), { recursive: true });
      await Bun.write(target, file.content);
    }
    const result = Bun.spawnSync([process.execPath, "./js/main.js"], { cwd: dir });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString().trim()).toBe("original");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("still adopts a readable alias for the exact same public binding", () => {
  for (const declaration of ['export function x() { return "same"; }\nexport { x as measure };', 'function x() { return "same"; }\nexport { x, x as measure };']) {
    const { tree, app } = fixture(declaration);
    expect(publishReadableExports(tree, packageExport)).toBe(1);
    expect(app.content).toContain(`import { measure } from "${pkg}"`);
    expect(app.content).toContain("console.log(measure())");
  }
});
