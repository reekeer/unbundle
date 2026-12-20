import { preloadDeps } from "../adapters/vite.ts";
import { htmlResources, styleResources } from "../browser/discover.ts";
import type { Asset, AssetRef, Page } from "../types.ts";
import { type NodePath, parseProgram, t, traverse } from "../unpack/ast.ts";

type DynamicLoad = { from: string; to: string; styles: string[]; wrapper: t.CallExpression | null };

function literal(node: t.Node | null | undefined): string | undefined {
  if (t.isStringLiteral(node)) return node.value;
  if (t.isTemplateLiteral(node) && !node.expressions.length) return node.quasis[0]?.value.cooked ?? undefined;
}

function href(value: string | undefined, asset: Asset): string | undefined {
  if (!value || !/^(?:[./]|https?:\/\/)/.test(value)) return;
  const resolved = URL.parse(value, asset.finalUrl);
  if (!resolved || !/^https?:$/.test(resolved.protocol)) return;
  resolved.hash = "";
  return resolved.href;
}

function preloadCall(path: NodePath): t.CallExpression | null {
  const loader = path.getFunctionParent();
  const wrapper = loader?.parentPath;
  if ((!loader?.isArrowFunctionExpression() && !loader?.isFunctionExpression()) || loader.node.params.length ||
    !wrapper?.isCallExpression() || wrapper.node.arguments[0] !== loader.node || !t.isIdentifier(wrapper.node.callee)) return null;
  const binding = wrapper.scope.getBinding(wrapper.node.callee.name);
  if (!binding?.constant || !(binding.path.isVariableDeclarator() || binding.path.isFunctionDeclaration())) return null;
  let marker = false;
  t.traverseFast(binding.path.node, (node) => {
    if (literal(node) === "vite:preloadError") marker = true;
  });
  return marker ? wrapper.node : null;
}

function referencedFiles(call: t.CallExpression, table: AssetRef[]): AssetRef[] | null {
  const indices = call.arguments[0];
  if (call.arguments.length !== 1 || !t.isArrayExpression(indices)) return null;
  const refs: AssetRef[] = [];
  for (const index of indices.elements) {
    if (!t.isNumericLiteral(index) || !Number.isInteger(index.value) || !table[index.value]) return null;
    refs.push(table[index.value]!);
  }
  return refs;
}

/**
 * Recognize only local Vite preload-table CSS attached to a literal dynamic import
 * of a leaf chunk. Imports through custom loaders and shared CSS stay unclassified.
 */
