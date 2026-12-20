import { describe, expect, test } from "bun:test";
import { literalKey, parseForFile, t } from "../src/unpack/ast.ts";
import { serve, TIMEOUT } from "./support/e2e.ts";
import { brokenImports, exists, read, runOn, unresolvedModules } from "./support/run.ts";

const ANGULAR_RUNTIME = "src/_chunks/angular-runtime.ts";

const field = (object: t.ObjectExpression, name: string) => object.properties.find((part): part is t.ObjectProperty =>
  t.isObjectProperty(part) && !part.computed && literalKey(part.key) === name)?.value;

function ivyMetadata(node: t.Node | null | undefined, fieldName: "ɵcmp" | "ɵdir"): t.ObjectExpression[] {
  const found: t.ObjectExpression[] = [];
  if (node) t.traverseFast(node, (part) => {
    if (t.isClassProperty(part) && part.static && !part.computed && literalKey(part.key) === fieldName &&
        t.isCallExpression(part.value) && t.isObjectExpression(part.value.arguments[0])) found.push(part.value.arguments[0]);
  });
  return found;
}

function ids(node: t.Node | null | undefined): string[] {
  return t.isArrayExpression(node) && node.elements.every((id) => t.isIdentifier(id)) ? node.elements.map((id) => id.name) : [];
}

function selectors(metadata: t.ObjectExpression): string[][] {
  const value = field(metadata, "selectors");
  return t.isArrayExpression(value) ? value.elements.map((row) => t.isArrayExpression(row) && row.elements.every((part) => t.isStringLiteral(part)) ? row.elements.map((part) => part.value) : []) : [];
}

function declaredDirective(program: t.Program, name: string): string[][][] {
  return program.body.flatMap((node) => t.isVariableDeclaration(node) ? node.declarations.flatMap(({ id, init }) =>
    t.isIdentifier(id, { name }) ? ivyMetadata(init, "ɵdir").map(selectors) : []) : []);
}

describe("meta-frameworks", () => {
  test(
    "astro: islands are recovered per framework and annotated in --standalone pages",
    async () => {
      const { outDir, manifest } = await runOn(serve("site-astro", { serveMaps: false }).url, { crawlDepth: 1, standalone: true });
      expect(await brokenImports(outDir)).toEqual([]);
      expect(await unresolvedModules(outDir)).toEqual([]);
      expect(manifest.bundler.adapter).toBe("astro");
      expect(manifest.coverage.status).toBe("complete");
      const react = await read(outDir, "src/components/ReactCounter.jsx");
      expect(react).toContain("export default function ReactCounter({ initial })");
      expect(react).toContain("ASTRO_REACT {state}");
      const vue = await read(outDir, "src/components/VueToggle.vue");
      expect(vue).toContain("const open = ref(false);");
      expect(vue).toContain('<button @click="open = !open">{{ props.label }}</button>');
      expect(vue).toContain('<p v-if="open">ASTRO_VUE_OPEN</p>');
      expect(await read(outDir, "src/components/SvelteLikes.js")).toContain("ASTRO_SVELTE");
      const islands = JSON.parse(await read(outDir, ".chunks/html/index.astro.json")) as { islands: Array<{ component: string; props: unknown }> };
      expect(islands.islands.map((i) => i.component)).toEqual(["ReactCounter", "VueToggle", "SvelteLikes"]);
      expect(islands.islands[1]!.props).toEqual({ label: "ASTRO_VUE_LABEL" });
      const standalone = await read(outDir, "html/index.standalone.html");
      expect(standalone).toContain('data-component="ReactCounter"');
      expect(standalone).toContain('data-component-src="src/components/ReactCounter.jsx"');
      expect(standalone).toContain('data-component="VueToggle"');
    },
    TIMEOUT,
  );
});

