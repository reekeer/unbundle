import generate from "@babel/generator";
import { posix } from "node:path";
import { relativeImport, type OutputTree } from "../output.ts";
import { literalKey, parseForFile, t, traverse, type NodePath } from "../unpack/ast.ts";
import { restoreAngularRuntimeTypes } from "./angular-runtime-types.ts";

function importedName(program: NodePath<t.Program>, local: string, source: string): string | null {
  const binding = program.scope.getOwnBinding(local);
  const spec = binding?.path.node;
  const declaration = binding?.path.parent;
  return t.isImportSpecifier(spec) && t.isImportDeclaration(declaration) && declaration.source.value === source ? literalKey(spec.imported) : null;
}

function angularBootstrap(program: NodePath<t.Program>, call: t.CallExpression): boolean {
  if (!t.isIdentifier(call.callee)) return false;
  if (importedName(program, call.callee.name, "@angular/platform-browser") === "bootstrapApplication") return true;
  if (call.callee.name !== "bootstrapApplication") return false;
  const binding = program.scope.getOwnBinding(call.callee.name);
  return !!binding?.constant && t.isFunctionDeclaration(binding.path.node) && binding.path.node.body.body.some((stmt) => {
    const invocation = t.isReturnStatement(stmt) ? stmt.argument : null;
    return t.isCallExpression(invocation) && t.isIdentifier(invocation.callee) && importedName(program, invocation.callee.name, "@angular/core") === "ɵinternalCreateApplication";
  });
}

function undefinedComparison(path: NodePath, parameter: string): "===" | "!==" | null {
  if (!path.isBinaryExpression() || (path.node.operator !== "===" && path.node.operator !== "!==") ||
    path.scope.hasBinding("undefined", { noGlobals: true })) return null;
  const { left, right, operator } = path.node;
  return t.isIdentifier(left, { name: parameter }) && t.isIdentifier(right, { name: "undefined" }) ||
    t.isIdentifier(right, { name: parameter }) && t.isIdentifier(left, { name: "undefined" }) ? operator : null;
}

function usedWithUndefinedFallback(ref: NodePath, parameter: string, fn: NodePath<t.FunctionDeclaration>): boolean {
  if (ref.parentPath && undefinedComparison(ref.parentPath, parameter)) return true;
  let branch = ref;
  for (let parent = branch.parentPath; parent && parent !== fn; branch = parent, parent = parent.parentPath) {
    if (!parent.isLogicalExpression() || parent.node.right !== branch.node) continue;
    const operator = undefinedComparison(parent.get("left"), parameter);
    if (operator === "===" && parent.node.operator === "||" || operator === "!==" && parent.node.operator === "&&") return true;
  }
  return false;
}

function acceptsMissingParameter(fn: NodePath<t.FunctionDeclaration>, index: number, allowForwarding: boolean): boolean {
  const parameter = fn.node.params[index];
  if (!t.isIdentifier(parameter)) return false;
  const binding = fn.scope.getOwnBinding(parameter.name);
  if (!binding?.constant || binding.identifier !== parameter || !binding.referencePaths.length) return false;
  // An implicit arguments read can also observe the omitted value. Do not infer in that case.
  let usesArguments = false;
  fn.traverse({ ReferencedIdentifier(path) { if (path.node.name === "arguments") usesArguments = true; } });
  return !usesArguments && binding.referencePaths.every((ref) => {
    const parent = ref.parentPath!;
    const node = parent.node;
    if (t.isOptionalMemberExpression(node) && node.optional && node.object === ref.node) return true;
    if (t.isOptionalCallExpression(node) && node.optional && node.callee === ref.node) return true;
    if (usedWithUndefinedFallback(ref, parameter.name, fn)) return true;
    // The local platform wrapper can transparently forward context to its provider-options helper.
    if (!allowForwarding || ref.getFunctionParent() !== fn || !t.isCallExpression(node) || !t.isIdentifier(node.callee) || node.arguments.some((arg) => t.isSpreadElement(arg))) return false;
    const forwarded = node.arguments.findIndex((argument) => argument === ref.node);
    const target = parent.scope.getBinding(node.callee.name);
    return forwarded >= 0 && !!target?.constant && target.scope === fn.scope.parent &&
      target.path.isFunctionDeclaration() && acceptsMissingParameter(target.path, forwarded, false);
  });
}

