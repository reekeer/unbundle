import { expect, test } from "bun:test";
import { restoreAngularRuntimeTypes } from "../src/refine/angular-runtime-types.ts";
import { parseForFile, print, t, traverse } from "../src/unpack/ast.ts";

const captured = `
import { ɵɵdefineService as defineService } from "@angular/core";
const UrlTree = class {
  #brand = "url";
  root;
  queryParams;
  fragment;
  constructor(root = "", queryParams = "", fragment = null) {
    this.root = root;
    this.queryParams = queryParams;
    this.fragment = fragment;
  }
  isLocalTree(other) { return other.#brand === this.#brand; }
};
const UrlParser = class {
  remaining;
  constructor(url) { this.remaining = url; }
  peekStartsWith(prefix) { return this.remaining.startsWith(prefix); }
  parseRootSegment() { return this.peekStartsWith("/") ? this.remaining.slice(1).split("?")[0] : this.remaining; }
  parseQueryParams() { return this.remaining.split("?")[1]?.split("#")[0] ?? ""; }
  parseFragment() { return this.remaining.split("#")[1] ?? ""; }
};
const AbstractUrlSerializer = (() => {
  class token {
    static ɵfac = function (parent) { return new (parent || token)(); };
    static ɵprov = defineService({ token, factory: () => new DefaultUrlSerializer() });
  }
  return token;
})();
const DefaultUrlSerializer = class {
  parse(value) {
    const parser = new UrlParser(value);
    return new UrlTree(parser.parseRootSegment(), parser.parseQueryParams(), parser.parseFragment());
  }
  serialize(tree) { return \`/\${tree.root}?\${tree.queryParams}#\${tree.fragment}\`; }
};
`;

function recover(source: string): string {
  const ast = parseForFile("angular-runtime.ts", source);
  traverse(ast, {
    Program(program) {
      restoreAngularRuntimeTypes(program, new Set(ast.program.body.filter((node) => !t.isImportDeclaration(node))));
      program.stop();
    },
  });
  return print(ast);
}

test("restores the captured UrlSerializer contract without changing the emitted token, factory or classes", () => {
  const rebuilt = recover(captured);
  expect(rebuilt).toContain("declare parse: (url: string) => InstanceType<typeof UrlTree>");
  expect(rebuilt).toContain("declare serialize: (tree: InstanceType<typeof UrlTree>) => string");
  const transpile = new Bun.Transpiler({ loader: "ts" });
  expect(transpile.transformSync(rebuilt)).toBe(transpile.transformSync(print(parseForFile("angular-runtime.ts", captured))));
});

test("does not invent a URL contract for replaced factories, non-Angular metadata or incompatible methods", () => {
  for (const source of [
    captured.replace('from "@angular/core"', 'from "./other-provider"'),
    captured.replace("factory: () => new DefaultUrlSerializer()", "factory: () => makeSerializer()"),
    captured.replace("parser.parseFragment()", "false"),
    captured.replace("parse(value) {", "parse(UrlTree) {").replace("new UrlParser(value)", "new UrlParser(UrlTree)"),
    captured.replace("this.remaining.startsWith(prefix)", "this.remaining === prefix"),
    captured.replace("class token {", "class token { parse() {}"),
    captured.replace("return `/${tree.root}?${tree.queryParams}#${tree.fragment}`;", "return [tree.root, tree.queryParams, tree.fragment];"),
  ]) {
    expect(recover(source)).not.toContain("declare parse");
  }
});