describe("angular", () => {
  test(
    "components, pipe, service and routes come back as Angular source with templates",
    async () => {
      const { outDir, manifest } = await runOn(serve("site-angular", { serveMaps: false }).url, { crawlDepth: 1 });
      expect(await brokenImports(outDir)).toEqual([]);
      expect(await unresolvedModules(outDir)).toEqual([]);
      expect(manifest.bundler.adapter).toBe("angular");
      for (const pkg of ["@angular/core", "@angular/router"]) expect(manifest.summary.quality.identifiedPackages).toContain(pkg);
      expect(await exists(outDir, "tsconfig.json")).toBe(true);
      expect(manifest.sourceReadiness).toEqual({ status: "source-exported", buildVerification: "not-run" });
      const pkg = JSON.parse(await read(outDir, "package.json"));
      expect(pkg.dependencies["@angular/core"]).toBeTruthy();
      expect(pkg.dependencies["@angular/router"]).toBeUndefined();
      expect(pkg.scripts.start).toBe("node .unbundle/start.mjs");
      expect(pkg.scripts.build).toBeUndefined();

      const main = await read(outDir, "src/main.ts");
      expect(main).toContain("bootstrapApplication(AppComponent");
      const app = await read(outDir, "src/app/app.component.ts");
      // These classes and the router provider are part of the same captured DI runtime.
      // A similarly named npm import could resolve yet refer to different tokens.
      const entry = manifest.modules.find((module) => module.localPath === "src/main.ts");
      expect(entry?.parts).toContain(ANGULAR_RUNTIME);
      expect(entry?.parts).toContain("src/app/app.component.ts");
      const capture = manifest.files.find((file) => file.url === entry?.chunkUrl);
      expect(capture?.localPath).toMatch(/^\.chunks\//);
      const original = parseForFile(capture!.localPath!, await read(outDir, capture!.localPath!)).program;
      const appRoot = ivyMetadata(original, "ɵcmp").find((metadata) => selectors(metadata).some(([selector]) => selector === "app-root"));
      expect(appRoot).toBeDefined();
      const capturedDirectives = ids(field(appRoot!, "dependencies"));
      expect(capturedDirectives).toHaveLength(2);

      const appAst = parseForFile("app.component.ts", app).program;
      const imports = appAst.body.filter((statement) => t.isImportDeclaration(statement));
      const runtimeImport = imports.find((statement) => statement.source.value === "../_chunks/angular-runtime");
      expect(runtimeImport?.specifiers).toHaveLength(2);
      const bindings = runtimeImport?.specifiers.filter((specifier) => t.isImportSpecifier(specifier)) ?? [];
      expect(bindings.map((specifier) => literalKey(specifier.imported))).toEqual(capturedDirectives);
      expect(app).toContain(`imports: [${bindings.map((specifier) => specifier.local.name).join(", ")}]`);
      expect(imports.some((statement) => statement.source.value === "@angular/router")).toBe(false);

      const runtime = parseForFile(ANGULAR_RUNTIME, await read(outDir, ANGULAR_RUNTIME)).program;
      for (const [index, selector] of [["router-outlet"], ["", "routerLink", ""]].entries()) {
        expect(declaredDirective(original, capturedDirectives[index]!)).toEqual([[selector]]);
        expect(declaredDirective(runtime, capturedDirectives[index]!)).toEqual([[selector]]);
      }
      const boot = runtime.body.find((statement): statement is t.FunctionDeclaration => t.isFunctionDeclaration(statement) && statement.id?.name === "bootstrapApplication");
      expect(boot?.params).toHaveLength(3);
      expect(t.isIdentifier(boot?.params[2]) && boot.params[2].optional).toBe(true);
      const mainAst = parseForFile("main.ts", main).program;
      const provider = mainAst.body.find((statement): statement is t.ImportDeclaration => t.isImportDeclaration(statement) && statement.source.value === "./_chunks/angular-runtime")
        ?.specifiers.find((specifier) => t.isImportSpecifier(specifier) && specifier.local.name !== "bootstrapApplication");
      expect(t.isImportSpecifier(provider)).toBe(true);
      const providerName = t.isImportSpecifier(provider) ? literalKey(provider.imported) : null;
      expect(runtime.body.some((statement) => t.isFunctionDeclaration(statement) && statement.id?.name === providerName)).toBe(true);
      expect(original.body.some((statement) => t.isFunctionDeclaration(statement) && statement.id?.name === providerName)).toBe(true);
      expect(main).toContain(`${provider?.local.name}(routes)`);
      expect(app).toContain('<a routerLink="/about">About</a>');
      expect(app).toContain("<router-outlet />");
      const counter = await read(outDir, "src/app/counter/counter.component.ts");
      expect(counter).toContain('selector: "app-counter"');
      expect(counter).toContain('<button (click)="change(1)" [disabled]="atMax()">+</button>');
      expect(counter).toContain("<span>NG_COUNT {{ count() }}</span>");
      expect(counter).toContain("@if (atMax()) {");
      expect(counter).toContain("export class CounterComponent");
      const todos = await read(outDir, "src/app/todo-list/todo-list.component.ts");
      expect(todos).toContain("@for (todo of service.todos(); track todo.id) {");
      expect(todos).toContain("{{ todo.title | shout }}");
      expect(todos).toContain("} @empty {");
      expect(await read(outDir, "src/app/shout.pipe.ts")).toContain('@Pipe({');
      expect(await read(outDir, "src/app/app.routes.ts")).toContain('import("@/app/about/about.component")');
      expect(await read(outDir, "src/app/about/about.component.ts")).toContain("<h1>NG_ABOUT_TITLE</h1>");
    },
    TIMEOUT,
  );
});
