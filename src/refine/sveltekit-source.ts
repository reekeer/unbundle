import { posix } from "node:path";
import { parse as parseSvelte, type AST } from "svelte/compiler";
import { kitDictionary } from "../adapters/sveltekit.ts";
import { htmlResources, inlineScripts, parseHtml } from "../browser/discover.ts";
import type { OutputTree } from "../output.ts";
import type { Asset, Manifest, Page, SourceMapResult } from "../types.ts";
import { literalKey, parseForFile, t } from "../unpack/ast.ts";

const KIT_SCRIPT = /^\/_app\/immutable\/(entry|nodes|chunks)\/[\w.-]+\.js$/;
const PATH = /^(?:\.\.?\/)*(src\/(?:routes|lib)\/(?:[A-Za-z0-9_-]+\/)*[+A-Za-z0-9_.-]+\.(?:js|svelte))$/;
const ROUTE = /^\/(?:[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*)?$/;
const RASTER_PATH = /^\/(?:[A-Za-z0-9][A-Za-z0-9_-]{0,63}\/)*[A-Za-z0-9][A-Za-z0-9_.-]{0,63}\.(png|jpe?g|gif|webp)$/i;
const RASTER_TYPES: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };
const LIBRARIES = new Set(["svelte", "svelte/store", "$app/navigation", "$app/paths", "$app/state", "$app/stores"]);
const TEMPLATE = '<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8" />\n<meta name="viewport" content="width=device-width, initial-scale=1" />\n%sveltekit.head%\n</head>\n<body><div style="display: contents">%sveltekit.body%</div></body>\n</html>\n';

interface SourcePlacement {
  path: string;
  content: string;
  previous: Set<string>;
}

interface StaticImage {
  url: string;
  path: string;
  bytes: Uint8Array;
}

export interface SvelteKitSources {
  routes: string[];
  files: SourcePlacement[];
  staticImages?: StaticImage[];
}

function staticImage(asset: Asset, url: URL): StaticImage | null {
  const ext = RASTER_PATH.exec(url.pathname)?.[1]?.toLowerCase();
  const bytes = asset.bytes;
  if (!ext || url.pathname.length > 256 || asset.ref.type !== "media" || !bytes?.length || asset.contentType.split(";")[0]?.trim().toLowerCase() !== RASTER_TYPES[ext]) return null;
  const header = Buffer.from(bytes.subarray(0, 12));
  const matches = ext === "png" ? bytes.length >= 33 && header.subarray(0, 8).toString("hex") === "89504e470d0a1a0a" :
    ext === "jpg" || ext === "jpeg" ? header.subarray(0, 3).toString("hex") === "ffd8ff" :
    ext === "gif" ? /^(GIF87a|GIF89a)$/.test(header.subarray(0, 6).toString("latin1")) :
    header.subarray(0, 4).toString("latin1") === "RIFF" && header.subarray(8, 12).toString("latin1") === "WEBP";
  return matches ? { url: url.href, path: `static${url.pathname}`, bytes } : null;
}

function collectStaticImages(fragment: AST.Fragment, images: Set<string>): void {
  for (const node of fragment.nodes) if (node.type === "RegularElement") {
    if (node.name === "img" && !node.attributes.some((attribute) => attribute.type === "SpreadAttribute" ||
      (attribute.type !== "Attribute" && "name" in attribute && attribute.name === "src"))) {
      for (const attr of node.attributes) if (attr.type === "Attribute" && attr.name === "src" &&
        Array.isArray(attr.value) && attr.value.length === 1 && attr.value[0]?.type === "Text" && RASTER_PATH.test(attr.value[0].data)) images.add(attr.value[0].data);
    }
    collectStaticImages(node.fragment, images);
  }
}

function staticHydration(page: Page, leaf: number): boolean {
  const scripts = inlineScripts(page);
  if (scripts.length !== 1 || !scripts[0]!.code.includes("__sveltekit_")) return false;
  let matches = 0;
  t.traverseFast(parseForFile("bootstrap.js", scripts[0]!.code), (node) => {
    if (!t.isCallExpression(node) || !t.isMemberExpression(node.callee) || node.callee.computed ||
      !t.isIdentifier(node.callee.property, { name: "start" }) || !t.isObjectExpression(node.arguments[2])) return;
    const fields = new Map(node.arguments[2].properties.flatMap((p) => t.isObjectProperty(p) && !p.computed ?
      [[literalKey(p.key), p.value] as const] : []));
    const data = fields.get("data"), ids = fields.get("node_ids");
    if (t.isArrayExpression(data) && t.isArrayExpression(ids) && ids.elements.length === data.elements.length &&
      t.isNumericLiteral(ids.elements.at(-1), { value: leaf }) && data.elements.every((item) => t.isNullLiteral(item)) &&
      t.isNullLiteral(fields.get("form")) && t.isNullLiteral(fields.get("error"))) matches++;
  });
  return matches === 1;
}

