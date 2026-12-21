# Changelog

Changes are listed by date, newest first.

## 2026-12-21

### SQLite and remote queries

- Added SQLite export and local queries for snapshot status, verb callers, dependencies and object references.
- Added a read-only HTTP API with CLI-generated keys and a checkpoint refresh command for scheduled updates. See the [setup guide](README.md#sqlite-queries-and-remote-api).

## 2026-12-01

### Code Bugs

- Added an **Unprogrammed Verbs** filter for verb definitions with no stored program.
- Added a **Duplicate Verbs** filter that groups definitions on the same object when their case-insensitive alias sets and argument specifications match.
- Added **Pass-Only (Discard Result)** for verbs whose sole executable statement is `pass(@args);` and **Pass-Only (Return Result)** for those that use `return pass(@args);`. Both filters ignore standalone top-level string comments. A match does not establish that the verb can be safely removed.

Use **Generate From Latest Extract** to include these filters in a new report run. [PR #2](https://github.com/SindomeCorp/moo-code-graph/pull/2)
