import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { extractToastStuntDb } from "@sindomecorp/toaststunt-db-extractor";
import { exportSqlite, indexMooCodeGraph, refreshSqlite, resolveMooCodeGraph } from "../../src/index.js";

const checkpoint = [
  "TOASTSTUNT-DB-EXTRACTOR-FIXTURE 1", "objects", "3",
  "0", "Root", "0", "#0", "#-1", "1", "-", "#1", "-", "0",
  "1", "service", "1", "0", "#1", "#0", "5",
  "1", "Service", "0", "#0", "#-1", "1", "#0", "#2", "-",
  "2", "run|#0|13|0", "ping|#0|13|0",
  "3", "label", "peer", "members", "3",
  "0", '"unused payload"', "#0", "5", "1", "#2", "#0", "5", "2", "[#1,#2]", "#0", "5",
  "2", "Child", "0", "#0", "#-1", "1", "#1", "-", "-", "0", "0", "0",
  "programmed_verbs", "2", "#1:0",
  '"Run a check.";', "peer = this.peer;", "peer:ping();", "for member in (this.members)",
  "  if (member.name)", "    member:ping();", "  endif", "endfor", ".",
  "#1:1", "return $service.label;", ".", ""
].join("\n");

test("refresh preserves full export contents, counts and inherited receivers across verbs", async t => {
  const root = await mkdtemp(join(tmpdir(), "graph-refresh-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const inputPath = join(root, "input");
  const extractDir = join(root, "extract");
  const graphDir = join(root, "graph");
  const resolvedDir = join(root, "resolved");
  const full = join(root, "full.sqlite");
  const fast = join(root, "refresh.sqlite");
  await writeFile(inputPath, checkpoint);
  await extractToastStuntDb({ inputPath, outputDir: extractDir });
  await indexMooCodeGraph({ extractDir, outputDir: graphDir });
  await resolveMooCodeGraph({ graphDir, extractDir, outputDir: resolvedDir });
  await exportSqlite({ resolvedDir, outputPath: full });
  await refreshSqlite(inputPath, fast);
  const expected = new DatabaseSync(full, { readOnly: true });
  const actual = new DatabaseSync(fast, { readOnly: true });
  try {
    const stats = "SELECT checkpoint_mtime, fact_stats, resolution_stats, row_counts FROM snapshot";
    assert.deepEqual(actual.prepare(stats).get(), expected.prepare(stats).get());
    for (const table of ["objects", "parents", "core_candidates", "verbs", "verb_sources", "verb_aliases",
      "properties", "sites", "call_edges", "object_edges", "property_edges", "evidence"]) {
      const rows = (db: DatabaseSync) => db.prepare("SELECT * FROM " + table).all().map(r => JSON.stringify(r)).sort();
      assert.deepEqual(rows(actual), rows(expected), table);
    }
    assert.equal(actual.prepare("SELECT COUNT(*) n FROM call_edges WHERE receiver_object='#2' AND selector='ping'").get()?.n, 2);
    assert.equal(actual.prepare("SELECT COUNT(*) n FROM core_candidates WHERE symbol='$service'").get()?.n, 1);
  } finally {
    expected.close();
    actual.close();
  }
  assert.ok("skipped" in await refreshSqlite(inputPath, fast));
  const legacy = new DatabaseSync(fast);
  legacy.exec("UPDATE snapshot SET indexer_version='0.1.0'");
  legacy.close();
  assert.ok(!("skipped" in await refreshSqlite(inputPath, fast)));
  assert.ok("skipped" in await refreshSqlite(inputPath, fast));
  const old = await readFile(fast);
  for (const invalid of ["#1:9", "#1:0"]) {
    await writeFile(inputPath, checkpoint.replace("#1:1", invalid));
    await assert.rejects(refreshSqlite(inputPath, fast, true), /program count|statistics disagree/i);
    assert.deepEqual(await readFile(fast), old);
  }
  await writeFile(inputPath, checkpoint.replace("peer:ping();", "return @@@???;;;"));
  await assert.rejects(refreshSqlite(inputPath, fast, true), /parser errors/);
  assert.deepEqual(await readFile(fast), old);
  assert.ok(!(await readdir(root)).some(name => name.startsWith(".moo-refresh-")));
});
