import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { ExtractedPropertyValueRecord } from "@sindomecorp/toaststunt-db-extractor";
import { streamJsonl } from "../load/JsonlReader.js";
import { isReferenceProperty, propertyValueKey, type PropertyLookup } from "../resolve/resolveMooCodeGraph.js";

// Only used with the disposable refresh extract. Preserve the resolver's last-slot-wins behavior.
export async function withPropertyIndex(
  work: string,
  extractDir: string,
  consume: (lookup: PropertyLookup) => Promise<void>
): Promise<void> {
  const { DatabaseSync } = await import("node:sqlite");
  const path = join(work, "references.sqlite");
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA cache_size=-2048; CREATE TABLE refs(k TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID; BEGIN");
    const insert = db.prepare("INSERT OR REPLACE INTO refs VALUES (?, ?)");
    const values = join(extractDir, "property_values.jsonl");
    for await (const row of streamJsonl<ExtractedPropertyValueRecord>(values)) {
      if (!isReferenceProperty(row)) continue;
      insert.run(propertyValueKey(row.object, row.name), JSON.stringify(row.value));
    }
    db.exec("COMMIT");
    const find = db.prepare("SELECT v FROM refs WHERE k=?");
    await consume({
      get(key) {
        const row = find.get(key);
        return row && { value: JSON.parse(row.v as string) };
      }
    });
  } finally {
    db.close();
    await rm(path, { force: true });
  }
}
