import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { exportSqlite, generateApiKey, indexMooCodeGraph, querySqlite, refreshSqlite, resolveMooCodeGraph, serveGraphApi } from "../../src/index.js";

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "graph-api-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const extractDir = resolve("test/fixtures/extract-basic");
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
