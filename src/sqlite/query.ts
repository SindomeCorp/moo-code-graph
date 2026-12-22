import { BUILT_IN_PROPERTIES } from "../resolve/builtInProperties.js";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import type { IndexStats, ResolveStats } from "../index.js";
import { VERSION } from "../version.js";
import { callable, dispatch } from "../resolve/dispatch.js";
import { traverse } from "./traversal.js";
import { matchesVerbName, overlappingSelector } from "../resolve/matchVerbName.js";
import { APPLICATION_ID, SQLITE_SCHEMA_VERSION } from "./schema.js";

export const operations = ["status", "callers", "dependencies", "refs", "property-usage", "overrides", "impact", "path"] as const;
export type GraphOperation = typeof operations[number];
export interface GraphQuery {
  target?: string;
  from?: string;
  to?: string;
  depth?: number;
  max_verbs?: number;
  include_overrides?: boolean;
  context_lines?: number;
  limit?: number;
  offset?: number;
  include_source?: boolean;
  include_unresolved?: boolean;
  access?: "read" | "write" | "clear";
  exported_at?: string;
}

export class GraphQueryError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

function validate(operation: GraphOperation, args: GraphQuery) {
  if (!operations.includes(operation) || !args || typeof args !== "object" || Array.isArray(args)) {
    throw new GraphQueryError("Expected a supported operation and JSON object.");
  }
  const allowed = operation === "status" ? [] : ["context_lines", "limit", "offset", "include_source", "exported_at"];
  if (operation !== "status") allowed.push(...(operation === "path" ? ["from", "to"] : ["target"]));
  if (operation === "path" || operation === "impact") allowed.push("depth", "max_verbs");
  if (operation === "impact") allowed.push("include_overrides", "access");
  if (operation === "impact" || operation === "callers" || operation === "property-usage") allowed.push("include_unresolved");
  if (operation === "property-usage") allowed.push("access");
  if (args.access !== undefined && !["read", "write", "clear"].includes(args.access)) {
    throw new GraphQueryError("Expected access to be read, write or clear.");
  }
  if (Object.keys(args).some(k => !allowed.includes(k))) throw new GraphQueryError("Unexpected query option.");
  if (operation === "status") return;
  for (const ref of operation === "path" ? [args.from, args.to] : [args.target]) {
    if (typeof ref !== "string" || !ref.length || ref.length > 256 || /[\s\x00-\x1f]/.test(ref)) {
      throw new GraphQueryError("Expected a single target of at most 256 characters.");
    }
  }
  for (const [key, max, min] of [["limit", 100, 1], ["offset", 10000000, 0], ["context_lines", 5, 0],
    ["depth", 8, 1], ["max_verbs", 500, 1]] as const) {
    const n = args[key];
    if (n !== undefined && (!Number.isSafeInteger(n) || n < min || n > max)) {
      throw new GraphQueryError(`${key} must be an integer from ${min} to ${max}.`);
    }
  }
  for (const flag of [args.include_source, args.include_unresolved, args.include_overrides]) {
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

function ancestors(db: DatabaseSync, object: string) {
  return db.prepare(`WITH RECURSIVE ancestors(id) AS (
      SELECT parent_id FROM parents WHERE object_id=?
      UNION SELECT p.parent_id FROM parents p JOIN ancestors a ON p.object_id=a.id
    ) SELECT id FROM ancestors ORDER BY id`).all(object);
}

function splitVerb(db: DatabaseSync, ref: string) {
  const pos = ref.indexOf(":");
  if (pos < 1 || pos === ref.length - 1) throw new GraphQueryError("Expected object:verb or a zero-based graph ID.");
  const object = objectId(db, ref.slice(0, pos));
  const name = ref.slice(pos + 1);
  return [object, name] as const;
}

function definition(db: DatabaseSync, object: string, name: string) {
  const fields = "id, object_id, verb_index, primary_name, names_raw, permissions_raw, has_program, code_hash";
  const byIndex = /^\d+$/.test(name);
  const lookup = db.prepare(`SELECT ${fields} FROM verbs WHERE object_id=? ORDER BY verb_index`);
  const matches = (id: string) => lookup.all(id).filter(row =>
    byIndex ? String(row.verb_index) === name : matchesVerbName(String(row.names_raw), name));
  const direct = matches(object);
  if (byIndex) {
    if (!direct.length) throw new GraphQueryError("Verb not found in this snapshot.", 404);
    return direct[0];
  }
  const parents = db.prepare("SELECT parent_id FROM parents WHERE object_id=? ORDER BY position");
  // Prefer callable dispatch. Still allow inspecting command-only verbs by name.
  const lookupTree = (executable: boolean) => dispatch(object,
    id => parents.all(id).map(row => String(row.parent_id)), id => {
      const rows = id === object ? direct : matches(id);
      if (executable) {
        const first = rows.find(row => callable(row.permissions_raw));
        return first && [first];
      }
      return rows.length ? rows : undefined;
    }).value;
  const found = lookupTree(true) ?? lookupTree(false) ?? [];
  if (!found.length) throw new GraphQueryError("Verb not found in this snapshot.", 404);
  if (found.length > 1) {
    throw new GraphQueryError(`Ambiguous verb. Use a zero-based graph ID from ${found.slice(0, 12).map(v => v.id).join(", ")}.`, 409);
  }
  return found[0];
}

type Row = Record<string, SQLOutputValue>;
type Site = Record<string, SQLOutputValue | Row[] | boolean>;

// Collapse receiver fan-out before limiting results. Keep distinct call expressions at the same position.
const calls = `SELECT source_verb_id, line, col, CASE WHEN resolution_kind='pass' THEN 'pass_call' ELSE 'verb_call' END kind, receiver_raw, selector name,
    target_verb_id target, confidence, count(*) candidates, min(inheritance_depth) min_depth,
    max(inheritance_depth) max_depth,
    EXISTS (SELECT 1 FROM call_edges other WHERE other.source_verb_id=c.source_verb_id
      AND other.line=c.line AND other.col=c.col AND other.receiver_raw IS c.receiver_raw
      AND (other.selector=c.selector OR (other.resolution_kind='pass' AND c.resolution_kind='pass'))
      AND other.target_verb_id<>c.target_verb_id) ambiguous
  FROM call_edges c WHERE target_verb_id=?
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
        SELECT s.source_verb_id,s.line,s.col,s.kind,s.receiver_raw,s.name,NULL,'unresolved',0,NULL,NULL,0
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
  const passes = db.prepare(`SELECT target_verb_id target, selector, inheritance_depth FROM call_edges
    WHERE source_verb_id=? AND line=? AND col=? AND resolution_kind='pass' ORDER BY target LIMIT 21`);
  const properties = db.prepare(`SELECT property_id target,definition_index,count(*) candidates FROM property_edges
    WHERE source_verb_id=? AND line=? AND col=? AND receiver_raw IS ? AND (property=? OR ? IS NULL)
    GROUP BY property_id,definition_index ORDER BY target,definition_index LIMIT 21`);
  const objects = db.prepare(`SELECT DISTINCT target_object target FROM object_edges
    WHERE source_verb_id=? AND line=? AND col=? AND reference=? ORDER BY target LIMIT 21`);
  return sites.map(s => {
    const at = [id, s.line, s.col] as const;
    const root = String(s.name).startsWith("$");
    let targets: Row[] = [];
    if (s.kind === "pass_call") {
      targets = passes.all(...at);
    } else if (s.kind === "verb_call" || (root && s.kind === "function_call")) {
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

// A named search uses the selector the caller supplied. A graph ID denotes the whole
// slot, so look for an overlap between any base and descendant alias (including *).
function overrides(db: DatabaseSync, object: string, selector: string, verb: Row, size: number, offset: number) {
  const byIndex = /^\d+$/.test(selector);
  const result: Row[] = [];
  const passes = db.prepare("SELECT count(*) n FROM sites WHERE source_verb_id=? AND kind='pass_call'");
  // UNION visits each descendant once, even with several paths or cycles.
  const rows = db.prepare(`WITH RECURSIVE tree(id) AS (
    SELECT ? UNION SELECT p.object_id FROM parents p JOIN tree t ON p.parent_id=t.id
  ) SELECT v.id source_verb_id, v.object_id, v.names_raw, v.has_program, v.code_hash,
      v.permissions_raw, v.prepositions_raw, 'verb_override' kind, 0 line, 0 col
    FROM tree JOIN verbs v ON v.object_id=tree.id WHERE tree.id<>? AND v.id<>?
    ORDER BY v.object_id, v.verb_index`).iterate(object, object, verb.id);
  for (const row of rows) {
    const names = String(row.names_raw);
    const matched = byIndex ? overlappingSelector(String(verb.names_raw), names)
      : matchesVerbName(names, selector) ? selector : undefined;
    if (!matched) continue;
    if (offset > 0) {
      offset--;
      continue;
    }
    result.push({ ...row, selector: matched, pass_count: passes.get(row.source_verb_id)!.n });
    if (result.length === size) break;
  }
  return result;
}

function propertyDefinition(db: DatabaseSync, target: string): Row {
  const match = /^([#$][^.:]+)\.([^.]+)$/.exec(target);
  if (!match) throw new GraphQueryError("Expected #object.property or $symbol.property.");
  const object = objectId(db, match[1]);
  const name = match[2].toLowerCase();
  if (BUILT_IN_PROPERTIES.has(name)) {
    if (!db.prepare("SELECT 1 FROM objects WHERE id=? AND recycled=0").get(object)) {
      throw new GraphQueryError("Object not found in this snapshot.", 404);
    }
    return { id: "builtin:" + name, object_id: object, name, definition_index: null };
  }
  const local = db.prepare("SELECT * FROM properties WHERE object_id=? AND name=?");
  const found = local.all(object, name);
  if (!found.length) {
    for (const parent of ancestors(db, object)) found.push(...local.all(parent.id, name));
  }
  if (!found.length) throw new GraphQueryError("Property not found in this snapshot.", 404);
  if (found.length > 1) throw new GraphQueryError("Ambiguous property. Check the defining objects and slots.", 409);
  return found[0];
}

// Schema 1 stores clear_property as a function site. Match a literal second argument
// only. Never infer an object from a variable's spelling.
function clearSites(db: DatabaseSync, prop: Row, unresolved: boolean) {
  const results: Row[] = [];
  const calls = db.prepare(`SELECT s.id,s.arguments_text,v.object_id FROM sites s JOIN verbs v ON v.id=s.source_verb_id
    WHERE s.name='clear_property' AND s.kind='function_call'`);
  for (const call of calls.all()) {
    const args = /^\((.+),\s*"([^"\\]*)"\s*\)$/s.exec(String(call.arguments_text));
    if (!args || args[2].toLowerCase() !== String(prop.name).toLowerCase()) continue;
    const receiver = args[1].trim();
    let resolved = false;
    if (/^(this|#-?\d+|\$[\w]+)$/i.test(receiver)) {
      const ref = receiver.toLowerCase() === "this" ? call.object_id : receiver;
      try {
        if (propertyDefinition(db, ref + "." + prop.name).id !== prop.id) continue;
        resolved = true;
      } catch (error) {
        if (!(error instanceof GraphQueryError)) throw error;
      }
    }
    if (resolved || unresolved) results.push({ id: call.id, receiver, resolved: Number(resolved) });
  }
  return results;
}

function propertyUsage(db: DatabaseSync, prop: Row, args: GraphQuery, size: number, offset: number) {
  const builtin = prop.definition_index === null;
  const clears = !builtin && (!args.access || args.access === "clear")
    ? clearSites(db, prop, !!args.include_unresolved) : [];
  // Group receiver fan-out before pagination. Keep unresolved names separate from
  // matches on a different, known definition with the same name.
  return db.prepare(`WITH RECURSIVE tree(id) AS (
      SELECT $object UNION SELECT p.object_id FROM parents p JOIN tree t ON p.parent_id=t.id WHERE $builtin
    ), usage AS (
      SELECT source_verb_id,line,col,receiver_raw,property name,property_id target,
        CASE WHEN access_kind='expression' THEN 'read' ELSE access_kind END access_kind,
        confidence,count(*) candidates,min(inheritance_depth) min_depth,max(inheritance_depth) max_depth,
        EXISTS (SELECT 1 FROM property_edges other WHERE other.source_verb_id=e.source_verb_id
          AND other.line=e.line AND other.col=e.col AND other.receiver_raw IS e.receiver_raw
          AND other.property=e.property AND (other.property_id<>e.property_id OR other.definition_index IS NOT e.definition_index)) ambiguous
      FROM property_edges e WHERE property_id=$property AND definition_index IS $slot
        AND (NOT $builtin OR receiver_object IN tree)
      GROUP BY source_verb_id,line,col,receiver_raw,property,access_kind,confidence
      UNION ALL
      SELECT source_verb_id,line,col,NULL,$name,$property,
        CASE WHEN context='assignment_left' THEN 'write' ELSE 'read' END,'candidate',count(*),0,0,0
      FROM object_edges WHERE $object='#0' AND reference=('$' || $name)
      GROUP BY source_verb_id,line,col,context
      UNION ALL
      SELECT s.source_verb_id,s.line,s.col,s.receiver_raw,s.name,NULL,s.access_kind,'unresolved',0,NULL,NULL,0
      FROM sites s WHERE $unresolved AND s.kind='property_access' AND s.name=$name
        AND NOT EXISTS (SELECT 1 FROM property_edges e WHERE e.source_verb_id=s.source_verb_id
          AND e.line=s.line AND e.col=s.col AND e.receiver_raw IS s.receiver_raw AND e.property=s.name)
      UNION ALL
      SELECT s.source_verb_id,s.line,s.col,json_extract(j.value,'$.receiver'),$name,
        CASE WHEN json_extract(j.value,'$.resolved') THEN $property END,'clear',
        CASE WHEN json_extract(j.value,'$.resolved') THEN 'candidate' ELSE 'unresolved' END,
        json_extract(j.value,'$.resolved'),NULL,NULL,0
      FROM json_each($clears) j JOIN sites s ON s.id=json_extract(j.value,'$.id')
    ) SELECT *, 'property_usage' kind FROM usage WHERE $access IS NULL OR access_kind=$access
      ORDER BY source_verb_id,line,col,receiver_raw,access_kind,confidence LIMIT $size OFFSET $offset`).all({
    $property: prop.id, $slot: prop.definition_index, $object: prop.object_id, $name: prop.name,
    $builtin: Number(builtin), $unresolved: Number(!!args.include_unresolved), $clears: JSON.stringify(clears),
    $access: args.access ?? null, $size: size, $offset: offset
  });
}

function describe(db: DatabaseSync, rows: Site[], args: GraphQuery) {
  const radius = args.context_lines ?? 0;
  const includeSource = args.include_source || radius > 0;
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
      if (includeSource) {
        lines = String(source.get(previous)?.source ?? "").split(/\r?\n/);
        if (lines.at(-1) === "") lines.pop();
      }
    }
    const { line, col, ...rest } = row;
    if (row.kind === "verb_override" && !row.has_program) return { ...rest, ...meta };
    const start = Math.max(0, Number(line) - radius);
    const context = radius ? lines.slice(start, Number(line) + radius + 1)
      .map((text, i) => ({ line: start + i + 1, text: text.slice(0, 500) })) : undefined;
    return {
      ...(context ? { source_context: context } : {}),
      ...rest, ...meta, line: Number(line) + 1, column: Number(col) + 1,
      ...(includeSource ? { source_line: lines[Number(line)]?.slice(0, 500) } : {})
    };
  });
}

function age(value: unknown) {
  const time = Date.parse(String(value));
  return Number.isFinite(time) ? Math.max(0, Math.floor((Date.now() - time) / 1000)) : null;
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
      indexer_version: String(row.indexer_version), schema_version: SQLITE_SCHEMA_VERSION, parse_errors: facts.parseErrorCount
    };
    if (args.exported_at !== undefined && args.exported_at !== snapshot.exported_at) {
      throw new GraphQueryError("Snapshot changed. Restart pagination at offset 0.", 409);
    }
    const current = snapshot.indexer_version === VERSION;
    if (operation === "status") {
      return { snapshot, graph_version: VERSION, api_version: "v1", operations,
        extractor_version: row.extractor_version, indexed_at: row.indexed_at,
        checkpoint_age_seconds: age(row.checkpoint_mtime), index_age_seconds: age(row.indexed_at),
        last_successful_refresh: snapshot.exported_at,
        capabilities: { context_lines: true, pass_calls: current, ordered_dispatch: current },
        counts: JSON.parse(String(row.row_counts)) as Record<string, number>, facts,
        resolution: JSON.parse(String(row.resolution_stats)) as ResolveStats, resolved_at: String(row.resolved_at) };
    }
    const { target = args.to ?? "", offset = 0, limit = 25 } = args;
    const size = limit + 1;
    let subject: Row | undefined;
    let rows: Site[];
    let search: ReturnType<typeof traverse> | undefined;
    let start: Row | undefined;
    const property = operation === "impact" && /^[^.:]+\./.test(target);
    if (operation === "impact" && !property && args.access !== undefined) {
      throw new GraphQueryError("Use access with a property target.");
    }
    if (operation === "impact" || operation === "path") {
      const [object, selector] = property ? ["", ""] : splitVerb(db, target);
      const goal = property ? propertyDefinition(db, target) : definition(db, object, selector);
      subject = goal;
      if (operation === "path") start = definition(db, ...splitVerb(db, args.from!));
      search = traverse({
        root: String(goal.id), from: start && String(start.id), args,
        incoming: (id, count) => {
          if (id === goal.id && property) return propertyUsage(db, goal, args, count, 0);
          return callerRows(db, { id }, id === goal.id && !!args.include_unresolved, count, 0);
        },
        overrides: operation === "impact" && !property && args.include_overrides !== false
          ? count => overrides(db, object, selector, goal, count, 0) : undefined
      });
      rows = search.rows.slice(offset, offset + size);
    } else if (operation === "refs") {
      rows = references(db, target, size, offset);
    } else if (operation === "property-usage") {
      subject = propertyDefinition(db, target);
      rows = propertyUsage(db, subject, args, size, offset);
    } else {
      const [object, selector] = splitVerb(db, target);
      subject = definition(db, object, selector);
      if (operation === "overrides") rows = overrides(db, object, selector, subject, size, offset);
      else if (operation === "callers") rows = callerRows(db, subject, !!args.include_unresolved, size, offset);
      else rows = dependencies(db, String(subject.id), size, offset);
    }
    if (!current) {
      for (const item of rows) if (item.kind === "verb_override") item.pass_count = null;
    }
    const result = describe(db, rows.slice(0, limit), args);
    return { snapshot, target, definition: subject, offset,
      from: args.from, to: args.to, from_definition: start,
      summary: search?.summary, next_offset: rows.length > limit ? offset + limit : null,
      results: result, coverage: "Static snapshot. Runtime targets and dynamic calls may be missing." +
        (current ? "" : " Rebuild the snapshot for pass() and ordered dispatch.") };
  } finally {
    db.close();
  }
}
