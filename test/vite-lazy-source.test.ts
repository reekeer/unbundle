import { expect, test } from "bun:test";
import { OutputTree } from "../src/output.ts";
import { writeProjectFiles } from "../src/project.ts";
import { mergeModules } from "../src/refine/merge.ts";

test("merging independent files cannot replace an async entry or eagerly evaluate its static dependencies", () => {
  const tree = new OutputTree();
  const add = (path: string, content: string) => tree.add({ path, content, kind: "module", renamable: false });
  const start = add("js/utils/start.js", 'export const open = () => import(/* lazy */ `./view.js`);');
  const view = add("js/utils/view.js", 'export { title } from "./label.js";');
  const label = add("js/utils/label.js", 'import "./init.js"; export const title = "heading";');
  const init = add("js/utils/init.js", 'globalThis.fixtureLoaded = true;');
  add("js/utils/extra.js", "export const extra = 1;");
  add("js/utils/a.js", "export const extraA = 2;");
  add("js/utils/b.js", "export const extraB = 3;");
  const moved = mergeModules(tree, new Map([
    ["js/utils/api.js", [start.path, view.path]],
    ["js/utils/labelAndInit.js", [label.path, init.path, "js/utils/extra.js"]],
    ["js/utils/extraUtils.js", ["js/utils/a.js", "js/utils/b.js"]],
  ]));
  expect([...moved.keys()]).toEqual(["js/utils/a.js", "js/utils/b.js"]);
  expect(tree.all()).toContain(start);
  expect(tree.all()).toContain(view);
  expect(tree.all()).toContain(label);
  expect(tree.all()).toContain(init);
  expect(start.content).toContain("import(/* lazy */ `./view.js`)");
});

test("the recovered stylesheet import resolves from the selected nested Vite entry", () => {
  const tree = new OutputTree();
  const main = tree.add({ path: "src/utils/entry.js", content: 'document.querySelector("main").textContent = "ready";', kind: "module", renamable: false });
  tree.add({ path: "src/assets/css/app.css", content: "main { color: red; }", kind: "style", renamable: false });
  writeProjectFiles(tree, {
    host: "127.0.0.1", adapter: "vite", typescript: false, versions: new Map(),
    html: '<!doctype html><html><body><main></main><script type="module" src="/assets/index-ABCD1234.js"></script></body></html>',
    viteEntry: { path: main.path, url: "http://127.0.0.1/assets/index-ABCD1234.js", baseUrl: "http://127.0.0.1/" },
  });
  expect(main.content).toContain('import "../assets/css/app.css";');
  expect(tree.all().find((file) => file.path === "index.html")?.content).toContain('src="/src/utils/entry.js"');
});
