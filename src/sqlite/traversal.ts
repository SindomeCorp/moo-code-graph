import type { SQLOutputValue } from "node:sqlite";
import type { GraphQuery } from "./query.js";

type Row = Record<string, SQLOutputValue>;

interface Search {
  root: string;
  from?: string;
  args: GraphQuery;
  incoming: (id: string, limit: number) => Row[];
  overrides?: (limit: number) => Row[];
}

// Breadth-first search in reverse call order. Keep one predecessor per verb
// for path reconstruction, but retain each distinct site for impact reports.
export function traverse({ root, from, args, incoming, overrides }: Search) {
  const depth = args.depth ?? (from ? 6 : 2);
  const max = args.max_verbs ?? (from ? 500 : 100);
  const budget = max * 4;
  const seen = new Map<string, Row>();
  const queue = [{ id: root, distance: 0 }];
  const reasons = new Set<string>();
  const rows: Row[] = [];
  let leads = 0;
  let examined = 0;
  let found = from === root;
  let deepest = 0;
  search: for (const { id, distance } of queue) {
    if (found) break;
    if (distance === depth) {
      if (incoming(id, 1).length) reasons.add("depth");
      continue;
    }
    for (const edge of incoming(id, budget - examined + 1)) {
      if (examined === budget) {
        reasons.add("max_sites");
        break search;
      }
      examined++;
      const source = String(edge.source_verb_id);
      const row = { ...edge, depth: distance + 1 };
      if (edge.confidence === "unresolved" || edge.ambiguous) {
        leads++;
        if (!from) rows.push({ ...row, lead: 1 });
        continue;
      }
      if (source !== root && !seen.has(source)) {
        if (seen.size === max) {
          reasons.add("max_verbs");
          continue;
        }
        seen.set(source, row);
        deepest = row.depth;
        if (source === from) {
          found = true;
          break search;
        }
        queue.push({ id: source, distance: row.depth });
      }
      if (!from) rows.push(row);
    }
  }
  if (from && found) {
    for (let id = from; id !== root;) {
      const edge = seen.get(id)!;
      rows.push({ ...edge, hop: rows.length + 1 });
      id = String(edge.target);
    }
  }
  const calls = rows.length - (from ? 0 : leads);
  if (overrides) {
    const definitions = overrides(max + 1);
    if (definitions.length > max) reasons.add("max_overrides");
    rows.push(...definitions.slice(0, max));
  }
  const summary = {
    depth, max_verbs: max, deepest, verbs: seen.size, sites_examined: examined,
    ...(from ? { found, hops: found ? rows.length : null } :
      { relationships: calls, overrides: rows.length - calls - leads, cycle_detected: hasCycle(rows) }),
    leads, truncated: reasons.size > 0, truncated_by: [...reasons]
  };
  return { rows, summary };
}

// Seeing a node twice can also indicate a diamond or a repeated call.
function hasCycle(rows: Row[]) {
  const edges = new Map<string, string[]>();
  for (const row of rows) {
    if (!row.target || row.lead || row.kind === "verb_override") continue;
    const id = String(row.source_verb_id);
    if (!edges.has(id)) edges.set(id, []);
    edges.get(id)!.push(String(row.target));
  }
  const active = new Set<string>();
  const done = new Set<string>();
  function visit(id: string): boolean {
    if (active.has(id)) return true;
    if (done.has(id)) return false;
    active.add(id);
    if (edges.get(id)?.some(visit)) return true;
    active.delete(id);
    done.add(id);
    return false;
  }
  return [...edges.keys()].some(visit);
}
