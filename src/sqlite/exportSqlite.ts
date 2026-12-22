import { createHash } from "node:crypto";
import { createReadStream, readFileSync } from "node:fs";
import { link, lstat, mkdir, mkdtemp, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { DatabaseSync } from "node:sqlite";
import type {
  CoreCandidateRecord, ExtractedObjectRecord, ExtractedPropertyDefinitionRecord, ExtractedVerbRecord, ExtractStats
} from "@sindomecorp/toaststunt-db-extractor";
import type { IndexStats } from "../index.js";
import type { LocatedFact, ParseErrorFact } from "../facts/types.js";
import { loadExtractManifest } from "../load/loadExtractManifest.js";
import type {
  CallsiteInput, FunctionCallInput, LiteralObjectEdge, ObjectRefInput, PropertyAccessInput,
  PropertyCandidateEdge, ResolveStats, RootPropertyEdge, RootVerbCallEdge, SystemObjectEdge,
  SystemObjectRefInput, VerbCallCandidateEdge
} from "../resolve/types.js";
import { APPLICATION_ID, indexes, schema, SQLITE_SCHEMA_VERSION } from "./schema.js";

export interface ExportSqliteOptions {
  resolvedDir: string;
  outputPath: string;
  graphDir?: string;
  extractDir?: string;
  overwrite?: boolean;
  onParseError?: (error: ParseErrorFact) => void;
}

export interface ExportSqliteResult {
  outputPath: string;
  schemaVersion: number;
  snapshotId: string;
  checkpointMtime?: string;
  parseErrorCount: number;
  counts: Record<string, number>;
}

async function json<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, "utf8"));
}

async function inputs(options: ExportSqliteOptions) {
  const resolved = options.resolvedDir;
  const resolution = await json<Record<string, string>>(join(resolved, "manifest.json"));
  const graph = options.graphDir ?? resolution.sourceGraphDir;
  const extract = options.extractDir ?? resolution.sourceExtractDir;
  const facts = join(graph, "code_facts");
  const edges = join(resolved, "edges");
  const index = await json<Record<string, string>>(join(graph, "manifest.json"));
  const checkpoint = await loadExtractManifest(extract);
  if (resolution.resolutionSchemaVersion !== "resolved-reference-edges/v5" ||
      index.factSchemaVersion !== "raw-code-facts/v7" || resolution.sourceFactSchemaVersion !== index.factSchemaVersion) {
    throw new Error("Unsupported or mismatched graph and resolution schemas. Regenerate the graph and resolution.");
  }
  if (!checkpoint.snapshotId || index.sourceSnapshotId !== checkpoint.snapshotId ||
      resolution.sourceSnapshotId !== checkpoint.snapshotId ||
      resolve(index.sourceExtractDir) !== resolve(resolution.sourceExtractDir)) {
    throw new Error("The extract, graph and resolution must refer to the same snapshot.");
  }
  const metadata = await json<ExtractStats>(join(extract, "stats.json")).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  const raw = await json<IndexStats>(join(facts, "stats.json"));
  const stats = await json<ResolveStats>(join(edges, "stats.json"));
  if (raw.objectRefCount !== stats.literalObjectRefCount || raw.systemObjectRefCount !== stats.systemObjectRefCount ||
      (metadata && (metadata.fatalErrorCount || metadata.verbMetadataCount !== raw.verbCount ||
        metadata.programmedVerbCount !== raw.verbCodeFileCount))) {
    throw new Error("Input statistics disagree. Use an extract, graph and resolution from the same run.");
  }
  return { resolved, extract, facts, edges, resolution, index, checkpoint, metadata, raw, stats };
}

type Inputs = Awaited<ReturnType<typeof inputs>>;

