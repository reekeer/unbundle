import { parse } from "node-html-parser";
import type { OutputFile, Preview, SourceReadiness } from "./types.ts";

const SOURCE_PATH = /^(?:src|app)\/.+\.(?:[cm]?[jt]sx?|vue|svelte|astro)$/;
const NON_PROJECT_PATH = /(?:^|\/)(?:vendor|node_modules)\/|\.d\.[cm]?ts$/;

function hasStartScript(file: OutputFile | undefined): boolean {
  if (!file) return false;
  try {
    return JSON.parse(file.content)?.scripts?.start === "node .unbundle/start.mjs";
  } catch {
    return false;
  }
}

export function projectReadiness(files: readonly OutputFile[], mode: Preview["mode"]): SourceReadiness {
  const sources = new Set(files.filter((file) => !file.library && (file.kind === "source" || file.kind === "module" || file.kind === "script") &&
    SOURCE_PATH.test(file.path) && !NON_PROJECT_PATH.test(file.path) && file.content.trim()).map((file) => file.path));

  if (mode === "vite" && sources.size) {
    const byPath = new Map(files.map((file) => [file.path, file]));
    const index = byPath.get("index.html");
    if (index && byPath.get(".unbundle/start.mjs")?.content.trim() && hasStartScript(byPath.get("package.json"))) {
      const html = parse(index.content, { blockTextElements: { script: true, style: true, noscript: true, pre: true, textarea: true } });
      const entries = html.querySelectorAll('script[type="module"][src]')
        .map((script) => script.getAttribute("src")?.split(/[?#]/, 1)[0])
        .filter((src): src is string => !!src?.startsWith("/src/"))
        .map((src) => src.slice(1));
      if (entries.length === 1 && sources.has(entries[0]!)) {
        return { status: "source-preview-configured", entry: entries[0]!, buildVerification: "not-run" };
      }
    }
  }

  return { status: sources.size ? "source-exported" : "snapshot-only", buildVerification: "not-run" };
}

export function describeReadiness(readiness: SourceReadiness): string {
  switch (readiness.status) {
    case "source-preview-configured": return `source preview configured (${readiness.entry}); build not run`;
    case "source-exported": return "source files exported; source preview not configured; build not run";
    case "snapshot-only": return "snapshot only; no project source files exported";
  }
}