function explicitlyPrerendered(code: string): boolean {
  const body = parseForFile("layout.js", code).program.body;
  const declaration = t.isExportNamedDeclaration(body[0]) ? body[0].declaration : null;
  const value = t.isVariableDeclaration(declaration, { kind: "const" }) && declaration.declarations.length === 1 ? declaration.declarations[0] : null;
  return body.length === 1 && !!value && t.isIdentifier(value.id, { name: "prerender" }) && t.isBooleanLiteral(value.init, { value: true });
}

function sourceDependencies(path: string, content: string, files: ReadonlyMap<string, SourcePlacement>, images: Set<string>): boolean {
  const chunks: string[] = [];
  if (path.endsWith(".svelte")) {
    const svelte = parseSvelte(content, { modern: true });
    collectStaticImages(svelte.fragment, images);
    for (const script of [svelte.instance, svelte.module]) if (script) {
      if (script.attributes.some((attribute) => attribute.name === "lang" || attribute.name === "src")) return false;
      const { start, end } = script.content as { start?: number; end?: number };
      if (typeof start !== "number" || typeof end !== "number") return false;
      chunks.push(content.slice(start, end));
    }
  } else chunks.push(content);
  function local(source: string): boolean {
    const target = source.startsWith("$lib/") ? posix.normalize(posix.join("src/lib", source.slice(5))) :
      /^\.{1,2}\//.test(source) ? posix.normalize(posix.join(posix.dirname(path), source)) : null;
    return target ? [target, `${target}.js`, `${target}.svelte`, `${target}/index.js`].some((candidate) => files.has(candidate)) : LIBRARIES.has(source);
  }
  return chunks.every((source) => {
    const ast = parseForFile("app.js", source);
    if ((ast as { errors?: unknown[] }).errors?.length) return false;
    let safe = true;
    t.traverseFast(ast, (node) => {
      if (t.isImportDeclaration(node) || t.isExportAllDeclaration(node) || t.isExportNamedDeclaration(node)) {
        if (node.source && !local(node.source.value)) safe = false;
      }
      if (t.isImportExpression(node) || t.isCallExpression(node) && (t.isImport(node.callee) ||
        t.isIdentifier(node.callee) && /^(require|fetch)$/.test(node.callee.name))) safe = false;
    });
    return safe;
  });
}

