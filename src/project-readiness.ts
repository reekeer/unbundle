import { parse } from "node-html-parser";
import { SVELTEKIT_BUILD_CONFIG, SVELTEKIT_BUILD_DEPENDENCIES, SVELTEKIT_BUILD_SCRIPTS } from "./project.ts";
import type { OutputFile, Preview, SourceReadiness } from "./types.ts";

const SOURCE_PATH = /^(?:src|app)\/.+\.(?:[cm]?[jt]sx?|vue|svelte|astro)$/;
const NON_PROJECT_PATH = /(?:^|\/)(?:vendor|node_modules)\/|\.d\.[cm]?ts$/;

interface ProjectPackage {
  scripts?: Record<string, unknown>;
  devDependencies?: Record<string, unknown>;
}

function readJson<T>(file: OutputFile | undefined): T | null {
  if (!file) return null;
  try {
    return JSON.parse(file.content) as T;
  } catch {
    return null;
  }
}

function kitBuildConfigured(byPath: ReadonlyMap<string, OutputFile>, sources: ReadonlySet<string>, pkg: ProjectPackage, routes: readonly string[]): boolean {
  if (!routes.includes("/") ||
      !Object.entries(SVELTEKIT_BUILD_SCRIPTS).every(([name, command]) => pkg.scripts?.[name] === command) ||
      !Object.entries(SVELTEKIT_BUILD_CONFIG).every(([path, code]) => byPath.get(path)?.content.trim() === code.trim()) ||
      !Object.entries(SVELTEKIT_BUILD_DEPENDENCIES).every(([name, version]) => pkg.devDependencies?.[name] === version)) return false;

  // The marker is output metadata, not trusted evidence that a capture can be rebuilt.
  const marker = readJson<{ source?: unknown; scaffold?: unknown; buildVerification?: unknown; routes?: unknown }>(byPath.get(".unbundle/sveltekit-source.json"));
  const markedRoutes = marker?.routes;
  const app = byPath.get("src/app.html")?.content;
  const original = (path: string) => sources.has(path) && byPath.get(path)?.kind === "source";
  return marker?.source === "embedded source maps" && marker.scaffold === "static SvelteKit build" && marker.buildVerification === "not-run" &&
    Array.isArray(markedRoutes) && markedRoutes.length === routes.length && routes.every((route) => markedRoutes.includes(route)) &&
    !!app?.includes("%sveltekit.head%") && app.includes("%sveltekit.body%") && original("src/routes/+layout.js") &&
    routes.every((route) => original(`src/routes${route === "/" ? "" : route}/+page.svelte`));
}

export function projectReadiness(files: readonly OutputFile[], mode: Preview["mode"], verifiedKitRoutes?: readonly string[]): SourceReadiness {
  const sources = new Set(files.filter((file) => !file.library && (file.kind === "source" || file.kind === "module" || file.kind === "script") &&
    SOURCE_PATH.test(file.path) && !NON_PROJECT_PATH.test(file.path) && file.content.trim()).map((file) => file.path));

  if ((mode === "vite" || mode === "static" && verifiedKitRoutes?.length) && sources.size) {
    const byPath = new Map(files.map((file) => [file.path, file]));
    const pkg = readJson<ProjectPackage>(byPath.get("package.json"));
    if (pkg?.scripts?.start === "node .unbundle/start.mjs" && byPath.get(".unbundle/start.mjs")?.content.trim()) {
      const index = byPath.get("index.html");
      if (mode === "vite" && index) {
        const html = parse(index.content, { blockTextElements: { script: true, style: true, noscript: true, pre: true, textarea: true } });
        const entries = html.querySelectorAll('script[type="module"][src]')
          .map((script) => script.getAttribute("src")?.split(/[?#]/, 1)[0])
          .filter((src): src is string => !!src?.startsWith("/src/"))
          .map((src) => src.slice(1));
        if (entries.length === 1 && sources.has(entries[0]!)) {
          return { status: "source-preview-configured", entry: entries[0]!, buildVerification: "not-run" };
        }
      }

      if (mode === "static" && verifiedKitRoutes?.length && kitBuildConfigured(byPath, sources, pkg, verifiedKitRoutes)) {
        return { status: "source-build-configured", framework: "sveltekit", routes: [...verifiedKitRoutes], buildVerification: "not-run" };
      }
    }
  }

  return { status: sources.size ? "source-exported" : "snapshot-only", buildVerification: "not-run" };
}

export function describeReadiness(readiness: SourceReadiness): string {
  switch (readiness.status) {
    case "source-preview-configured": return `source preview configured (${readiness.entry}); build not run`;
    case "source-build-configured": return "SvelteKit source build configured (npm run build); npm start serves snapshot; build not run";
    case "source-exported": return "source files exported; source preview not configured; build not run";
    case "snapshot-only": return "snapshot only; no project source files exported";
  }
}