function restoreArity(program: NodePath<t.Program>, call: t.CallExpression): void {
  if (!t.isIdentifier(call.callee) || call.arguments.some((arg) => t.isSpreadElement(arg))) return;
  const binding = program.scope.getOwnBinding(call.callee.name);
  if (!binding?.constant || !binding.path.isFunctionDeclaration()) return;
  const fn = binding.path;
  for (let index = fn.node.params.length - 1; index >= call.arguments.length; index--) {
    const parameter = fn.node.params[index];
    if (!t.isIdentifier(parameter) || !acceptsMissingParameter(fn, index, true)) break;
    // `?` is erased: unlike defaulting parameters or padding the call, it preserves JS arity.
    parameter.optional = true;
  }
}

function restoreRuntimeArity(ast: t.File, program: NodePath<t.Program>, statements: ReadonlySet<t.Node>): void {
  traverse(ast, {
    CallExpression(path) {
      const { callee } = path.node;
      if (!t.isIdentifier(callee) || !path.findParent((p) => statements.has(p.node))) return;
      const binding = path.scope.getBinding(callee.name);
      if (binding?.path.isFunctionDeclaration() && binding.scope === program.scope && statements.has(binding.path.node)) {
        restoreArity(program, path.node);
      }
    },
  });
}

function rootComponent(program: NodePath<t.Program>, declaration: t.ClassDeclaration): boolean {
  if (!declaration.id || declaration.decorators?.length !== 1) return false;
  const call = declaration.decorators[0]!.expression;
  if (!t.isCallExpression(call) || !t.isIdentifier(call.callee) || importedName(program, call.callee.name, "@angular/core") !== "Component") return false;
  const metadata = call.arguments[0];
  return t.isObjectExpression(metadata) && metadata.properties.some((prop) => t.isObjectProperty(prop) && literalKey(prop.key) === "selector" && t.isStringLiteral(prop.value, { value: "app-root" }));
}