/** Plan a source build only when a complete static root-mounted client capture proves the routes and their source closure. */
export function planSvelteKitSources(
  tree: OutputTree,
  pages: Page[],
  assets: ReadonlyMap<string, Asset>,
  maps: ReadonlyMap<string, SourceMapResult>,
  original: Manifest["sources"],
): SvelteKitSources | null {
  const start = pages[0];
  if (!start || start.url.pathname !== "/" || start.url.search || !assets.size) return null;
  const captured = new Map<string, SourceMapResult>();
  const staticImages = new Map<string, StaticImage>();
  const renderedImages = new Set(pages.flatMap((page) => parseHtml(page.html).querySelectorAll("img[src]").map((image) => image.getAttribute("src"))));
  for (const asset of assets.values()) {
    const url = new URL(asset.ref.url), map = maps.get(asset.ref.url);
    if (url.origin !== start.url.origin || url.search || asset.finalUrl !== asset.ref.url) return null;
    if (url.pathname.endsWith(".map") && KIT_SCRIPT.test(url.pathname.slice(0, -4))) continue;
    if (!KIT_SCRIPT.test(url.pathname)) {
      const image = renderedImages.has(url.pathname) && staticImage(asset, url);
      if (!image) return null;
      staticImages.set(image.url, image);
      continue;
    }
    if (!map || map.missingContent.length || !map.sources.length) return null;
    captured.set(url.pathname, map);
  }
  const app = [...assets.values()].filter((asset) => /\/_app\/immutable\/entry\/app\.[\w-]+\.js$/.test(new URL(asset.ref.url).pathname));
  if (app.length !== 1) return null;
  const routes = kitDictionary(app[0]!.body);
  if (!routes.has("/") || routes.size !== pages.length || new Set(pages.map((page) => page.url.pathname)).size !== routes.size) return null;
  for (const page of pages) {
    const leaf = routes.get(page.url.pathname);
    if (page.url.origin !== start.url.origin || page.url.search || !ROUTE.test(page.url.pathname) || leaf === undefined ||
      !staticHydration(page, leaf) || htmlResources(page).some((ref) => {
        const url = new URL(ref.url);
        return !(ref.type === "media" && staticImages.has(url.href)) &&
          (url.origin !== start.url.origin || url.search || !captured.has(url.pathname));
      })) return null;
    const matching = [...captured].filter(([path]) => path.startsWith(`/_app/immutable/nodes/${leaf}.`));
    const route = `src/routes${page.url.pathname === "/" ? "" : page.url.pathname}/+page.svelte`;
    if (matching.length !== 1 || !matching[0]![1].sources.some((file) => file.path === route)) return null;
  }

  const files = new Map<string, SourcePlacement>();
  const recorded = new Map(original.map((record) => [`${record.mapUrl}\0${record.source}`, record.localPath]));
  const byPath = new Map(tree.all().map((file) => [file.path.toLowerCase(), file]));
  for (const map of captured.values()) for (const source of map.sources) {
    const path = PATH.exec(source.originalPath)?.[1];
    if (!path) {
      if (/^(?:\.\.?\/)*src\//.test(source.originalPath)) return null;
      continue;
    }
    if (path !== source.path || /(?:^|\/)(?:server|\.[^/]+)\/|\.(?:server|test|spec)\./.test(path)) return null;
    const prev = recorded.get(`${map.mapUrl}\0${source.originalPath}`);
    if (!prev || byPath.get(prev.toLowerCase())?.kind !== "source" || !source.content.trim()) return null;
    const file = files.get(path) ?? { path, content: source.content, previous: new Set<string>() };
    if (file.content !== source.content) return null;
    file.previous.add(prev);
    files.set(path, file);
  }
  const layout = files.get("src/routes/+layout.js");
  if (!layout || !explicitlyPrerendered(layout.content)) return null;
  const sourceRoutes = [...files.keys()].filter((path) => path.startsWith("src/routes/") && path.endsWith("/+page.svelte"));
  if (sourceRoutes.length !== routes.size || !sourceRoutes.every((path) => routes.has(path.slice("src/routes".length, -"/+page.svelte".length) || "/"))) return null;
  const images = [...staticImages.values()];
  const targets = new Set([...files.keys(), ...images.map(({ path }) => path), "src/app.html", "svelte.config.js", "vite.config.js", ".unbundle/sveltekit-source.json"].map((path) => path.toLowerCase()));
  const sourceImages = new Set<string>();
  if (targets.size !== files.size + images.length + 4 || [...byPath.keys()].some((path) => {
    if ([...targets].some((target) => path.startsWith(`${target}/`) || target.startsWith(`${path}/`))) return true;
    if (path.startsWith("src/routes/") || targets.has(path)) return ![...files.values()].some((file) => file.previous.has(byPath.get(path)!.path));
    return false;
  }) ||
    [...files.values()].some((file) => {
      const current = byPath.get(file.path.toLowerCase());
      return current && !file.previous.has(current.path) || !sourceDependencies(file.path, file.content, files, sourceImages);
    }) || sourceImages.size !== images.length || images.some((image) => !sourceImages.has(new URL(image.url).pathname))) return null;
  return { routes: [...routes.keys()], files: [...files.values()], ...(images.length ? { staticImages: images } : {}) };
}

export function writeSvelteKitSources(tree: OutputTree, plan: SvelteKitSources): Map<string, string> {
  const moved = new Map<string, string>();
  for (const { path, content, previous } of plan.files) {
    for (const old of previous) {
      tree.remove(old);
      moved.set(old, path);
    }
    tree.add({ path, content, kind: "source", renamable: false, noFormat: true });
  }
  for (const { path, bytes } of plan.staticImages ?? []) tree.add({ path, content: "", bytes, kind: "media", renamable: false, noFormat: true });
  tree.add({ path: "src/app.html", content: TEMPLATE, kind: "data", renamable: false });
  tree.add({
    path: ".unbundle/sveltekit-source.json", kind: "data", renamable: false,
    content: `${JSON.stringify({ routes: plan.routes, source: "embedded source maps", scaffold: "static SvelteKit build", buildVerification: "not-run",
      ...(plan.staticImages ? { staticImages: plan.staticImages.map(({ url, path, bytes }) => ({ url, path, size: bytes.byteLength, source: "captured response" })) } : {}) }, null, 2)}\n`,
  });
  return moved;
}
