import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { extractToastStuntDb } from "@sindomecorp/toaststunt-db-extractor";
import { resolveBatches } from "../resolve/resolveMooCodeGraph.js";
import { withPropertyIndex } from "./propertyIndex.js";
import { indexVerbs } from "../indexVerbs.js";
import { exportSqlite } from "./exportSqlite.js";
import { VERSION } from "../version.js";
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
    if (snapshot.indexer_version === VERSION && !snapshot.parse_errors && snapshot.checkpoint_mtime === mtime) {
      return { skipped: true, snapshot };
    }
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
    const extracted = await extractToastStuntDb({
      inputPath: checkpoint, outputDir: extractDir, includeVerbCode: true, propertyValueMode: "references", quiet: true
    });
    if (extracted.stats.fatalErrorCount || !extracted.stats.objectCount) {
      throw new Error("Checkpoint extraction failed. Check the file format and completion status.");
    }
    // The extractor can warn and skip an orphan program. Duplicate program
    // records also collapse to one slot. Neither is a complete snapshot.
    const { programmedVerbCount, verbCodeFileCount, verbMetadataCount } = extracted.stats;
    if (programmedVerbCount !== verbCodeFileCount || programmedVerbCount > verbMetadataCount) {
      throw new Error("Checkpoint program count does not match extracted verb sources.");
    }
    const after = await stat(checkpoint);
    if (before.ino !== after.ino || before.size !== after.size || before.mtimeMs !== after.mtimeMs) {
      throw new Error("Checkpoint changed during extraction. Retry after the checkpoint completes.");
    }
    await withPropertyIndex(work, extractDir, async lookup => {
      await resolveBatches({ graphDir, extractDir, outputDir: resolvedDir, quiet: true }, lookup, async consume => {
        const { stats } = await indexVerbs({ extractDir, outputDir: graphDir, quiet: true }, consume);
        if (stats.parseErrorCount) {
          const diagnostics = await readFile(join(graphDir, "code_facts", "parse_errors.jsonl"), "utf8");
          throw new Error(`Graph refresh stopped because of parser errors.\n${diagnostics}`);
        }
      });
    });
    await rm(join(extractDir, "property_values.jsonl"));
    return await exportSqlite({ resolvedDir, outputPath, overwrite: true });
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
