import assert from "node:assert/strict";
import { appendFile, cp, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { exportSqlite, indexMooCodeGraph, queryCallers, resolveMooCodeGraph, SQLITE_SCHEMA_VERSION } from "../../src/index.js";

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "moo-sqlite-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const extractDir = join(root, "extract");
  const graphDir = join(root, "graph");
  const resolvedDir = join(root, "resolved");
  await cp("test/fixtures/extract-basic", extractDir, { recursive: true });
  // Duplicate names in distinct slots occur in real checkpoints.
  await appendFile(join(extractDir, "properties.jsonl"), JSON.stringify({
    kind: "property_definition", id: "#20.foo", objectId: 20, object: "#20", name: "foo", definitionIndex: 2
  }) + "\n");
  const graph = await indexMooCodeGraph({ extractDir, outputDir: graphDir });
  const resolved = await resolveMooCodeGraph({ graphDir, extractDir, outputDir: resolvedDir });
  return { root, extractDir, graphDir, graph, resolved, options: { resolvedDir, outputPath: join(root, "graph.sqlite") } };
}

test("SQLite export preserves graph results and indexing evidence independently of the checkpoint", async t => {
  const { options, graph, resolved, extractDir } = await fixture(t);
  await rm(join(extractDir, "property_values.jsonl"));
  const result = await exportSqlite(options);
  assert.equal(result.snapshotId, "test-snapshot");
  assert.equal(result.parseErrorCount, 0);
  const db = new DatabaseSync(result.outputPath, { readOnly: true });
  t.after(() => db.close());
  const scalar = (sql: string) => Object.values(db.prepare(sql).get()!)[0];
  assert.equal(scalar("PRAGMA user_version"), SQLITE_SCHEMA_VERSION);
  assert.equal(scalar("PRAGMA integrity_check"), "ok");
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  assert.equal(scalar("SELECT snapshot_id FROM snapshot"), result.snapshotId);
  assert.deepEqual(JSON.parse(String(scalar("SELECT row_counts FROM snapshot"))), result.counts);
  assert.equal(scalar("SELECT count(*) FROM verbs"), graph.stats.verbCount);
  assert.equal(scalar("SELECT count(*) FROM verb_sources"), graph.stats.verbCodeFileCount);
  assert.match(String(scalar("SELECT code_hash FROM verbs WHERE id='#20:0'")), /^sha256:[0-9a-f]{64}$/);
  assert.match(String(scalar("SELECT source FROM verb_sources WHERE verb_id='#20:0'")), /this:match/);
  assert.equal(scalar("SELECT verb_id FROM verb_aliases WHERE alias='SH*OUT'"), "#30:2");
  assert.equal(scalar("SELECT target_object FROM core_candidates WHERE symbol='$OU'"), "#30");
  assert.equal(scalar("SELECT parent_id FROM parents WHERE object_id='#40' AND position=0"), "#30");
  assert.equal(scalar("SELECT count(*) FROM properties WHERE id='#20.foo'"), 2);
  assert.equal(scalar("SELECT count(DISTINCT definition_index) FROM property_edges WHERE property_id='#20.foo'"), 2);
  assert.equal(scalar("SELECT count(*) FROM sites WHERE kind='verb_call'"), graph.stats.callsiteCount);
  assert.equal(scalar("SELECT receiver_raw FROM sites WHERE expression='verb_name'"), "obj");
  assert.equal(scalar("SELECT count(DISTINCT access_kind) FROM sites WHERE kind='property_access'"), 2);
  assert.equal(scalar("SELECT count(*) FROM sites WHERE kind='function_call'"), graph.stats.functionCallCount);
  assert.equal(scalar("SELECT count(*) FROM call_edges"), resolved.stats.resolvedVerbCallCandidateCount +
    resolved.stats.resolvedRootVerbFunctionCallCount);
  assert.equal(scalar("SELECT count(*) FROM property_edges"), resolved.stats.resolvedPropertyCandidateCount +
    resolved.stats.resolvedRootPropertyRefCount);
  assert.equal(scalar("SELECT count(*) FROM object_edges"), resolved.stats.resolvedSystemObjectRefCount +
    resolved.stats.resolvedLiteralObjectRefCount);
  assert.equal(scalar("SELECT count(*) FROM evidence WHERE kind='guarded_verb_call_edge'"), resolved.stats.guardedVerbCallCount);
  assert.equal(scalar("SELECT count(*) FROM evidence WHERE kind='unresolved_property_access'"), resolved.stats.unresolvedPropertyAccessCount);
  for (const targetVerbId of ["#0:0", "#30:1", "#1:1"]) {
    const { callers } = await queryCallers({ resolvedDir: options.resolvedDir, targetVerbId });
    const rows = db.prepare("SELECT source_verb_id, line, col, selector, inheritance_depth FROM call_edges WHERE target_verb_id=?")
      .all(targetVerbId);
    assert.ok(rows.length);
    assert.deepEqual(rows.map(r => Object.values(r)).sort(), callers.map(r =>
      [r.sourceVerbId, r.line, r.column, r.selector, r.inheritanceDepth]).sort());
  }
});

