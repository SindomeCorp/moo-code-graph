import assert from "node:assert/strict";
import { appendFile, cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { exportSqlite, indexMooCodeGraph, querySqlite, resolveMooCodeGraph, serveGraphApi } from "../../src/index.js";

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "graph-impact-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const extractDir = join(root, "extract");
  await cp("test/fixtures/extract-basic", extractDir, { recursive: true });
  const append = (file: string, record: object) => appendFile(join(extractDir, file + ".jsonl"), JSON.stringify(record) + "\n");
  for (const [objectId, parents] of [[61, ["#1"]], [62, ["#1"]], [63, ["#61", "#62"]], [64, ["#63"]]] as const) {
    await append("objects", { kind: "object", objectId, id: "#" + objectId, parents, children: [], recycled: false });
  }
  for (const name of ["flag", ":flag"]) {
    await append("properties", { object: "#1", objectId: 1, id: "#1." + name, name, kind: "property_definition", definitionIndex: name === "flag" ? 11 : 12 });
  }
  async function add(objectId: number, verbIndex: number, aliases: string, program: string, permissionsRaw = 4) {
    const names = aliases.split(" ");
    const object = "#" + objectId;
    const sourcePath = "verb_code/" + objectId + "." + verbIndex + ".moo";
    await append("verbs", { kind: "verb", id: object + ":" + verbIndex, object, objectId, names, primaryName: names[0],
      verbIndex, permissionsRaw, hasProgram: true, sourcePath });
    await writeFile(join(extractDir, sourcePath), program);
  }
  await add(1, 2, "r*un go", "this.flag = 1;\nreturn this.flag;");
  await add(1, 3, "start", "return 1;");
  await add(1, 4, ":start", "return this.flag;");
  await add(1, 5, "alternate", "return 2;");
  await add(61, 0, "run go", "if (args)\n  value = pass(1, @args);\nendif\nreturn pass(@args);");
  await add(61, 1, "start", "return 3;", 1);
  await add(61, 2, ":start", "pass();\nreturn this:ready();");
  await add(61, 3, ":ready", "return 1;");
  await add(61, 4, "ready", "return 2;");
  await add(62, 0, "run", "return 42;");
  await add(62, 1, "start", "return 4;");
  await add(63, 0, "go", "return pass(@args);");
  await add(63, 1, "entry", "this:go();\nthis:go();\nthis:start();\nthis:loop();\nreturn 0;");
  await add(63, 2, "loop", "this:entry();\nreturn this:loop();");
  await add(63, 3, "orphan", "return pass();");
  await add(63, 4, "unknown", "x:go();\nx.flag = 1;");
  await add(63, 5, "reset", 'clear_property(this, "flag");');
  await add(64, 0, "run alternate", "return pass(@args);");
  await add(64, 1, "branch", "this:entry();\nthis:go();");
  await add(64, 2, "long", '"' + "z".repeat(600) + '";\nthis:entry();');
  await add(64, 3, "first", "return 1;");
  await add(64, 4, "first", "return 2;");
  await add(64, 5, "indexed", 'this.inherited[this.flag]["key"] = 1;\nthis.inherited[1..this.flag] = {};\n$root_status[1] = 3;');
  const graphDir = join(root, "graph");
  const resolvedDir = join(root, "resolved");
  const database = join(root, "graph.sqlite");
  const result = await indexMooCodeGraph({ extractDir, outputDir: graphDir });
  assert.equal(result.stats.parseErrorCount, 0);
  await resolveMooCodeGraph({ graphDir, extractDir, outputDir: resolvedDir });
  await exportSqlite({ resolvedDir, outputPath: database });
  return database;
}

test("dispatch uses first executable slot, ordered parent subtrees, aliases, pass and WAIF names", async t => {
  const db = await fixture(t);
  const get = async (target: string) => (await querySqlite(db, "dependencies", { target }))!;
  assert.equal((await get("#63:start")).definition?.id, "#1:3");
  assert.equal((await get("#63:r")).definition?.id, "#1:2");
  assert.equal((await get("#63:RUN")).definition?.id, "#61:0");
  assert.equal((await get("#64:first")).definition?.id, "#64:3");
  assert.equal((await get("#64:4")).definition?.id, "#64:4");
  const targets = (r: Record<string, unknown>) => (r.targets as { target: string }[]).map(t => t.target);
  assert.deepEqual((await get("#63:entry")).results?.map(targets), [["#63:0"], ["#63:0"], ["#1:3"], ["#63:2"]]);
  const pass = (await get("#61:go")).results?.filter(r => r.kind === "pass_call");
  assert.deepEqual(pass?.map(r => [r.line, ...targets(r)]), [[2, "#1:2"], [4, "#1:2"]]);
  assert.deepEqual((await get("#63:orphan")).results?.map(targets), [[]]);
  assert.deepEqual((await get("#64:run")).results?.map(targets), [["#1:5", "#61:0"]]);
  assert.deepEqual((await get("#61::start")).results?.map(targets), [["#1:4"], ["#61:3"]]);
  assert.deepEqual((await get("#1::start")).results?.map(targets), [["#1.:flag"]]);
  const overrides = await querySqlite(db, "overrides", { target: "#1:run" });
  assert.deepEqual(overrides.results?.map(r => [r.object_id, r.pass_count]), [["#61", 2], ["#62", 0], ["#64", 1]]);
});

