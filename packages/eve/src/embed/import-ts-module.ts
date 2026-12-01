import { mkdir, readFile, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { rolldown } from "rolldown";

import { sha256Hex } from "#shared/digest.js";

const TS_EXTENSION = /\.[cm]?tsx?$/;

function isExternalSpecifier(id: string, entryPath: string, isResolved: boolean): boolean {
  if (id === entryPath) return false;
  if (id.startsWith("node:") || id === "eve" || id.startsWith("eve/")) return true;
  if (id.startsWith(".") || id.startsWith("\0")) return false;
  if (isResolved) {
    if (TS_EXTENSION.test(id)) return false;
    return id.includes("/node_modules/") || id.includes("\\node_modules\\");
  }
  return false;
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
  const bundle = await rolldown({
    external: (id, _importer, isResolved) => isExternalSpecifier(id, input.entryPath, isResolved),
    input: input.entryPath,
    moduleTypes: {
      ".md": "text",
      ".txt": "text",
    },
    platform: "node",
    plugins: [
      {
        name: "eve-raw-query",
        resolveId(source, importer) {
          if (!source.endsWith("?raw") || importer === undefined) return null;
          const clean = source.slice(0, -4);
          return `${resolve(dirname(importer), clean)}?raw`;
        },
        async load(id) {
          if (id.endsWith("?raw")) {
            const content = await readFile(id.slice(0, -4), "utf8");
            return `export default ${JSON.stringify(content)};`;
          }
          if (id.endsWith(".bin")) {
            const content = await readFile(id);
            return `export default ${JSON.stringify(`data:application/octet-stream;base64,${content.toString("base64")}`)};`;
          }
          return null;
        },
      },
    ],
  });
  try {
    await bundle.write({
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
