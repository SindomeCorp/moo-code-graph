import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CodeGraphError } from "./errors/CodeGraphError.js";
import { JsonlWriter } from "./emit/JsonlWriter.js";
import { writeManifest } from "./emit/ManifestWriter.js";
import { addFactsToStats, createEmptyStats } from "./emit/StatsCollector.js";
import type { ExtractedFacts, ParseErrorFact } from "./facts/types.js";
import { extractFactsFromTree } from "./facts/extractFactsFromTree.js";
import { loadExtractManifest } from "./load/loadExtractManifest.js";
import { loadVerbs } from "./load/loadVerbs.js";
import { MooParser } from "./parser/MooParser.js";
import { parseVerbCode } from "./parser/parseVerbCode.js";
import { validateExtractDir } from "./validate/validateExtractDir.js";
import type { IndexMooCodeGraphOptions, IndexResult } from "./index.js";

/** @internal The SQLite refresh consumes each verb before the next one is parsed. */
export async function indexVerbs(
  options: IndexMooCodeGraphOptions,
  resolveVerb?: (facts: ExtractedFacts) => Promise<void>
): Promise<IndexResult> {
  options.onProgress?.({ phase: "load_manifest", message: "Loading extractor manifest" });
  const validation = await validateExtractDir(options.extractDir);
  const fatalValidationErrors = resolveVerb ? validation.errors : validation.errors.filter((error) => !isSourceFileReadError(options.extractDir, error.path));
  if (fatalValidationErrors.length > 0) {
    throw new CodeGraphError("Invalid extractor output directory", { errors: fatalValidationErrors });
  }

  const startedAt = new Date().toISOString();
  const manifest = await loadExtractManifest(options.extractDir);
  options.onProgress?.({ phase: "load_verbs", message: "Loading verb metadata" });
  const verbs = await loadVerbs(options.extractDir);
  const programmed = verbs.filter((verb) => verb.hasProgram && verb.sourcePath);
  const stats = createEmptyStats();
  stats.verbCount = verbs.length;
  stats.verbCodeFileCount = programmed.length;

  if (options.overwrite) await rm(options.outputDir, { recursive: true, force: true });
  await mkdir(join(options.outputDir, "code_facts"), { recursive: true });
  const writers = createWriters(options.outputDir, options.pretty ?? false, Boolean(resolveVerb));

  try {
    const parser = new MooParser();
    for (let index = 0; index < programmed.length; index += 1) {
      const verb = programmed[index]!;
      options.onProgress?.({ phase: "parse_code", message: verb.sourcePath, current: index + 1, total: programmed.length });
      const sourcePath = verb.sourcePath!;
      const meta = { sourceVerbId: verb.id, sourceObject: verb.object, sourcePath };
      let facts: ExtractedFacts;
      try {
        const parsed = await parseVerbCode(join(options.extractDir, sourcePath), parser);
        stats.parsedFileCount += 1;
        facts = extractFactsFromTree(parsed.tree, parsed.source, meta, resolveVerb ? stats : undefined);
      } catch (cause) {
        const fact: ParseErrorFact = {
          kind: "parse_error",
          ...meta,
          line: 0,
          column: 0,
          message: cause instanceof Error ? cause.message : String(cause),
          errorText: "",
          sourceLine: ""
        };
        stats.parseErrorCount += 1;
        await writers.parseErrors.write(fact);
        continue;
      }
      addFactsToStats(stats, facts);
      await writeFacts(writers, facts);
      if (resolveVerb) await resolveVerb(facts);
    }

    options.onProgress?.({ phase: "emit_facts", message: "Writing stats" });
    await writeFile(join(options.outputDir, "code_facts", "stats.json"), `${JSON.stringify(stats, null, 2)}\n`, "utf8");
    options.onProgress?.({ phase: "write_manifest", message: "Writing manifest" });
    await writeManifest({
      outputDir: options.outputDir,
      sourceExtractDir: options.extractDir,
      sourceManifest: manifest,
      startedAt,
      completedAt: new Date().toISOString(),
      pretty: options.pretty
    });
  } finally {
    await closeWriters(writers);
  }

  options.onProgress?.({ phase: "done", message: "Index complete" });
  return { extractDir: options.extractDir, outputDir: options.outputDir, stats };
}

function createWriters(outputDir: string, pretty: boolean, sqlite: boolean) {
  const factsDir = join(outputDir, "code_facts");
  return {
    callsites: new JsonlWriter(join(factsDir, "callsites.jsonl"), pretty),
    functionCalls: new JsonlWriter(join(factsDir, "function_calls.jsonl"), pretty),
    objectRefs: new JsonlWriter(join(factsDir, "object_refs.jsonl"), pretty),
    systemObjectRefs: new JsonlWriter(join(factsDir, "system_object_refs.jsonl"), pretty),
    propertyAccesses: new JsonlWriter(join(factsDir, "property_accesses.jsonl"), pretty),
    assignments: sqlite ? undefined : new JsonlWriter(join(factsDir, "assignments.jsonl"), pretty),
    localBindings: sqlite ? undefined : new JsonlWriter(join(factsDir, "local_bindings.jsonl"), pretty),
    destructuringBindings: sqlite ? undefined : new JsonlWriter(join(factsDir, "destructuring_bindings.jsonl"), pretty),
    loopBindings: sqlite ? undefined : new JsonlWriter(join(factsDir, "loop_bindings.jsonl"), pretty),
    branchGuards: sqlite ? undefined : new JsonlWriter(join(factsDir, "branch_guards.jsonl"), pretty),
    verbMetrics: sqlite ? undefined : new JsonlWriter(join(factsDir, "verb_metrics.jsonl"), pretty),
    identifierRefs: sqlite ? undefined : new JsonlWriter(join(factsDir, "identifier_refs.jsonl"), pretty),
    stringLiterals: sqlite ? undefined : new JsonlWriter(join(factsDir, "string_literals.jsonl"), pretty),
    comments: sqlite ? undefined : new JsonlWriter(join(factsDir, "comments.jsonl"), pretty),
    parseErrors: new JsonlWriter(join(factsDir, "parse_errors.jsonl"), pretty)
  };
}

async function writeFacts(writers: ReturnType<typeof createWriters>, facts: ExtractedFacts): Promise<void> {
  for (const [key, writer] of Object.entries(writers)) {
    if (!writer) continue;
    for (const fact of facts[key as keyof ExtractedFacts]) await writer.write(fact);
  }
}

async function closeWriters(writers: ReturnType<typeof createWriters>): Promise<void> {
  await Promise.all(Object.values(writers).map((writer) => writer?.close()));
}

function isSourceFileReadError(extractDir: string, path: string | undefined): boolean {
  return path !== undefined && path.startsWith(join(extractDir, "verb_code"));
}