test("impact visits a verb once, preserves sites and cycles, and separates overrides and leads", async t => {
  const db = await fixture(t);
  const impact = (options = {}) => querySqlite(db, "impact", { target: "#1:go", depth: 6, ...options });
  const all = await impact({ include_unresolved: true });
  assert.ok(all.summary && "cycle_detected" in all.summary && all.summary.cycle_detected);
  assert.equal(all.summary.truncated, false);
  assert.equal(all.summary.verbs, 6);
  assert.equal(all.summary.leads, 2);
  assert.equal(all.results?.filter(r => r.source_verb_id === "#61:0" && r.kind === "pass_call").length, 2);
  assert.ok(all.results?.some(r => r.source_verb_id === "#64:0" && r.ambiguous && r.lead));
  assert.ok(all.results?.some(r => r.source_verb_id === "#63:4" && r.target === null && r.lead));
  assert.ok(all.results?.some(r => r.kind === "verb_override"));
  const limited = await impact({ max_verbs: 1, include_overrides: false });
  assert.ok(limited.summary?.truncated_by.includes("max_verbs"));
  assert.ok(!limited.results?.some(r => r.kind === "verb_override"));
  const page = await impact({ limit: 2, include_unresolved: true });
  const next = await impact({ offset: page.next_offset, exported_at: page.snapshot.exported_at, include_unresolved: true });
  assert.deepEqual([...(page.results ?? []), ...(next.results ?? [])], all.results);
  assert.deepEqual(page.summary, next.summary);
  await assert.rejects(impact({ exported_at: "older" }), /Snapshot changed/);
});

test("paths are shortest in call order and bounded, with clear missing, self and ambiguous cases", async t => {
  const db = await fixture(t);
  const path = (from: string, depth = 6) => querySqlite(db, "path", { from, to: "#1:go", depth, context_lines: 1 });
  const found = await path("#64:branch");
  assert.ok(found.summary && "found" in found.summary && found.summary.found);
  assert.equal(found.summary.hops, 3);
  assert.deepEqual(found.results?.map(r => r.source_verb_id), ["#64:1", "#63:0", "#61:0"]);
  assert.deepEqual(found.results?.map(r => r.kind), ["verb_call", "pass_call", "pass_call"]);
  assert.deepEqual(found.results?.[0].source_context, [{ line: 1, text: "this:entry();" }, { line: 2, text: "this:go();" }]);
  const cut = await path("#64:branch", 2);
  assert.ok(cut.summary?.truncated_by.includes("depth"));
  assert.deepEqual(cut.results, []);
  for (const [from, expected] of [["#1:go", true], ["#64:run", false], ["#62:run", false]] as const) {
    const self = await path(from);
    assert.ok(self.summary && "found" in self.summary);
    assert.equal(self.summary.found, expected);
    assert.deepEqual(self.results, []);
  }
});

test("property impact follows resolved users and filters reads, writes and clears before traversal", async t => {
  const db = await fixture(t);
  for (const access of ["read", "write", "clear"] as const) {
    const result = await querySqlite(db, "impact", { target: "#63.flag", access, include_unresolved: true });
    assert.ok(result.results?.some(r => r.depth === 1 && r.access_kind === access && r.target === "#1.flag"));
    assert.ok(!result.results?.some(r => r.depth === 1 && r.access_kind !== access));
    if (access === "write") {
      assert.ok(result.results?.some(r => r.confidence === "unresolved" && r.lead));
      assert.ok(result.results?.some(r => r.depth === 2 && r.kind === "pass_call"));
    }
  }
  assert.equal((await querySqlite(db, "impact", { target: "#1.:flag" })).results?.[0].source_verb_id, "#1:4");
});