// Use a private, same-filesystem staging directory so the destination never exposes a partial database.
export async function exportSqlite(options: ExportSqliteOptions): Promise<ExportSqliteResult> {
  const input = await inputs(options);
  const output = resolve(options.outputPath);
  const existing = await lstat(output).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (existing) {
    if (!options.overwrite) throw new Error(`Output already exists: ${output}. Use --overwrite to replace it.`);
    if (!existing.isFile()) throw new Error(`Expected a regular SQLite file: ${output}`);
    const file = await open(output, "r");
    try {
      const header = Buffer.alloc(72);
      await file.read(header, 0, header.length, 0);
      if (header.toString("ascii", 0, 16) !== "SQLite format 3\0" || header.readUInt32BE(68) !== APPLICATION_ID) {
        throw new Error(`Refusing to overwrite a file that is not a moo-code-graph SQLite export: ${output}`);
      }
    } finally {
      await file.close();
    }
  }

  // Load only for this command, so other graph operations don't depend on node:sqlite.
  const { DatabaseSync } = await import("node:sqlite").catch((cause) => {
    throw new Error("SQLite export requires Node.js 22.13+ with node:sqlite enabled.", { cause });
  });
  await mkdir(dirname(output), { recursive: true });
  const staging = await mkdtemp(join(dirname(output), ".moo-graph-"));
  const temp = join(staging, "graph.sqlite");
  try {
    await writeFile(temp, "", { mode: 0o600 });
    const db = new DatabaseSync(temp);
    let counts: Record<string, number>;
    try {
      db.exec("PRAGMA foreign_keys = ON; BEGIN;");
      db.exec(schema);
      counts = await populate(db, input, options.onParseError);
      db.exec(indexes);
      db.exec("COMMIT;");
      if (db.prepare("PRAGMA quick_check").get()?.quick_check !== "ok") throw new Error("SQLite integrity check failed");
    } finally {
      db.close();
    }
    if (existing) await rename(temp, output);
    else await link(temp, output); // Exclusive publication even if another writer finished first.
    return {
      outputPath: output, schemaVersion: SQLITE_SCHEMA_VERSION, snapshotId: input.checkpoint.snapshotId,
      checkpointMtime: input.checkpoint.sourceMtime, parseErrorCount: input.raw.parseErrorCount, counts
    };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

async function populate(db: DatabaseSync, input: Inputs, onParseError?: (error: ParseErrorFact) => void) {
  const { resolved, extract, facts, edges, resolution, index, checkpoint, metadata, raw, stats } = input;
  const counts: Record<string, number> = {};
  const sourcePaths = new Map<string, string>();
  // Stream even the largest candidate sets. A valid JSONL prefix can still be a truncated file.
  async function load<T>(dir: string, name: string, expected: number | undefined, insert: (row: T) => void) {
    const path = join(dir, name + ".jsonl");
    if (dir !== extract && !Number.isSafeInteger(expected)) throw new Error(`Invalid expected count for ${path}`);
    const stream = createReadStream(path, "utf8");
    let line = 0;
    let count = 0;
    try {
      for await (const text of createInterface({ input: stream, crlfDelay: Infinity })) {
        line++;
        if (!text.trim()) continue;
        const row = JSON.parse(text);
        if (dir !== extract && (!sourcePaths.has(row.sourceVerbId) || sourcePaths.get(row.sourceVerbId) !== row.sourcePath)) {
          throw new Error(`Unknown or mismatched source for ${row.sourceVerbId}`);
        }
        insert(row);
        count++;
      }
    } catch (cause) {
      throw new Error(`${path}:${line}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    } finally {
      stream.destroy();
    }
    if (expected !== undefined && count !== expected) throw new Error(`${path}: expected ${expected} rows, found ${count}`);
    counts[name] = count;
  }

  const object = db.prepare("INSERT INTO objects VALUES (?,?,?)");
  const parent = db.prepare("INSERT INTO parents VALUES (?,?,?)");
  await load<ExtractedObjectRecord>(extract, "objects", metadata?.objectCount, row => {
    object.run(row.id, row.name ?? null, Number(row.recycled));
    row.parents.forEach((id, i) => parent.run(row.id, i, id));
  });
  const core = db.prepare("INSERT INTO core_candidates VALUES (?,?,?,?)");
  await load<CoreCandidateRecord>(extract, "core_candidates", metadata?.coreCandidateCount, row => {
    core.run(row.symbol, row.kind === "core_candidate" ? row.target : null, row.kind, row.confidence);
  });
  const property = db.prepare("INSERT INTO properties VALUES (?,?,?,?)");
  await load<ExtractedPropertyDefinitionRecord>(extract, "properties", metadata?.propertyDefinitionCount, row => {
    property.run(row.id, row.object, row.name, row.definitionIndex);
  });

  const verb = db.prepare("INSERT INTO verbs VALUES (?,?,?,?,?,?,?,?,?,?,?,?)");
  const source = db.prepare("INSERT INTO verb_sources VALUES (?,?)");
  const alias = db.prepare("INSERT INTO verb_aliases VALUES (?,?)");
  await load<ExtractedVerbRecord>(extract, "verbs", raw.verbCount, row => {
    let code: string | undefined;
    let hash: string | undefined;
    if (row.hasProgram && !row.sourcePath) throw new Error(`Missing source path for ${row.id}`);
    if (row.hasProgram && row.sourcePath) {
      const filename = basename(row.sourcePath);
      if (row.sourcePath !== "verb_code/" + filename || !filename.endsWith(".moo")) {
        throw new Error(`Unexpected verb source path: ${row.sourcePath}`);
      }
      code = readFileSync(join(extract, row.sourcePath), "utf8");
      hash = "sha256:" + createHash("sha256").update(code).digest("hex");
      if (row.codeHash && hash !== row.codeHash) throw new Error(`Source hash mismatch for ${row.id}`);
      sourcePaths.set(row.id, row.sourcePath);
    }
    verb.run(row.id, row.object, row.verbIndex, row.primaryName ?? null, row.namesRaw ?? row.names.join(" "),
      row.owner ?? null, row.permissionsRaw ?? null, row.prepositionsRaw ?? null, Number(row.hasProgram),
      row.sourcePath ?? null, hash ?? null, row.codeLineCount ?? null);
    for (const name of row.names) alias.run(row.id, name);
    if (code !== undefined) source.run(row.id, code);
  });
  if (sourcePaths.size !== raw.verbCodeFileCount) throw new Error("Programmed source count does not match graph");

  const site = db.prepare("INSERT INTO sites VALUES (NULL,?,?,?,?,?,?,?,?,?,?,?)");
  const at = (row: LocatedFact) => [row.sourceVerbId, row.line, row.column] as const;
  await load<CallsiteInput>(facts, "callsites", raw.callsiteCount, r => {
    const pass = r.selectorKind === "pass";
    site.run(...at(r), pass ? "pass_call" : r.kind, pass ? "pass" : r.selector ?? null, r.selectorExpression ?? null, r.receiverKind, r.receiverRaw,
      null, r.argumentsText, r.selectorKind);
  });
  await load<FunctionCallInput>(facts, "function_calls", raw.functionCallCount, r => {
    site.run(...at(r), r.kind, r.function, null, null, null, null, r.argumentsText, null);
  });
  await load<PropertyAccessInput>(facts, "property_accesses", raw.propertyAccessCount, r => {
    site.run(...at(r), r.kind, r.property ?? null, r.propertyExpression ?? null, r.receiverKind, r.receiverRaw,
      r.accessKind, null, r.propertyKind);
  });
  await load<ObjectRefInput>(facts, "object_refs", raw.objectRefCount, r => {
    site.run(...at(r), r.kind, r.object, null, null, null, null, null, r.context);
  });
  await load<SystemObjectRefInput>(facts, "system_object_refs", raw.systemObjectRefCount, r => {
    site.run(...at(r), r.kind, r.symbol, null, null, null, null, null, r.context);
  });

  const call = db.prepare("INSERT INTO call_edges VALUES (?,?,?,?,?,?,?,?,?,?,?,?)");
  function insertCall(r: VerbCallCandidateEdge | RootVerbCallEdge) {
    const root = r.kind === "root_verb_call_edge";
    call.run(...at(r), r.selector, root ? null : r.receiverRaw, root ? r.targetObject : r.receiverObject,
      r.targetVerbId, r.definedOn, r.inheritanceDepth, JSON.stringify(r.inheritancePath), r.resolutionKind, r.confidence);
  }
  await load(edges, "verb_call_candidate_edges", stats.resolvedVerbCallCandidateCount, insertCall);
  await load(edges, "root_verb_call_edges", stats.resolvedRootVerbFunctionCallCount, insertCall);

  const access = db.prepare("INSERT INTO property_edges VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
  function insertAccess(r: PropertyCandidateEdge | RootPropertyEdge) {
    const root = r.kind === "root_property_edge";
    access.run(...at(r), r.property, r.accessKind, root ? null : r.receiverRaw, root ? r.targetObject : r.receiverObject,
      r.propertyId, r.definedOn, r.definitionIndex ?? null, root ? null : r.inheritanceDepth, root ? null : JSON.stringify(r.inheritancePath),
      r.resolutionKind, r.confidence);
  }
  await load(edges, "property_candidate_edges", stats.resolvedPropertyCandidateCount, insertAccess);
  await load(edges, "root_property_edges", stats.resolvedRootPropertyRefCount, insertAccess);

  const reference = db.prepare("INSERT INTO object_edges VALUES (?,?,?,?,?,?,?,?)");
  await load<SystemObjectEdge>(edges, "system_object_edges", stats.resolvedSystemObjectRefCount, r => {
    reference.run(...at(r), r.symbol, r.targetObject, r.context, r.resolutionKind, r.confidence);
  });
  await load<LiteralObjectEdge>(edges, "literal_object_edges", stats.resolvedLiteralObjectRefCount, r => {
    reference.run(...at(r), r.object, r.targetObject, r.context, r.resolutionKind, null);
  });

  // Keep the full explanation for less common evidence, including guards and flow provenance.
  const evidence = db.prepare("INSERT INTO evidence VALUES (?,?,?,?,?,?,?)");
  function explain(r: LocatedFact & {
    kind: string; selector?: string; property?: string; variable?: string; ref?: string; reason?: string;
  }) {
    evidence.run(...at(r), r.kind, r.selector ?? r.property ?? r.variable ?? r.ref ?? null,
      r.reason ?? null, JSON.stringify(r));
  }
  await load<ParseErrorFact>(facts, "parse_errors", raw.parseErrorCount, r => {
    explain(r);
    onParseError?.(r);
  });
  await load(edges, "guarded_verb_call_edges", stats.guardedVerbCallCount, explain);
  await load(edges, "guarded_property_access_edges", stats.guardedPropertyAccessCount, explain);
  const unresolvedCalls = stats.unresolvedVerbCallCandidateCount + stats.unresolvedRootVerbFunctionCallCount;
  await load(edges, "unresolved_refs", unresolvedCalls + stats.unresolvedLiteralObjectRefCount +
    stats.unresolvedSystemObjectRefCount, explain);
  await load(join(resolved, "findings"), "unresolved_verb_calls", unresolvedCalls, explain);
  await load(join(resolved, "findings"), "unresolved_property_accesses", stats.unresolvedPropertyAccessCount, explain);
  await load(join(resolved, "flow"), "inferred_receiver_candidates", stats.inferredReceiverCandidateCount, explain);
  await load(join(resolved, "flow"), "local_variable_states", stats.localVariableStateCount, explain);

  db.prepare("INSERT INTO snapshot VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)").run(
    checkpoint.snapshotId, checkpoint.sourceMtime ?? null, checkpoint.completedAt ?? null,
    index.completedAt, resolution.completedAt, new Date().toISOString(), checkpoint.extractorVersion ?? null,
    index.indexerVersion, index.factSchemaVersion, resolution.resolutionSchemaVersion,
    JSON.stringify(raw), JSON.stringify(stats), JSON.stringify(counts)
  );
  return counts;
}