test("Replacing a snapshot is explicit, exclusive and preserves the old export on failures", async t => {
  const { options, graphDir, root } = await fixture(t);
  const overwrite = { ...options, overwrite: true };
  await writeFile(options.outputPath, "unrelated");
  await assert.rejects(exportSqlite(overwrite), /Refusing to overwrite/);
  assert.equal(await readFile(options.outputPath, "utf8"), "unrelated");
  await rm(options.outputPath);
  await exportSqlite(options);
  await assert.rejects(exportSqlite(options), /already exists/);
  await exportSqlite(overwrite);
  const old = await readFile(options.outputPath);
  const calls = join(graphDir, "code_facts", "callsites.jsonl");
  await writeFile(calls, "{bad json}\n");
  await assert.rejects(exportSqlite(overwrite), /callsites.jsonl:1/);
  await writeFile(calls, "");
  await assert.rejects(exportSqlite(overwrite), /expected .* rows, found 0/);
  await rm(calls);
  await assert.rejects(exportSqlite(overwrite), /ENOENT/);
  assert.deepEqual(await readFile(options.outputPath), old);
  assert.deepEqual((await readdir(root)).filter(name => name.startsWith(".moo-graph-")), []);
});

test("Mixed snapshots and altered source are rejected before publication", async t => {
  const { options, extractDir, root } = await fixture(t);
  const verbs = join(extractDir, "verbs.jsonl");
  const text = await readFile(verbs, "utf8");
  await writeFile(verbs, text.replace('"hasProgram":true', '"hasProgram":true,"codeHash":"sha256:incorrect"'));
  await assert.rejects(exportSqlite(options), /Source hash mismatch/);
  await writeFile(join(extractDir, "manifest.json"), JSON.stringify({ snapshotId: "another" }));
  await assert.rejects(exportSqlite(options), /same snapshot/);
  assert.deepEqual((await readdir(root)).sort(), ["extract", "graph", "resolved"]);
});

test("Parser diagnostics remain visible in a partial export", async t => {
  const { options, graphDir, graph } = await fixture(t);
  const facts = join(graphDir, "code_facts");
  const diagnostic = {
    kind: "parse_error", sourceVerbId: "#20:0", sourceObject: "#20",
    sourcePath: "verb_code/0000000020.0000.test.abc123.moo", line: 1, column: 4, message: "test diagnostic"
  };
  await writeFile(join(facts, "parse_errors.jsonl"), JSON.stringify(diagnostic) + "\n");
  await writeFile(join(facts, "stats.json"), JSON.stringify({ ...graph.stats, parseErrorCount: 1 }));
  const errors: unknown[] = [];
  const result = await exportSqlite({ ...options, onParseError: error => errors.push(error) });
  assert.deepEqual(errors, [diagnostic]);
  assert.equal(result.parseErrorCount, 1);
  const db = new DatabaseSync(result.outputPath, { readOnly: true });
  t.after(() => db.close());
  assert.deepEqual(JSON.parse(String(db.prepare("SELECT detail FROM evidence WHERE kind='parse_error'").get()?.detail)), diagnostic);
});
