import type { ExtractedVerbRecord } from "@sindomecorp/toaststunt-db-extractor";
import { loadVerbs } from "../load/loadVerbs.js";
import { argumentSpecsOf } from "./reportUnusedVerbs.js";

export async function reportDuplicateVerbs(extractDir: string): Promise<ExtractedVerbRecord[][]> {
  const groups = new Map<string, ExtractedVerbRecord[]>();
  for (const verb of await loadVerbs(extractDir)) {
    const aliases = [...new Set((verb.names.length ? verb.names : [verb.primaryName ?? ""])
      .filter(Boolean).map((alias) => alias.toLowerCase()))].sort();
    const args = argumentSpecsOf(verb);
    if (!aliases.length || args.includes("unknown")) continue;
    const key = JSON.stringify([verb.object, aliases, args]);
    const group = groups.get(key);
    if (group) group.push(verb);
    else groups.set(key, [verb]);
  }
  return [...groups.values()]
    .filter((group) => group.length > 1)
    .map((group) => group.sort((left, right) => left.verbIndex - right.verbIndex));
}
