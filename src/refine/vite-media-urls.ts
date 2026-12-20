import type { OutputTree } from "../output.ts";
import type { Asset, Manifest } from "../types.ts";
import { parseForFile, t, traverse } from "../unpack/ast.ts";

export type ViteModuleOrigin = Pick<Manifest["modules"][number], "localPath" | "parts" | "chunkUrl">;

function moduleRelativeUrls(path: string, code: string): Array<{ value: string; start: number; end: number }> {
  if (!code.includes("URL") || !code.includes("import")) return [];
  const found: Array<{ value: string; start: number; end: number }> = [];
  try {
    const ast = parseForFile(path, code);
    if ((ast as { errors?: unknown[] }).errors?.length) return [];
    traverse(ast, {
      NewExpression({ node, scope }) {
        if (!t.isIdentifier(node.callee, { name: "URL" }) || scope.getBinding("URL") || node.arguments.length !== 2) return;
        const [url, base] = node.arguments;
        if (!t.isMemberExpression(base) || base.computed || !t.isIdentifier(base.property, { name: "url" }) || !t.isMetaProperty(base.object) ||
            !t.isIdentifier(base.object.meta, { name: "import" }) || !t.isIdentifier(base.object.property, { name: "meta" })) return;
        const value = t.isStringLiteral(url) ? url.value : t.isTemplateLiteral(url) && !url.expressions.length ? url.quasis[0]?.value.cooked : null;
        if (!value || /^[/?#]|^[a-z][a-z\d+.-]*:|\\/i.test(value) || url?.start == null || url.end == null) return;
        found.push({ value, start: url.start, end: url.end });
      },
    });
  } catch { return []; }
  return found;
}

export function relocateViteMediaUrls(tree: OutputTree, modules: readonly ViteModuleOrigin[], assets: Map<string, Asset>, publicMedia: Map<string, string>, origin: string): void {
  if (!publicMedia.size) return;
  const owners = new Map<string, Set<string>>();
  for (const module of modules) {
    for (const path of [module.localPath, ...(module.parts ?? [])]) {
      if (!path) continue;
      const chunks = owners.get(path) ?? new Set<string>();
      chunks.add(module.chunkUrl);
      owners.set(path, chunks);
    }
  }
  const sources = new Map<string, Set<string>>();
  for (const file of tree.all()) {
    if (file.library || (file.kind !== "module" && file.kind !== "script") || !/\.[cm]?[jt]sx?$/.test(file.path)) continue;
    const chunks = owners.get(file.path);
    if (chunks?.size !== 1) continue;
    const [chunk] = chunks;
    if (!chunk) continue;
    const captured = assets.get(chunk);
    const capturedUrl = captured ? URL.parse(captured.finalUrl) : null;
    if (!captured || captured.ref.url !== chunk || capturedUrl?.origin !== origin || (captured.ref.type !== "module" && captured.ref.type !== "script")) continue;
    const refs = moduleRelativeUrls(file.path, file.content);
    if (!refs.length) continue;
    const published = sources.get(captured.finalUrl) ?? new Set(moduleRelativeUrls(capturedUrl.pathname, captured.body).map((ref) => ref.value));
    sources.set(captured.finalUrl, published);
    for (const ref of refs.sort((a, b) => b.start - a.start)) {
      if (!published.has(ref.value)) continue;
      const resolved = URL.parse(ref.value, capturedUrl);
      const publicPath = resolved && resolved.origin === origin && !resolved.search && !resolved.hash ? publicMedia.get(resolved.pathname) : undefined;
      if (!publicPath) continue;
      // Use the recovered project's base and keep media as a live public request, not Vite-inlined bytes.
      const value = `import.meta.env.BASE_URL + ${JSON.stringify(publicPath.slice(1))}`;
      file.content = file.content.slice(0, ref.start) + value + file.content.slice(ref.end);
    }
  }
}
