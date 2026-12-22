import assert from "node:assert/strict";
import { appendFile, cp, mkdtemp, readFile, readdir, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { exportSqlite, generateApiKey, indexMooCodeGraph, querySqlite, refreshSqlite, resolveMooCodeGraph, serveGraphApi } from "../../src/index.js";

async function fixture(t: TestContext, extra: string[] = []) {
  const root = await mkdtemp(join(tmpdir(), "graph-api-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const basic = resolve("test/fixtures/extract-basic");
  const extractDir = extra.length ? join(root, "extract") : basic;
  if (extra.length) {
    await cp(basic, extractDir, { recursive: true });
    await appendFile(join(extractDir, "verb_code/0000000020.0000.test.abc123.moo"), "\n" + extra.join("\n") + "\n");
    await appendFile(join(extractDir, "properties.jsonl"), [
      { object: "#30", objectId: 30, name: "foo", definitionIndex: 3 },
      { object: "#0", objectId: 0, name: "ou", definitionIndex: 1 }
    ].map(r => JSON.stringify({ ...r, id: r.object + "." + r.name, kind: "property_definition" })).join("\n") + "\n");
  }
  const graphDir = join(root, "graph");
  const resolvedDir = join(root, "resolved");
  const outputPath = join(root, "snapshot.sqlite");
  await indexMooCodeGraph({ extractDir, outputDir: graphDir });
  await resolveMooCodeGraph({ graphDir, extractDir, outputDir: resolvedDir });
  await exportSqlite({ resolvedDir, outputPath });
  return { root, database: outputPath, resolvedDir };
}

test("SQLite queries use graph IDs, aliases, parents, one-based locations and optional unresolved matches", async t => {
  const { database } = await fixture(t);
  const status = await querySqlite(database, "status");
  assert.equal(status.counts?.verbs, 18);
  const page = await querySqlite(database, "callers", { target: "$OU:notify", limit: 1, include_source: true });
  assert.equal(page.definition?.id, "#30:1");
  assert.equal(page.next_offset, 1);
  assert.equal(page.results?.[0].source_line, "#30:notify(player);");
  assert.equal(page.results?.[0].line, 13);
  assert.equal(page.results?.[0].slot, 1);
  const next = await querySqlite(database, "callers", { target: "#30:1", offset: 1, exported_at: page.snapshot.exported_at });
  assert.equal(next.results?.[0].source_line, undefined);
  assert.equal(next.results?.[0].line, 23);
  assert.equal(next.next_offset, null);
  const expanded = await querySqlite(database, "callers", { target: "#30:notify", include_unresolved: true });
  assert.deepEqual(expanded.results?.map(r => r.confidence), ["candidate", "unresolved", "candidate"]);
  const inherited = await querySqlite(database, "callers", { target: "#40:wi" });
  assert.equal(inherited.definition?.id, "#1:1");
  assert.equal(inherited.results?.length, 2);
  const root = await querySqlite(database, "callers", { target: "#0:warning" });
  assert.equal(root.results?.[0].name, "critical");
  assert.equal((await querySqlite(database, "callers", { target: "#20:1" })).results?.length, 0);
  await assert.rejects(querySqlite(database, "callers", { target: "#50:missing" }), /not found/);
  await assert.rejects(querySqlite(database, "callers", { target: "$missing:foo" }), /unique object/);
  await assert.rejects(querySqlite(database, "refs", { target: "#0", limit: 101 }), /limit/);
  await assert.rejects(querySqlite(database, "refs", { target: "#0", offset: 0.5 }), /offset/);
  await assert.rejects(querySqlite(database, "status", { target: "#0" }), /Unexpected query option/);
});

test("Dependency pages retain dynamic selectors, root references and distinct candidate definitions", async t => {
  const { database } = await fixture(t);
  const db = new DatabaseSync(database);
  try {
    db.exec("INSERT INTO call_edges SELECT * FROM call_edges WHERE target_verb_id='#30:1'");
    db.exec("UPDATE verbs SET names_raw=':example_*' WHERE id='#20:1'");
  } finally { db.close(); }
  assert.equal((await querySqlite(database, "callers", { target: "#20::example_foo" })).definition?.id, "#20:1");
  const grouped = await querySqlite(database, "callers", { target: "$ou:notify" });
  assert.deepEqual(grouped.results?.map(r => r.candidates), [2, 2]);
  let offset: number | null = 0;
  const rows: Record<string, unknown>[] = [];
  do {
    const page = await querySqlite(database, "dependencies", { target: "#20:alias_test", offset, limit: 30 });
    rows.push(...page.results!);
    offset = page.next_offset!;
  } while (offset !== null);
  assert.ok(rows.some(r => r.expression === "verb_name" && r.kind === "verb_call"));
  assert.ok(rows.some(r => r.access_kind === "write" && r.name === "foo"));
  assert.ok(rows.some(r => r.name === "$root_status" && JSON.stringify(r.targets).includes("#0.root_status")));
  assert.ok(rows.some(r => r.name === "$critical" && JSON.stringify(r.targets).includes("#0:0")));
  const refs = await querySqlite(database, "refs", { target: "$STRING_UTILS" });
  assert.ok(refs.results?.length);
  assert.ok((await querySqlite(database, "refs", { target: "#30" })).results!.length > refs.results.length);
});

test("Property usage resolves inherited names, clear calls and optional unknown receivers", async t => {
  const { database } = await fixture(t, [
    'clear_property(this, "FOO");',
    'clear_property($ou, "shared");',
    'clear_property(#40, "shared");',
    'clear_property(obj, "foo");',
    'clear_property(#30, "foo");',
    'clear_property(this, name);',
    'obj.foo = 3;',
    '#30.foo = 4;',
    '#40.name;',
    '#20.name;'
  ]);
  const usage = (target: string, options = {}) => querySqlite(database, "property-usage", { target, ...options });
  const shared = await usage("#40.SHARED");
  assert.equal(shared.definition?.id, "#30.shared");
  assert.ok(shared.results?.some(r => r.name === "shared" && r.receiver_raw === "#40" && r.max_depth === 1));
  assert.deepEqual((await usage("$ou.shared", { access: "clear" })).results?.map(r => r.receiver_raw), ["$ou", "#40"]);
  const clears = await usage("#20.foo", { access: "clear", include_source: true });
  assert.equal(clears.results?.length, 1);
  assert.equal(clears.results?.[0].source_line, 'clear_property(this, "FOO");');
  assert.equal(clears.results?.[0].column, 1);
  const leads = await usage("#20.foo", { access: "clear", include_unresolved: true });
  assert.deepEqual(leads.results?.map(r => r.confidence), ["candidate", "unresolved"]);
  assert.equal(leads.results?.[1].target, null);
  const writes = await usage("#20.foo", { access: "write", include_unresolved: true });
  assert.deepEqual(writes.results?.map(r => r.receiver_raw), ["this", "obj"]);
  const page = await usage("#20.foo", { limit: 1 });
  assert.equal(page.next_offset, 1);
  const next = await usage("#20.foo", { offset: 1, exported_at: page.snapshot.exported_at });
  assert.equal(next.next_offset, null);
  assert.deepEqual([page.results![0], ...next.results!], (await usage("#20.foo")).results);
  const root = await usage("#0.root_status");
  assert.ok(root.results?.some(r => r.access_kind === "read"));
  assert.ok(root.results?.some(r => r.access_kind === "write"));
  assert.ok((await usage("#0.ou")).results?.some(r => r.receiver_raw === null && r.access_kind === "read"));
  const names = await usage("$ou.name");
  assert.ok(names.results?.some(r => r.receiver_raw === "#40" && r.target === "builtin:name"));
  assert.ok(!names.results?.some(r => r.receiver_raw === "#20"));
  await assert.rejects(usage("#1:match"), /Expected/);
  await assert.rejects(usage("#51.absent"), /not found/);
  await assert.rejects(usage("#20.foo", { access: "delete" }), /Expected access/);
  await assert.rejects(usage("#20.foo", { exported_at: "old" }), /Snapshot changed/);
});

test("Overrides stay below the requested receiver, honor selector aliases and visit each descendant once", async t => {
  const { database } = await fixture(t);
  const db = new DatabaseSync(database);
  try {
    db.exec(`UPDATE verbs SET names_raw='w*ild alternate' WHERE id='#1:1';
      UPDATE verbs SET names_raw='other wi*ld' WHERE id='#20:0';
      UPDATE verbs SET names_raw='alternate' WHERE id='#30:0';
      UPDATE verbs SET names_raw='wild' WHERE id='#40:0';
      INSERT INTO parents VALUES ('#40',1,'#20'),('#1',1,'#40');
      INSERT INTO properties VALUES ('#20.foo','#20','foo',9);`);
  } finally { db.close(); }
  const find = (target: string, options = {}) => querySqlite(database, "overrides", { target, ...options });
  const page = await find("#1:WILD", { limit: 1, include_source: true });
  assert.equal(page.next_offset, 1);
  assert.equal(page.results?.[0].source_verb_id, "#20:0");
  assert.equal(page.results?.[0].slot, 1);
  assert.ok(page.results?.[0].source_line);
  const next = await find("#1:wild", { offset: 1 });
  assert.deepEqual(next.results?.map(r => r.source_verb_id), ["#40:0"]);
  assert.equal(next.results?.[0].line, undefined);
  assert.equal(next.next_offset, null);
  assert.deepEqual((await find("#1:wi")).results?.map(r => r.object_id), ["#20"]);
  assert.deepEqual((await find("#1:1")).results?.map(r => r.object_id), ["#20", "#30", "#40"]);
  await assert.rejects(find("#1:wild", { include_unresolved: true }), /Unexpected/);
  await assert.rejects(find("#1:wild", { access: "read" }), /Unexpected/);
  await assert.rejects(querySqlite(database, "property-usage", { target: "#20.foo" }), /Ambiguous/);
  const edit = new DatabaseSync(database);
  edit.exec("DELETE FROM parents WHERE position=1");
  edit.close();
  assert.deepEqual((await find("$ou:wild")).results?.map(r => r.object_id), ["#40"]);
  assert.deepEqual((await find("#40:wild")).results, []);
});

test("Authenticated API restricts inputs and follows atomic database replacements", async t => {
  const { database, root, resolvedDir } = await fixture(t);
  const keyFile = join(root, "graph.key");
  await generateApiKey(keyFile);
  await assert.rejects(generateApiKey(keyFile), /EEXIST/);
  const apiKey = (await readFile(keyFile, "utf8")).trim();
  if (process.platform !== "win32") assert.equal((await stat(keyFile)).mode & 0o077, 0);
  await assert.rejects(serveGraphApi({ database, port: 0 }), /key is required/);
  await assert.rejects(serveGraphApi({ database, port: 0, apiKey: "short" }), /key is required/);
  const api = await serveGraphApi({ database, apiKey, port: 0 });
  t.after(api.close);
  const headers = { authorization: "Bearer " + apiKey, "content-type": "application/json" };
  const post = (body: string) => fetch(api.url + "/v1/callers", { headers, method: "POST", body });
  assert.equal((await fetch(api.url + "/v1/status")).status, 401);
  assert.equal((await fetch(api.url + "/v1/status", { headers: { authorization: "Bearer " + "a".repeat(43) } })).status, 401);
  assert.equal((await fetch(api.url + "/api/catalog", { headers })).status, 404);
  assert.equal((await post('{"target":"#30:1","sql":"anything"}')).status, 400);
  assert.equal((await post("bad json")).status, 400);
  assert.equal((await post("x".repeat(5000))).status, 413);
  for (const [operation, target] of [["property-usage", "$ou.shared"], ["overrides", "#1:match"]]) {
    const url = api.url + "/v1/" + operation;
    const body = JSON.stringify({ target });
    assert.equal((await fetch(url, { method: "POST", body })).status, 401);
    const result = await fetch(url, { headers, method: "POST", body });
    assert.equal(result.status, 200);
    assert.ok(Array.isArray((await result.json() as { results: unknown[] }).results));
  }
  const page = await post('{"target":"$ou:notify","limit":1}');
  assert.equal(page.status, 200);
  assert.equal(page.headers.get("cache-control"), "no-store");
  const before = await page.json() as Awaited<ReturnType<typeof querySqlite>>;
  assert.equal(before.next_offset, 1);
  await exportSqlite({ resolvedDir, outputPath: database, overwrite: true });
  const status = await (await fetch(api.url + "/v1/status", { headers })).json() as typeof before;
  assert.notEqual(status.snapshot.exported_at, before.snapshot.exported_at);
  assert.equal((await post(JSON.stringify({ target: "#30:1", offset: 1, exported_at: before.snapshot.exported_at }))).status, 409);
  await rename(database, database + ".old");
  const error = await post('{"target":"#30:1"}');
  assert.equal(error.status, 503);
  assert.deepEqual(await error.json(), { error: "Graph snapshot unavailable." });
  await assert.rejects(stat(database), /ENOENT/);
});

test("Scheduled refresh skips unchanged input and preserves the previous graph on bad checkpoints", async t => {
  const { root, database } = await fixture(t);
  const file = join(root, "checkpoint");
  await writeFile(file, "incomplete checkpoint");
  const prior = new DatabaseSync(database);
  prior.exec("UPDATE snapshot SET checkpoint_mtime = '2025-01-01T00:00:00.000Z'");
  prior.close();
  const old = await readFile(database);
  const date = new Date("2025-01-01T00:00:00Z");
  await utimes(file, date, date);
  assert.ok("skipped" in await refreshSqlite(file, database));
  await utimes(file, 1, 1);
  await assert.rejects(refreshSqlite(file, database), /predates/);
  await assert.rejects(refreshSqlite(file, database, true), /extraction failed/);
  assert.deepEqual(await readFile(database), old);
  assert.ok(!(await readdir(root)).some(name => name.startsWith(".moo-refresh-")));
});
