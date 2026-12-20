import { expect, test } from "bun:test";
import { OutputTree } from "../src/output.ts";
import { writeProjectFiles } from "../src/project.ts";
import { reactRuntimeVersions } from "../src/refine/runtime-versions.ts";

const react = (version: string) => `const elementType = Symbol.for("react.transitional.element");
const wrapper = (exports) => {
  exports.createElement = () => elementType;
  exports.createContext = () => {};
  exports.useState = () => {};
  exports.useEffect = () => {};
  exports.isValidElement = () => false;
  exports.version = "${version}";
};`;
const dom = (version: string) => `const renderer = {
  bundleType: 0, version: "${version}", rendererPackageName: "react-dom",
  currentDispatcherRef: {}, reconcilerVersion: "${version}"
};
const hook = __REACT_DEVTOOLS_GLOBAL_HOOK__;
hook.inject(renderer);`;

test("reads exact React and ReactDOM runtime evidence without accepting unrelated versions", () => {
  const noise = 'const version = "20.4.0"; const config = { version: "22.3.0", rendererPackageName: "react-dom" };';
  expect([...reactRuntimeVersions([react("19.2.4"), dom("19.2.4"), noise])]).toEqual([["react", "19.2.4"], ["react-dom", "19.2.4"]]);
  expect([...reactRuntimeVersions([noise])]).toEqual([]);
  expect([...reactRuntimeVersions([dom("19.2.4").replace("hook.inject", "unrelated.inject")])]).toEqual([]);
  expect([...reactRuntimeVersions([react("19.2.4").replace('exports.useEffect = () => {};', 'other.useEffect = () => {};')])]).toEqual([]);
});

test("conflicting captured runtimes are not turned into dependency pins", () => {
  expect([...reactRuntimeVersions([react("19.2.4"), react("19.3.0"), dom("19.2.4")])]).toEqual([]);
  expect([...reactRuntimeVersions([react("19.2.4"), dom("19.3.0")])]).toEqual([]);
  expect([...reactRuntimeVersions([react("19.2.4"), dom("19.2.4"), dom("19.3.0")])]).toEqual([]);
  expect([...reactRuntimeVersions([react("19.3.0-canary-123abcd")])]).toEqual([["react", "19.3.0-canary-123abcd"]]);
});

test("only captured runtime versions override the generated dependency range", () => {
  function dependencies(runtimeVersions = new Map<string, string>()) {
    const tree = new OutputTree();
    tree.add({
      path: "src/index.js", kind: "module", renamable: false,
      content: 'import React from "react"; import {createRoot} from "react-dom/client"; import {signal} from "@angular/core"; import {unstable_now} from "scheduler";',
    });
    writeProjectFiles(tree, {
      adapter: "vite", host: "fixture.test", typescript: false,
      versions: new Map([["react", "19.3.0"], ["react-dom", "19.3.0"], ["@angular/core", "22.2.0"], ["scheduler", "0.28.0"]]),
      runtimeVersions,
    });
    return JSON.parse(tree.all().find((file) => file.path === "package.json")!.content).dependencies;
  }
  expect(dependencies()).toEqual({ react: "^19.3.0", "react-dom": "^19.3.0", "@angular/core": "^22.2.0", scheduler: "^0.28.0" });
  expect(dependencies(reactRuntimeVersions([react("19.2.4"), dom("19.2.4")]))).toEqual({
    react: "19.2.4", "react-dom": "19.2.4", "@angular/core": "^22.2.0", scheduler: "^0.28.0",
  });
});
