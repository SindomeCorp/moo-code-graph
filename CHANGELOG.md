# Changelog

Changes are listed by date, newest first.

## v0.2.1 – Property writes and checkpoint validation

- Classify indexed and range assignments as writes to the collection, including root properties. The first refresh after upgrading from v0.2.0 rebuilds the index even if the checkpoint has not changed.
- Refuse to replace a graph when the checkpoint program count disagrees with the extracted or indexed sources.
- Pin the ToastStunt DB extractor to 0.1.8 for case-insensitive password redaction and stricter count and extraction validation.

## v0.2.0 – Impact analysis and investigation tools

- Trace callers of a verb or property and find shortest candidate paths with bounded, paginated SQLite and HTTP searches.
- Index `pass()` sites, show potential parent delegation and use ordered executable lookup for multiple inheritance, aliases, abbreviations and WAIF methods.
- Request numbered source context on every search. Inspect versions, capabilities, snapshot age and last successful publication with `status`.
- Existing SQLite schema 1 snapshots stay readable. The first refresh with this indexer rebuilds them automatically. See the [upgrade guide](docs/graph-api.md#upgrade).

## 2026-12-21

### Deployment and release verification

- Added a [graph operations guide](docs/graph-api.md), ready-to-edit systemd services for the API, refresh and SSH tunnel, a quarter-hour timer and an nginx HTTPS example.
- Updated the runtime dependency lock for body-parser, proxy-addr and qs and refreshed compatible build dependencies. Fixed loading the web report from a checkout below a hidden directory.
- Updated the ToastCore regression snapshots for two corrected upstream calls in `4b6a94d`. The expected unresolved verb count is now 24.

### Property usage and verb overrides

- Added `sqlite property-usage` and `sqlite overrides` with matching authenticated POST routes. Both use existing schema 1 snapshots, source previews and snapshot-aware pagination.
- Property queries distinguish reads, writes and literal clears. Unknown receiver matches are opt-in. Override queries follow descendants and honor MOO aliases and abbreviations.

### SQLite refresh performance

- Pinned the extractor to 0.1.7. Scheduled refreshes now request only the property references needed for resolution and use a temporary SQLite index for lookups.
- Removed a duplicate validation pass, reused control flow information during parsing and resolved one verb at a time. Candidate edges stream to disk even for large loops.
- Kept the SQLite schema, source, evidence, query API and report workflow intact. Evidence insertion order can change. Use explicit sorting for direct SQL reads.

### SQLite and remote queries

- Added SQLite export and local queries for snapshot status, verb callers, dependencies and object references.
- Added a read-only HTTP API with CLI-generated keys and a checkpoint refresh command for scheduled updates. See the [setup guide](README.md#sqlite-queries-and-remote-api).

## 2026-12-01

### Code Bugs

- Added an **Unprogrammed Verbs** filter for verb definitions with no stored program.
- Added a **Duplicate Verbs** filter that groups definitions on the same object when their case-insensitive alias sets and argument specifications match.
- Added **Pass-Only (Discard Result)** for verbs whose sole executable statement is `pass(@args);` and **Pass-Only (Return Result)** for those that use `return pass(@args);`. Both filters ignore standalone top-level string comments. A match does not establish that the verb can be safely removed.

Use **Generate From Latest Extract** to include these filters in a new report run. [PR #2](https://github.com/SindomeCorp/moo-code-graph/pull/2)