function pathSource(from: string, source: string): string | null {
  const path = source.replace(/[?#].*$/, "");
  if (path.startsWith("@/") || path.startsWith("~/")) return posix.join("src", path.slice(2));
  if (path.startsWith("@vendor/")) return posix.join("vendor", path.slice(8));
  if (path.startsWith("~~/")) return posix.normalize(path.slice(3));
  if (path.startsWith("/")) return posix.normalize(path.slice(1));
  return /^\.{1,2}\//.test(path) ? posix.normalize(posix.join(posix.dirname(from), path)) : null;
}

function staticSpecifier(node: t.Node | null | undefined): string | null {
  if (t.isStringLiteral(node)) return node.value;
  if (t.isTemplateLiteral(node) && node.expressions.length === 0) return node.quasis[0]?.value.cooked ?? null;
  return null;
}

function isEntryPath(path: string, entry: string): boolean {
  const stem = (p: string) => p.toLowerCase().replace(/\.[cm]?[jt]sx?$/, "");
  return stem(path) === stem(entry);
}

function hasImportTarget(paths: Set<string>, target: string): boolean {
  if (paths.has(target)) return true;
  const ext = posix.extname(target);
  const remap: Record<string, string[]> = { ".js": [".ts", ".tsx"], ".jsx": [".tsx"], ".mjs": [".mts"], ".cjs": [".cts"] };
  if (remap[ext]) return remap[ext].some((suffix) => paths.has(target.slice(0, -ext.length) + suffix));
  // Angular's common "./widget.component" is extensionless for module resolution.
  return !/^\.(?:[cm]?ts|tsx|json|css|html)$/.test(ext) &&
    [".ts", ".js", ".tsx", ".jsx", ".mts", ".mjs", "/index.ts", "/index.js"].some((suffix) => paths.has(target + suffix));
}

function includesEntryReference(tree: OutputTree, entry: string): boolean {
  const refersToEntry = (path: string, value: string) => {
    const source = pathSource(path, value);
    return !!source && isEntryPath(source, entry);
  };
  for (const file of tree.all()) {
    if (file.path === entry || (file.kind !== "module" && file.kind !== "script" && file.kind !== "source") || !/\.[cm]?[jt]sx?$/.test(file.path)) continue;
    if (!/\b(?:import|export|require)\b/.test(file.content)) continue;
    let found = false;
    try {
      t.traverseFast(parseForFile(file.path, file.content), (node) => {
        const source = t.isImportDeclaration(node) || t.isExportNamedDeclaration(node) || t.isExportAllDeclaration(node) || t.isImportExpression(node) ? node.source
          : t.isCallExpression(node) && (t.isImport(node.callee) || t.isIdentifier(node.callee, { name: "require" })) ? node.arguments[0] : null;
        const value = staticSpecifier(source);
        if (value !== null && refersToEntry(file.path, value)) found = true;
      });
    } catch { return true; }
    if (found) return true;
  }
  return false;
}

function importsFor(imports: t.ImportDeclaration[], from: string, to: string, names: ReadonlySet<string>, liveImports?: ReadonlySet<t.ImportDeclaration>): t.ImportDeclaration[] {
  return imports.flatMap((original) => {
    const clone = t.cloneNode(original, true);
    clone.specifiers = clone.specifiers.filter((spec) => names.has(spec.local.name));
    if (!clone.specifiers.length && !liveImports?.has(original)) return [];
    if (/^\.{1,2}\//.test(clone.source.value)) clone.source = t.stringLiteral(relativeImport(to, posix.normalize(posix.join(posix.dirname(from), clone.source.value))));
    return [clone];
  });
}

// Keep the runtime initializer in its original order, and import the same values into the app.
// A direct component-to-entry import would instead read bundled directives before they exist.
export function splitAngularEntry(tree: OutputTree): { entry: string; component: string; runtime: string } | null {
  const files = tree.all();
  const file = files.find((f) => f.kind === "module" && !f.library && /^src\/main\.[jt]s$/.test(f.path));
  if (!file) return null;
  const entry = file.path;
  const ext = posix.extname(entry);
  const paths = new Set(files.map((item) => item.path));
  const component = `src/app/app.component${ext}`;
  const runtime = `src/_chunks/angular-runtime${ext}`;
  if (files.some((f) => [component, runtime].some((path) => {
    const current = f.path.toLowerCase();
    return current === path || current.startsWith(`${path}/`) || path.startsWith(`${current}/`);
  }))) return null;
  const ast = parseForFile(entry, file.content);
  const errors = (ast as t.File & { errors?: Error[] }).errors ?? [];
  if (errors.length || ast.program.directives.length || ast.program.interpreter) return null;
  let program: NodePath<t.Program> | undefined;
  traverse(ast, { Program(path) { program = path; path.stop(); } });
  if (!program) return null;
  const body = ast.program.body;
  const declaration = body.at(-2);
  const bootstrap = body.at(-1);
  if (!t.isClassDeclaration(declaration) || !declaration.id || !rootComponent(program, declaration) || !t.isExpressionStatement(bootstrap)) return null;
  const expression = bootstrap.expression;
  const call = t.isCallExpression(expression) && t.isMemberExpression(expression.callee) && !expression.callee.computed && t.isIdentifier(expression.callee.property, { name: "catch" }) ? expression.callee.object : expression;
  if (!t.isCallExpression(call) || !angularBootstrap(program, call) || !t.isIdentifier(call.arguments[0], { name: declaration.id.name })) return null;
  const prefix = body.slice(0, -2);
  const imports = prefix.filter((stmt): stmt is t.ImportDeclaration => t.isImportDeclaration(stmt));
  const runtimeBody = prefix.slice(imports.length);
  if (!runtimeBody.length || prefix.some((stmt, i) => t.isExportDeclaration(stmt) || (i >= imports.length && t.isImportDeclaration(stmt)))) return null;
  const root = program.scope.getOwnBinding(declaration.id.name);
  if (!root?.constant || root.referencePaths.some((ref) => ref.node !== call.arguments[0] && !ref.findParent((p) => p.node === declaration))) return null;

  let unsafe = false;
  let nameOccupied = false;
  const rebaseImports: Array<() => void> = [];
  traverse(ast, {
    enter(path) {
      const node = path.node;
      if (t.isIdentifier(node, { name: "AppComponent" })) nameOccupied = true;
      if (t.isMetaProperty(node) || node.type.startsWith("TS") ||
          ((t.isAwaitExpression(node) || (t.isForOfStatement(node) && node.await)) && !path.getFunctionParent()) ||
          (t.isCallExpression(node) && (t.isIdentifier(node.callee, { name: "eval" }) || t.isIdentifier(node.callee, { name: "require" })))) unsafe = true;
      const dynamic = t.isImportExpression(node) || (t.isCallExpression(node) && t.isImport(node.callee));
      if (!dynamic) return;
      const source = staticSpecifier(t.isImportExpression(node) ? node.source : node.arguments[0]);
      const owner = path.getFunctionParent();
      const invoked = owner?.parentPath?.isCallExpression() && owner.parentPath.node.callee === owner.node;
      const attributes = t.isImportExpression(node) ? node.options != null : node.arguments.length !== 1;
      const target = source && /^\.{1,2}\//.test(source) ? pathSource(entry, source) : null;
      if (!source || !target || !hasImportTarget(paths, target) || !owner || invoked || attributes || isEntryPath(target, entry)) {
        unsafe = true;
        return;
      }
      const output = path.findParent((p) => p.node === declaration) ? component
        : path.findParent((p) => p.node === bootstrap) ? entry : runtime;
      if (output === entry) return;
      const suffix = source.match(/[?#].*$/)?.[0] ?? "";
      rebaseImports.push(() => {
        const specifier = t.stringLiteral(relativeImport(output, target) + suffix);
        if (t.isImportExpression(node)) node.source = specifier;
        else node.arguments[0] = specifier;
      });
    },
  });
  if (unsafe || (declaration.id.name !== "AppComponent" && nameOccupied) || includesEntryReference(tree, entry)) return null;

  const dependencies = (statement: t.Statement) => {
    const external = new Set<string>();
    const local = new Set<string>();
    const contains = (path: NodePath) => !!path.findParent((p) => p.node === statement);
    for (const [name, binding] of Object.entries(program!.scope.bindings)) {
      if (binding === root) continue;
      if (binding.constantViolations.some(contains)) return null;
      if (binding.referencePaths.some(contains)) (binding.kind === "module" ? external : local).add(name);
    }
    return { external, local };
  };
  const appUses = dependencies(declaration);
  const bootUses = dependencies(bootstrap);
  if (!appUses || !bootUses) return null;
  for (const rebase of rebaseImports) rebase();
  const runtimeStatements = new Set<t.Node>(runtimeBody);
  if (ext === ".ts") {
    restoreArity(program, call);
    restoreRuntimeArity(ast, program, runtimeStatements);
    restoreAngularRuntimeTypes(program, runtimeStatements);
  }
  // Export a readable alias without changing the class name observable at runtime.
  const rootExport = t.exportNamedDeclaration(null, [t.exportSpecifier(t.identifier(declaration.id.name), t.identifier("AppComponent"))]);
  call.arguments[0] = t.identifier("AppComponent");
  const from = (fileName: string, target: string, names: ReadonlySet<string>) => t.importDeclaration([...names].map((name) => t.importSpecifier(t.identifier(name), t.identifier(name))), t.stringLiteral(relativeImport(fileName, target.replace(/\.ts$/, ""))));
  const runtimeExports = [...new Set([...appUses.local, ...bootUses.local])].map((name) => t.exportSpecifier(t.identifier(name), t.identifier(name)));
  const runtimeUses = new Set<string>();
  const liveImports = new Set<t.ImportDeclaration>();
  for (const original of imports) {
    if (original.importKind === "type") continue;
    if (!original.specifiers.length) liveImports.add(original);
    for (const spec of original.specifiers) {
      if (t.isImportSpecifier(spec) && spec.importKind === "type") continue;
      const refs = program.scope.getOwnBinding(spec.local.name)?.referencePaths ?? [];
      if (ext === ".js" || refs.length) liveImports.add(original);
      if (refs.some((ref) => ref.findParent((p) => runtimeStatements.has(p.node)))) runtimeUses.add(spec.local.name);
    }
  }
  const rewritten = (statements: t.Statement[]) => generate(t.file(t.program(statements)), { comments: true, jsescOption: { minimal: true }, decoratorsBeforeExport: true }).code;
  // Retain original module evaluation order even when TS would now erase moved named bindings.
  const runtimeCode = rewritten([...importsFor(imports, entry, runtime, runtimeUses, liveImports), ...runtimeBody, t.exportNamedDeclaration(null, runtimeExports)]);
  const componentCode = rewritten([...(appUses.local.size ? [from(component, runtime, appUses.local)] : []), ...importsFor(imports, entry, component, appUses.external), declaration, rootExport]);
  const entryCode = rewritten([from(entry, runtime, bootUses.local), from(entry, component, new Set(["AppComponent"])), ...importsFor(imports, entry, entry, bootUses.external), bootstrap]);
  tree.add({ ...file, path: runtime, content: runtimeCode });
  tree.add({ ...file, path: component, content: componentCode });
  file.content = entryCode;
  return { entry, component, runtime };
}
