import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { extractToastStuntDb } from "@sindomecorp/toaststunt-db-extractor";
import { indexMooCodeGraph, resolveMooCodeGraph, validateExtractDir } from "../index.js";
import { exportSqlite } from "./exportSqlite.js";
import { querySqlite } from "./query.js";

// The scheduler serializes writers. Only the published file is needed by the API.
export async function refreshSqlite(checkpoint: string, outputPath: string, force = false) {
  const before = await stat(checkpoint);
  if (!before.isFile()) throw new Error("Expected a completed ToastStunt checkpoint file.");
  const mtime = before.mtime.toISOString();
  const existing = await stat(outputPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (existing && !force) {
    const { snapshot } = await querySqlite(outputPath, "status");
    if (!snapshot.parse_errors && snapshot.checkpoint_mtime === mtime) return { skipped: true, snapshot };
    if (snapshot.checkpoint_mtime && snapshot.checkpoint_mtime > mtime) {
      throw new Error("Checkpoint predates the published graph. Use --force for an intentional rollback.");
    }
  }
  const parent = dirname(resolve(outputPath));
  await mkdir(parent, { recursive: true });
  const work = await mkdtemp(join(parent, ".moo-refresh-"));
  const extractDir = join(work, "extract");
  const graphDir = join(work, "graph");
  const resolvedDir = join(work, "resolved");
  try {
    const extracted = await extractToastStuntDb({ inputPath: checkpoint, outputDir: extractDir, includeVerbCode: true, quiet: true });
    if (extracted.stats.fatalErrorCount || !extracted.stats.objectCount) {
      throw new Error("Checkpoint extraction failed. Check the file format and completion status.");
    }
    const after = await stat(checkpoint);
    if (before.ino !== after.ino || before.size !== after.size || before.mtimeMs !== after.mtimeMs) {
      throw new Error("Checkpoint changed during extraction. Retry after the checkpoint completes.");
    }
    const validation = await validateExtractDir(extractDir);
    if (!validation.valid) throw new Error(`Invalid checkpoint extract: ${JSON.stringify(validation.errors)}`);
    const { stats } = await indexMooCodeGraph({ extractDir, outputDir: graphDir, quiet: true });
    if (stats.parseErrorCount) {
      const diagnostics = await readFile(join(graphDir, "code_facts", "parse_errors.jsonl"), "utf8");
      throw new Error(`Graph refresh stopped because of parser errors.\n${diagnostics}`);
    }
    await resolveMooCodeGraph({ graphDir, extractDir, outputDir: resolvedDir, quiet: true });
    return await exportSqlite({ resolvedDir, outputPath, overwrite: true });
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