export function lazyViteStyles(pages: Page[], assets: ReadonlyMap<string, Asset>): Map<string, string[]> {
  const scripts = [...assets.values()].filter((asset) =>
    asset.ref.type !== "style" && (/javascript/i.test(asset.contentType) || /^(module|script|worker)$/.test(asset.ref.type)),
  );
  const tables = new Map(scripts.map((asset) => [asset, preloadDeps(asset)]));
  if ([...tables.values()].every((table) => table.every((ref) => ref.type !== "style"))) return new Map();
  const eager = new Set(pages.flatMap(htmlResources).map((ref) => ref.url));
  const outgoing = new Set<string>();
  const loads = new Map<string, DynamicLoad[]>();
  const unprovenStyles = new Set<string>();
  const stylesFrom = new Map<string, Set<string>>();

  for (const asset of assets.values()) if (asset.ref.type === "style") {
    for (const ref of styleResources(asset.body, asset.finalUrl)) if (ref.type === "style") eager.add(ref.url);
  }
  for (const asset of scripts) {
    const from = asset.ref.url;
    const table = tables.get(asset)!;
    const tableStyles = table.filter((item) => item.type === "style").map((item) => item.url);
    for (const style of tableStyles) {
      const users = stylesFrom.get(style) ?? new Set<string>();
      users.add(from);
      stylesFrom.set(style, users);
    }
    if (!/\b(import|export)\b/.test(asset.body)) {
      for (const style of tableStyles) unprovenStyles.add(style);
      continue;
    }
    const represented = new Set<string>();
    const wrappers = new Map<t.CallExpression, number>();
    const mapCalls = new Set<t.CallExpression>();
    const local: DynamicLoad[] = [];
    try {
      const staticImport = (value: string | undefined) => {
        outgoing.add(from);
        const to = href(value, asset);
        if (to) eager.add(to);
      };
      const dynamic = (path: NodePath, source: t.Node | null | undefined) => {
        outgoing.add(from);
        const wrapper = preloadCall(path);
        if (wrapper) wrappers.set(wrapper, (wrappers.get(wrapper) ?? 0) + 1);
        const to = href(literal(source), asset);
        if (!to) return;
        const deps = wrapper?.arguments[1];
        const styles: string[] = [];
        const map = path.scope.getBinding("__vite__mapDeps");
        const declaration = map?.path.node;
        const boundTable = map?.constant && map.scope.path.isProgram() && t.isVariableDeclarator(declaration) &&
          declaration.start != null && declaration.end != null
          ? preloadDeps({ ...asset, body: asset.body.slice(declaration.start, declaration.end) }) : [];
        if (t.isCallExpression(deps) && t.isIdentifier(deps.callee, { name: "__vite__mapDeps" }) &&
          boundTable.length &&
          boundTable.length === table.length && boundTable.every((ref, i) => ref.url === table[i]?.url)) {
          const refs = referencedFiles(deps, table);
          const origin = new URL(from).origin;
          if (refs && new URL(to).origin === origin && refs.every((ref) => new URL(ref.url).origin === origin && (ref.type === "style" || ref.url === to))) {
            styles.push(...refs.filter((ref) => ref.type === "style").map((ref) => ref.url));
          }
        }
        local.push({ from, to, styles, wrapper });
      };
      const ast = parseProgram(asset.body);
      if ((ast as { errors?: unknown[] }).errors?.length) return new Map();
      traverse(ast, {
        ImportDeclaration(path) { staticImport(path.node.source.value); },
        ExportNamedDeclaration(path) { if (path.node.source) staticImport(path.node.source.value); },
        ExportAllDeclaration(path) { staticImport(path.node.source.value); },
        ImportExpression(path) { dynamic(path, path.node.source); },
        CallExpression(path) {
          if (t.isImport(path.node.callee)) dynamic(path, path.node.arguments[0]);
          else if (t.isIdentifier(path.node.callee, { name: "__vite__mapDeps" })) mapCalls.add(path.node);
        },
      });
    } catch {
      // Another captured module may statically import a candidate leaf; don't guess.
      return new Map();
    }
    for (const row of local) {
      if (row.wrapper && wrappers.get(row.wrapper) !== 1) row.styles = [];
      const deps = row.wrapper?.arguments[1];
      if (row.styles.length && t.isCallExpression(deps)) mapCalls.delete(deps);
      for (const style of row.styles) represented.add(style);
      const references = loads.get(row.to) ?? [];
      references.push(row);
      loads.set(row.to, references);
    }
    for (const call of mapCalls) {
      const refs = referencedFiles(call, table);
      for (const style of refs ? refs.filter((ref) => ref.type === "style").map((ref) => ref.url) : tableStyles) unprovenStyles.add(style);
    }
    for (const style of tableStyles) if (!represented.has(style)) unprovenStyles.add(style);
  }

  const candidates = new Map<string, DynamicLoad>();
  const owners = new Map<string, Set<string>>();
  for (const [to, references] of loads) {
    for (const row of references) for (const style of row.styles) {
      const targets = owners.get(style) ?? new Set<string>();
      targets.add(to);
      owners.set(style, targets);
    }
    const first = references[0]!;
    if (assets.get(to)?.finalUrl !== to || eager.has(to) || outgoing.has(to) || references.length !== 1 || !first.styles.length) continue;
    candidates.set(to, first);
  }
  const out = new Map<string, string[]>();
  for (const [to, { from, styles }] of candidates) {
    if (styles.every((style) => assets.get(style)?.ref.type === "style" && assets.get(style)?.finalUrl === style &&
      !eager.has(style) && !unprovenStyles.has(style) && owners.get(style)?.size === 1 && stylesFrom.get(style)?.size === 1 && stylesFrom.get(style)?.has(from))) {
      out.set(to, [...new Set(styles)]);
    }
  }
  return out;
}
