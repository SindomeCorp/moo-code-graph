import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import type { IndexStats, ResolveStats } from "../index.js";
import { matchesVerbName } from "../resolve/matchVerbName.js";
import { APPLICATION_ID, SQLITE_SCHEMA_VERSION } from "./schema.js";

export const operations = ["status", "callers", "dependencies", "refs"] as const;
export type GraphOperation = typeof operations[number];
export interface GraphQuery {
  target?: string;
  limit?: number;
  offset?: number;
  include_source?: boolean;
  include_unresolved?: boolean;
  exported_at?: string;
}

export class GraphQueryError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

function validate(operation: GraphOperation, args: GraphQuery) {
  if (!operations.includes(operation) || !args || typeof args !== "object" || Array.isArray(args)) {
    throw new GraphQueryError("Expected a supported operation and JSON object.");
  }
  const allowed = operation === "status" ? [] : ["target", "limit", "offset", "include_source", "exported_at"];
  if (operation === "callers") allowed.push("include_unresolved");
  if (Object.keys(args).some(k => !allowed.includes(k))) throw new GraphQueryError("Unexpected query option.");
  if (operation === "status") return;
  if (typeof args.target !== "string" || !args.target.length || args.target.length > 256 || /[\s\x00-\x1f]/.test(args.target)) {
    throw new GraphQueryError("Expected a single target of at most 256 characters.");
  }
  for (const [key, max, min] of [["limit", 100, 1], ["offset", 10000000, 0]] as const) {
    const n = args[key];
    if (n !== undefined && (!Number.isSafeInteger(n) || n < min || n > max)) {
      throw new GraphQueryError(`${key} must be an integer from ${min} to ${max}.`);
    }
  }
  for (const flag of [args.include_source, args.include_unresolved]) {
    if (flag !== undefined && typeof flag !== "boolean") throw new GraphQueryError("Expected a boolean flag.");
  }
  if (args.exported_at !== undefined && (typeof args.exported_at !== "string" || args.exported_at.length > 64)) {
    throw new GraphQueryError("Invalid exported_at.");
  }
}

