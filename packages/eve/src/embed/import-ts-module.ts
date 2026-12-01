import { mkdir, readFile, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { rolldown } from "rolldown";

import { sha256Hex } from "#shared/digest.js";

const TS_EXTENSION = /\.[cm]?tsx?$/;

function isExternalSpecifier(
  id: string,
  entryPaths: ReadonlySet<string>,
  isResolved: boolean,
): boolean {
  if (entryPaths.has(id) || id.includes("?eve-mount=")) return false;
  if (id.startsWith("node:") || id === "eve" || id.startsWith("eve/")) return true;
  if (id.startsWith(".") || id.startsWith("\0")) return false;
  if (isResolved) {
    if (TS_EXTENSION.test(id)) return false;
    return id.includes("/node_modules/") || id.includes("\\node_modules\\");
  }
  return false;
}

function rawAssetPlugin() {
  return {
    name: "eve-raw-query",
    resolveId(source: string, importer: string | undefined) {
      if (importer === undefined) return null;
      if (source.endsWith("?raw")) {
        const clean = source.slice(0, -4);
        return `${resolve(dirname(importer), clean)}?raw`;
      }
      const mountIdx = source.indexOf("?eve-mount=");
      if (mountIdx !== -1) {
        const clean = source.slice(0, mountIdx);
        const query = source.slice(mountIdx);
        return `${resolve(dirname(importer), clean)}${query}`;
      }
      const importerMountIdx = importer.indexOf("?eve-mount=");
      if (importerMountIdx !== -1 && (source.startsWith("./") || source.startsWith("../"))) {
        const query = importer.slice(importerMountIdx);
        const cleanImporter = importer.slice(0, importerMountIdx);
        const resolved = resolve(dirname(cleanImporter), source);
        return `${resolved}${query}`;
      }
      return null;
    },
    async load(id: string) {
      if (id.endsWith("?raw")) {
        const content = await readFile(id.slice(0, -4), "utf8");
        return `export default ${JSON.stringify(content)};`;
      }
      const mountIdx = id.indexOf("?eve-mount=");
      if (mountIdx !== -1) {
        const cleanPath = id.slice(0, mountIdx);
        return {
          code: await readFile(cleanPath, "utf8"),
          moduleType: TS_EXTENSION.test(cleanPath) ? ("ts" as const) : ("js" as const),
        };
      }
      if (id.endsWith(".bin")) {
        const content = await readFile(id);
        return `export default ${JSON.stringify(`data:application/octet-stream;base64,${content.toString("base64")}`)};`;
      }
      return null;
    },
  };
}

export interface BundledModuleLoader {
  load(entryPath: string): Promise<Record<string, unknown> | undefined>;
}

export function createBundledModuleLoader(input: {
  readonly appRoot: string;
  readonly cacheBust: string;
  readonly entryPaths: readonly string[];
}): BundledModuleLoader {
  const unique = [...new Set(input.entryPaths.map((p) => resolve(p)))];
  const entrySet = new Set(unique);
  let built: Promise<ReadonlyMap<string, string>> | undefined;
  const loaded = new Map<string, Promise<Record<string, unknown>>>();

  const build = (): Promise<ReadonlyMap<string, string>> => {
    built ??= (async () => {
      if (unique.length === 0) return new Map();
      const batchKey = sha256Hex(`${input.cacheBust}:${unique.join("\0")}`).slice(0, 16);
      const outDir = join(input.appRoot, ".eve", "dev-cache", `batch-${batchKey}`);
      await mkdir(outDir, { recursive: true });
      const entries: Record<string, string> = {};
      const byPath = new Map<string, string>();
      for (let i = 0; i < unique.length; i += 1) {
        const name = `m${i}`;
        entries[name] = unique[i]!;
        byPath.set(unique[i]!, join(outDir, `${name}.mjs`));
      }
      const bundle = await rolldown({
        external: (id, _importer, isResolved) => isExternalSpecifier(id, entrySet, isResolved),
        input: entries,
        moduleTypes: {
          ".md": "text",
          ".txt": "text",
        },
        platform: "node",
        plugins: [rawAssetPlugin()],
      });
      try {
        await bundle.write({
          chunkFileNames: "chunk-[hash].mjs",
          dir: outDir,
          entryFileNames: "[name].mjs",
          format: "esm",
        });
      } finally {
        await bundle.close();
      }
      return byPath;
    })();
    return built;
  };

  return {
    async load(entryPath: string): Promise<Record<string, unknown> | undefined> {
      const normalized = resolve(entryPath);
      if (!entrySet.has(normalized)) return undefined;
      let promise = loaded.get(normalized);
      if (promise === undefined) {
        promise = (async () => {
          const map = await build();
          const outFile = map.get(normalized)!;
          return (await import(pathToFileURL(outFile).href)) as Record<string, unknown>;
        })();
        loaded.set(normalized, promise);
      }
      return await promise;
    },
  };
}

export async function importReloadableModule(input: {
  readonly appRoot: string;
  readonly cacheBust: string;
  readonly entryPath: string;
}): Promise<Record<string, unknown>> {
  const cacheDir = join(input.appRoot, ".eve", "dev-cache");
  await mkdir(cacheDir, { recursive: true });
  const key = sha256Hex(`${input.entryPath}:${input.cacheBust}`).slice(0, 16);
  const outFile = join(cacheDir, `${key}.mjs`);
  const entrySet = new Set([input.entryPath]);
  const bundle = await rolldown({
    external: (id, _importer, isResolved) => isExternalSpecifier(id, entrySet, isResolved),
    input: input.entryPath,
    moduleTypes: {
      ".md": "text",
      ".txt": "text",
    },
    platform: "node",
    plugins: [rawAssetPlugin()],
  });
  try {
    await bundle.write({
      codeSplitting: false,
      file: outFile,
      format: "esm",
    });
  } finally {
    await bundle.close();
  }
  try {
    return (await import(pathToFileURL(outFile).href)) as Record<string, unknown>;
  } finally {
    await rm(outFile, { force: true }).catch(() => undefined);
    await rm(dirname(outFile), { recursive: false }).catch(() => undefined);
  }
}
