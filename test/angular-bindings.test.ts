import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { angularSourceCode } from "../src/refine/angular.ts";
import { parseProgram } from "../src/unpack/ast.ts";

function parseErrors(code: string): Array<{ message: string }> {
  return (parseProgram(code) as { errors?: Array<{ message: string }> }).errors ?? [];
}

const component = `export class Widget {
  static ɵcmp = ɵɵdefineComponent({
    selectors: [["app-widget"]], encapsulation: 2,
    template: function (flags, ctx) { if (flags & 1) ɵɵelement(0, "hr"); }
  });
}`;

test("recovers Angular decorators without rebinding colliding helpers, parameters or runtime values", async () => {
  const recovered = angularSourceCode(`
    import { ɵɵdefineComponent, ɵɵelement } from "@angular/core";
    export function Component(value) { return "local:" + value; }
    export const AngularComponent = "already reserved";
    export const helperValue = Component("preserved");
    export const callShadow = (Component) => Component("preserved");
    export const ViewEncapsulation = { None: 99 };
    ${component}
  `);
  expect(recovered).toBeTruthy();
  expect(recovered).toContain("Component as AngularComponent2");
  expect(recovered).toContain("ViewEncapsulation as AngularViewEncapsulation");
  expect(recovered).toContain("@AngularComponent2(");
  expect(recovered).toContain("export function Component(value)");
  expect(recovered).toContain('Component("preserved")');
  expect(parseErrors(recovered!)).toEqual([]);

  const dir = await mkdtemp(join(tmpdir(), "unbundle-angular-bindings-"));
  try {
    const core = join(dir, "node_modules/@angular/core");
    await mkdir(core, { recursive: true });
    await Bun.write(join(core, "package.json"), '{"type":"module","exports":"./index.js"}');
    await Bun.write(join(core, "index.js"), `
      export const ViewEncapsulation = { None: 2 };
      export function Component(metadata) {
        return (target) => Object.defineProperty(target, "fixtureMetadata", { value: metadata });
      }
    `);
    await Bun.write(join(dir, "tsconfig.json"), '{"compilerOptions":{"experimentalDecorators":true}}');
    await Bun.write(join(dir, "widget.ts"), recovered!);
    const result = Bun.spawnSync([process.execPath, "-e", `
      const { Widget, Component, AngularComponent, helperValue, callShadow, ViewEncapsulation } = await import("./widget.ts");
      process.stdout.write(JSON.stringify({ direct: Component("direct"), helperValue, shadow: callShadow((v) => "shadow:" + v), AngularComponent, localEnum: ViewEncapsulation.None, view: Widget.fixtureMetadata.encapsulation, template: Widget.fixtureMetadata.template.trim() }));
    `], { cwd: dir });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    expect(JSON.parse(result.stdout.toString())).toEqual({ direct: "local:direct", helperValue: "local:preserved", shadow: "shadow:preserved", AngularComponent: "already reserved", localEnum: 99, view: 2, template: "<hr />" });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("reuses existing Angular aliases and does not append named imports to a namespace import", () => {
  const reused = angularSourceCode(`
    import * as AngularCore from "@angular/core";
    import { Component as CoreComponent, ɵɵelement, ɵɵdefineComponent } from "@angular/core";
    export const keepNamespace = AngularCore.inject;
    ${component}
  `);
  expect(reused).toContain("@CoreComponent(");
  expect(reused).toContain('import * as AngularCore from "@angular/core"');
  expect(reused).toContain("Component as CoreComponent");
  expect(parseErrors(reused!)).toEqual([]);

  const namespaced = angularSourceCode(`
    import * as AngularCore from "@angular/core";
    export const keepNamespace = AngularCore.inject;
    ${component.replaceAll(/ɵɵ(?:element|defineComponent)/g, "AngularCore.$&")}
  `);
  expect(namespaced).toContain('import * as AngularCore from "@angular/core"');
  expect(namespaced).toContain('import { Component, ViewEncapsulation } from "@angular/core"');
  expect(parseErrors(namespaced!)).toEqual([]);
});