test("versioned status, legacy coverage, context boundaries, authentication and parameter validation", async t => {
  const database = await fixture(t);
  const status = await querySqlite(database, "status");
  assert.equal(status.graph_version, "0.2.1");
  assert.equal(status.api_version, "v1");
  assert.equal(status.operations?.length, 8);
  assert.equal(status.last_successful_refresh, status.snapshot.exported_at);
  assert.ok(Number.isInteger(status.index_age_seconds));
  assert.ok(status.capabilities?.pass_calls);
  const context = await querySqlite(database, "dependencies", { target: "#64:long", context_lines: 5 });
  const lines = context.results![0].source_context as { text: string }[];
  assert.equal(lines[0].text.length, 500);
  assert.equal(lines.length, 2);
  const apiKey = "x".repeat(43);
  const api = await serveGraphApi({ database, apiKey, port: 0 });
  t.after(api.close);
  const post = (route: string, body: object, key = apiKey) => fetch(api.url + "/v1/" + route, {
    method: "POST", body: JSON.stringify(body), headers: { authorization: "Bearer " + key, "content-type": "application/json" }
  });
  for (const [route, args] of [["impact", { target: "#1:go" }], ["path", { from: "#63:entry", to: "#1:go" }]] as const) {
    assert.equal((await post(route, args, "wrong")).status, 401);
    assert.equal((await post(route, args)).status, 200);
    for (const invalid of [{ depth: 9 }, { depth: -1 }, { max_verbs: 501 }, { max_verbs: 1.1 }, { context_lines: 6 }, { access: "read" }]) {
      assert.equal((await post(route, { ...args, ...invalid })).status, 400);
    }
  }
  assert.equal((await post("path", { from: "#1:go" })).status, 400);
  const db = new DatabaseSync(database);
  db.exec("UPDATE snapshot SET indexer_version='0.1.0'");
  db.close();
  assert.equal((await querySqlite(database, "status")).capabilities?.pass_calls, false);
  const old = await querySqlite(database, "overrides", { target: "#1:run" });
  assert.match(old.coverage!, /Rebuild/);
  assert.equal(old.results?.[0].pass_count, null);
});

test("site and override budgets are independent of pagination and repeated calls", async t => {
  const database = await fixture(t);
  const db = new DatabaseSync(database);
  db.exec("INSERT INTO call_edges SELECT * FROM call_edges WHERE source_verb_id='#63:1'");
  db.close();
  const impact = await querySqlite(database, "impact", { target: "#1:go", max_verbs: 1, limit: 1 });
  assert.ok(impact.summary?.truncated_by.includes("max_overrides"));
  assert.equal(impact.next_offset, 1);
  const calls = await querySqlite(database, "impact", { target: "#63:go", max_verbs: 1, include_overrides: false });
  assert.ok(calls.summary?.truncated_by.includes("max_sites"));
  assert.equal(calls.summary?.sites_examined, 4);
  assert.equal(calls.summary?.verbs, 1);
  assert.deepEqual(calls.results?.map(r => r.candidates), [2, 2]);
});

test("an ambiguous property site is a lead and cannot introduce callers into impact", async t => {
  const database = await fixture(t);
  const db = new DatabaseSync(database);
  db.exec("INSERT INTO property_edges SELECT source_verb_id,line,col,property,access_kind,receiver_raw,receiver_object," +
    "'#20.foo','#20',0,inheritance_depth,inheritance_path,resolution_kind,confidence FROM property_edges " +
    "WHERE source_verb_id='#1:2' AND access_kind='write'");
  db.close();
  const result = await querySqlite(database, "impact", { target: "#1.flag", access: "write" });
  assert.equal(result.summary?.leads, 1);
  assert.equal(result.summary?.verbs, 0);
  assert.equal(result.results?.length, 1);
  assert.equal(result.results?.[0].lead, 1);
});

test("indexed assignments mark the collection as written and keep keys and bounds as reads", async t => {
  const db = await fixture(t);
  const sites = async (target: string, access: "read" | "write") => {
    const usage = await querySqlite(db, "property-usage", { target, access });
    return usage.results?.filter(r => r.source_verb_id === "#64:5").map(r => r.line);
  };
  assert.deepEqual(await sites("#1.inherited", "write"), [1, 2]);
  assert.deepEqual(await sites("#1.flag", "read"), [1, 2]);
  assert.deepEqual(await sites("#1.flag", "write"), []);
  assert.deepEqual(await sites("#0.root_status", "write"), [3]);
  const impact = await querySqlite(db, "impact", { target: "#1.inherited", access: "write" });
  assert.ok(impact.results?.some(r => r.source_verb_id === "#64:5"));
});