function objectId(db: DatabaseSync, ref: string): string {
  if (/^#-?\d+$/.test(ref)) return ref;
  if (!/^\$[^:]+$/.test(ref)) throw new GraphQueryError("Expected #object or $symbol.");
  const rows = db.prepare("SELECT DISTINCT target_object FROM core_candidates WHERE symbol=?").all(ref);
  if (rows.length !== 1 || !rows[0].target_object) throw new GraphQueryError("No unique object for this symbol.", 404);
  return String(rows[0].target_object);
}

function definition(db: DatabaseSync, ref: string) {
  const pos = ref.indexOf(":");
  if (pos < 1 || pos === ref.length - 1) throw new GraphQueryError("Expected object:verb or a zero-based graph ID.");
  const object = objectId(db, ref.slice(0, pos));
  const name = ref.slice(pos + 1);
  const fields = "id, object_id, verb_index, primary_name, names_raw, has_program, code_hash";
  const byIndex = /^\d+$/.test(name);
  const lookup = db.prepare(`SELECT ${fields} FROM verbs WHERE object_id=? ORDER BY verb_index`);
  const matches = (id: string) => lookup.all(id).filter(row =>
    byIndex ? String(row.verb_index) === name : matchesVerbName(String(row.names_raw), name));
  const found = matches(object);
  if (!found.length && !byIndex) {
    // UNION terminates even for cyclic parent relationships. Preserve all inherited possibilities.
    const parents = db.prepare(`WITH RECURSIVE ancestors(id) AS (
      SELECT parent_id FROM parents WHERE object_id=?
      UNION SELECT p.parent_id FROM parents p JOIN ancestors a ON p.object_id=a.id
    ) SELECT id FROM ancestors ORDER BY id`).all(object);
    for (const parent of parents) found.push(...matches(String(parent.id)));
  }
  if (!found.length) throw new GraphQueryError("Verb not found in this snapshot.", 404);
  if (found.length > 1) {
    throw new GraphQueryError(`Ambiguous verb. Use a zero-based graph ID from ${found.slice(0, 12).map(v => v.id).join(", ")}.`, 409);
  }
  return found[0];
}

type Row = Record<string, SQLOutputValue>;
type Site = Record<string, SQLOutputValue | Row[] | boolean>;

// Collapse receiver fan-out before limiting results. Keep distinct call expressions at the same position.
const calls = `SELECT source_verb_id, line, col, 'verb_call' kind, receiver_raw, selector name,
    target_verb_id target, confidence, count(*) candidates, min(inheritance_depth) min_depth,
    max(inheritance_depth) max_depth
  FROM call_edges WHERE target_verb_id=?
  GROUP BY source_verb_id,line,col,selector,receiver_raw,target_verb_id,confidence`;

function callerRows(db: DatabaseSync, verb: Row, unresolved: boolean, size: number, offset: number) {
  const params = [String(verb.id)];
  let sql = calls;
  if (unresolved) {
    // Look up exact, abbreviated and trailing-star aliases in the raw selector index.
    const aliases = db.prepare("SELECT alias FROM verb_aliases WHERE verb_id=?").all(verb.id).map(r => String(r.alias));
    const selectors = new Set<string>();
    const patterns = aliases.filter(name => name.includes("*"));
    for (const alias of aliases) if (!alias.includes("*")) selectors.add(alias);
    if (patterns.length) {
      for (const { name } of db.prepare("SELECT DISTINCT name FROM sites WHERE kind='verb_call' AND name IS NOT NULL").all()) {
        if (patterns.some(alias => matchesVerbName(alias, String(name)))) selectors.add(String(name));
      }
    }
    if (selectors.size) {
      sql += ` UNION ALL
        SELECT s.source_verb_id,s.line,s.col,s.kind,s.receiver_raw,s.name,NULL,'unresolved',0,NULL,NULL
        FROM sites s WHERE s.kind='verb_call' AND s.name IN (SELECT value FROM json_each(?))
        AND NOT EXISTS (SELECT 1 FROM call_edges c WHERE c.source_verb_id=s.source_verb_id AND c.line=s.line
          AND c.col=s.col AND c.selector=s.name AND c.receiver_raw=s.receiver_raw)`;
      params.push(JSON.stringify([...selectors]));
    }
  }
  return db.prepare(`SELECT * FROM (${sql}) ORDER BY source_verb_id,line,col,name,receiver_raw,target LIMIT ? OFFSET ?`)
    .all(...params, size, offset);
}

// Page over syntax sites, not the potentially hundreds of thousands of receiver candidates.
function dependencies(db: DatabaseSync, id: string, size: number, offset: number) {
  const sites = db.prepare(`SELECT source_verb_id,line,col,kind,receiver_raw,name,expression,access_kind,context
    FROM sites WHERE source_verb_id=? ORDER BY line,col,id LIMIT ? OFFSET ?`).all(id, size, offset);
  const verbs = db.prepare(`SELECT target_verb_id target, count(*) candidates, min(inheritance_depth) min_depth,
      max(inheritance_depth) max_depth FROM call_edges
    WHERE source_verb_id=? AND line=? AND col=? AND selector=? AND receiver_raw IS ?
    GROUP BY target_verb_id ORDER BY target LIMIT 21`);
  const properties = db.prepare(`SELECT property_id target,definition_index,count(*) candidates FROM property_edges
    WHERE source_verb_id=? AND line=? AND col=? AND receiver_raw IS ? AND (property=? OR ? IS NULL)
    GROUP BY property_id,definition_index ORDER BY target,definition_index LIMIT 21`);
  const objects = db.prepare(`SELECT DISTINCT target_object target FROM object_edges
    WHERE source_verb_id=? AND line=? AND col=? AND reference=? ORDER BY target LIMIT 21`);
  return sites.map(s => {
    const at = [id, s.line, s.col] as const;
    const root = String(s.name).startsWith("$");
    let targets: Row[] = [];
    if (s.kind === "verb_call" || (root && s.kind === "function_call")) {
      targets = verbs.all(...at, root && s.kind === "function_call" ? String(s.name).slice(1) : s.name, s.receiver_raw);
    } else if (s.kind === "property_access" || s.kind === "computed_property_access") {
      targets = properties.all(...at, s.receiver_raw, s.name, s.name);
    } else if (s.kind === "system_object_ref" || s.kind === "object_reference") {
      targets = objects.all(...at, s.name);
      if (!targets.length && root) targets = properties.all(...at, null, String(s.name).slice(1), s.name);
    }
    return { ...s, targets: targets.slice(0, 20), more_targets: targets.length > 20 };
  });
}

function references(db: DatabaseSync, target: string, size: number, offset: number) {
  // A symbol query finds that spelling, including unresolved uses. An object query includes aliases.
  if (/^\$[^:]+$/.test(target)) {
    return db.prepare(`SELECT source_verb_id,line,col,kind,name,context FROM sites
      WHERE name=? AND kind='system_object_ref' ORDER BY source_verb_id,line,col,id LIMIT ? OFFSET ?`)
      .all(target, size, offset);
  }
  return db.prepare(`SELECT source_verb_id,line,col,resolution_kind kind,reference name,context,target_object target
    FROM object_edges WHERE target_object=? ORDER BY source_verb_id,line,col,rowid LIMIT ? OFFSET ?`)
    .all(objectId(db, target), size, offset);
}

function describe(db: DatabaseSync, rows: Site[], includeSource: boolean) {
  const info = db.prepare("SELECT object_id || ':' || primary_name AS verb, verb_index + 1 AS slot FROM verbs WHERE id=?");
  const source = db.prepare("SELECT source FROM verb_sources WHERE verb_id=?");
  let previous: string | undefined;
  let meta: Row | undefined;
  let lines: string[] = [];
  return rows.map((row): Record<string, unknown> => {
    const id = String(row.source_verb_id);
    if (previous !== id) {
      previous = id;
      meta = info.get(previous);
      if (includeSource) lines = String(source.get(previous)?.source ?? "").split(/\r?\n/);
    }
    const { line, col, ...rest } = row;
    return {
      ...rest, ...meta, line: Number(line) + 1, column: Number(col) + 1,
      ...(includeSource ? { source_line: lines[Number(line)]?.slice(0, 500) } : {})
    };
  });
}

export async function querySqlite(path: string, operation: GraphOperation, args: GraphQuery = {}) {
  validate(operation, args);
  const { DatabaseSync } = await import("node:sqlite");
  // A fresh read-only handle follows atomic replacements and pins one file per request.
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    if (db.prepare("PRAGMA application_id").get()?.application_id !== APPLICATION_ID ||
        db.prepare("PRAGMA user_version").get()?.user_version !== SQLITE_SCHEMA_VERSION) {
      throw new Error("Expected a supported moo-code-graph export.");
    }
    const row = db.prepare("SELECT * FROM snapshot").get();
    if (!row) throw new Error("Missing graph snapshot.");
    const facts: IndexStats = JSON.parse(String(row.fact_stats));
    const snapshot = {
      id: String(row.snapshot_id), checkpoint_mtime: row.checkpoint_mtime as string | null, exported_at: String(row.exported_at),
      schema_version: SQLITE_SCHEMA_VERSION, parse_errors: facts.parseErrorCount
    };
    if (args.exported_at !== undefined && args.exported_at !== snapshot.exported_at) {
      throw new GraphQueryError("Snapshot changed. Restart pagination at offset 0.", 409);
    }
    if (operation === "status") {
      return { snapshot, counts: JSON.parse(String(row.row_counts)) as Record<string, number>, facts,
        resolution: JSON.parse(String(row.resolution_stats)) as ResolveStats, resolved_at: String(row.resolved_at) };
    }
    const { target = "", offset = 0, limit = 25 } = args;
    const verb = operation === "refs" ? undefined : definition(db, target);
    const rows = operation === "refs" ? references(db, target, limit + 1, offset)
      : operation === "callers" ? callerRows(db, verb!, !!args.include_unresolved, limit + 1, offset)
      : dependencies(db, String(verb!.id), limit + 1, offset);
    const result = describe(db, rows.slice(0, limit), !!args.include_source);
    return { snapshot, target, definition: verb, offset, next_offset: rows.length > limit ? offset + limit : null,
      results: result, coverage: "Static snapshot. Runtime targets and dynamic calls may be missing." };
  } finally {
    db.close();
  }
}
