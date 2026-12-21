// "MOOG". Only databases with this application ID may be replaced by the exporter.
export const APPLICATION_ID = 0x4d4f4f47;
export const SQLITE_SCHEMA_VERSION = 1;

export const schema = `
  PRAGMA application_id = ${APPLICATION_ID};
  PRAGMA user_version = ${SQLITE_SCHEMA_VERSION};

  CREATE TABLE snapshot (
    snapshot_id TEXT NOT NULL, checkpoint_mtime TEXT, extracted_at TEXT,
    indexed_at TEXT NOT NULL, resolved_at TEXT NOT NULL, exported_at TEXT NOT NULL,
    extractor_version TEXT, indexer_version TEXT NOT NULL,
    fact_schema TEXT NOT NULL, resolution_schema TEXT NOT NULL,
    fact_stats TEXT NOT NULL, resolution_stats TEXT NOT NULL, row_counts TEXT NOT NULL
  ) STRICT;
  CREATE TABLE objects (id TEXT PRIMARY KEY, name TEXT, recycled INTEGER NOT NULL) STRICT;
  CREATE TABLE parents (
    object_id TEXT REFERENCES objects NOT NULL, position INTEGER NOT NULL, parent_id TEXT NOT NULL,
    PRIMARY KEY (object_id, position)
  ) STRICT, WITHOUT ROWID;
  CREATE TABLE core_candidates (
    symbol TEXT COLLATE NOCASE NOT NULL, target_object TEXT, kind TEXT NOT NULL, confidence TEXT NOT NULL
  ) STRICT;
  CREATE TABLE verbs (
    id TEXT PRIMARY KEY, object_id TEXT REFERENCES objects NOT NULL, verb_index INTEGER NOT NULL,
    primary_name TEXT, names_raw TEXT NOT NULL, owner TEXT, permissions_raw INTEGER, prepositions_raw INTEGER,
    has_program INTEGER NOT NULL, source_path TEXT, code_hash TEXT, line_count INTEGER,
    UNIQUE (object_id, verb_index)
  ) STRICT;
  CREATE TABLE verb_aliases (
    verb_id TEXT REFERENCES verbs NOT NULL, alias TEXT COLLATE NOCASE NOT NULL
  ) STRICT;
  CREATE TABLE verb_sources (verb_id TEXT PRIMARY KEY REFERENCES verbs, source TEXT NOT NULL) STRICT;
  -- An object can define the same property name in multiple slots.
  CREATE TABLE properties (
    id TEXT NOT NULL, object_id TEXT REFERENCES objects NOT NULL,
    name TEXT COLLATE NOCASE NOT NULL, definition_index INTEGER NOT NULL,
    PRIMARY KEY (object_id, definition_index)
  ) STRICT, WITHOUT ROWID;

  -- Nested calls can share a start position. Never make the coordinates a unique key.
  CREATE TABLE sites (
    id INTEGER PRIMARY KEY, source_verb_id TEXT REFERENCES verbs NOT NULL, line INTEGER NOT NULL,
    col INTEGER NOT NULL, kind TEXT NOT NULL, name TEXT COLLATE NOCASE, expression TEXT,
    receiver_kind TEXT, receiver_raw TEXT, access_kind TEXT, arguments_text TEXT, context TEXT
  ) STRICT;
  CREATE TABLE call_edges (
    source_verb_id TEXT REFERENCES verbs NOT NULL, line INTEGER NOT NULL, col INTEGER NOT NULL,
    selector TEXT COLLATE NOCASE NOT NULL, receiver_raw TEXT, receiver_object TEXT NOT NULL,
    target_verb_id TEXT REFERENCES verbs NOT NULL, defined_on TEXT NOT NULL,
    inheritance_depth INTEGER NOT NULL, inheritance_path TEXT NOT NULL,
    resolution_kind TEXT NOT NULL, confidence TEXT NOT NULL
  ) STRICT;
  CREATE TABLE property_edges (
    source_verb_id TEXT REFERENCES verbs NOT NULL, line INTEGER NOT NULL, col INTEGER NOT NULL,
    property TEXT COLLATE NOCASE NOT NULL, access_kind TEXT NOT NULL, receiver_raw TEXT,
    receiver_object TEXT NOT NULL, property_id TEXT NOT NULL, defined_on TEXT NOT NULL, definition_index INTEGER,
    inheritance_depth INTEGER, inheritance_path TEXT, resolution_kind TEXT NOT NULL, confidence TEXT NOT NULL
  ) STRICT;
  CREATE TABLE object_edges (
    source_verb_id TEXT REFERENCES verbs NOT NULL, line INTEGER NOT NULL, col INTEGER NOT NULL,
    reference TEXT COLLATE NOCASE NOT NULL, target_object TEXT NOT NULL, context TEXT NOT NULL,
    resolution_kind TEXT NOT NULL, confidence TEXT
  ) STRICT;
  CREATE TABLE evidence (
    source_verb_id TEXT REFERENCES verbs NOT NULL, line INTEGER NOT NULL, col INTEGER NOT NULL,
    kind TEXT NOT NULL, name TEXT COLLATE NOCASE, reason TEXT, detail TEXT NOT NULL
  ) STRICT;
`;

// Build secondary indexes once after streaming the rows.
export const indexes = `
  CREATE INDEX parents_by_parent ON parents(parent_id);
  CREATE INDEX core_by_symbol ON core_candidates(symbol);
  CREATE INDEX core_by_object ON core_candidates(target_object);
  CREATE INDEX aliases_by_name ON verb_aliases(alias);
  CREATE INDEX aliases_by_verb ON verb_aliases(verb_id);
  CREATE INDEX properties_by_object ON properties(object_id, name);
  CREATE INDEX properties_by_id ON properties(id);
  CREATE INDEX properties_by_name ON properties(name);
  CREATE INDEX sites_by_name ON sites(name, kind, access_kind);
  CREATE INDEX sites_by_source ON sites(source_verb_id, line, col);
  CREATE INDEX calls_by_target ON call_edges(target_verb_id, source_verb_id, line, col);
  CREATE INDEX calls_by_source ON call_edges(source_verb_id, line, col, target_verb_id);
  CREATE INDEX calls_by_receiver ON call_edges(receiver_object, selector);
  CREATE INDEX accesses_by_property ON property_edges(property, access_kind);
  CREATE INDEX accesses_by_definition ON property_edges(property_id, access_kind);
  CREATE INDEX accesses_by_source ON property_edges(source_verb_id, line, col);
  CREATE INDEX accesses_by_receiver ON property_edges(receiver_object, property);
  CREATE INDEX refs_by_object ON object_edges(target_object);
  CREATE INDEX refs_by_reference ON object_edges(reference);
  CREATE INDEX refs_by_source ON object_edges(source_verb_id, line, col);
  CREATE INDEX evidence_by_source ON evidence(source_verb_id, line, col);
  CREATE INDEX evidence_by_kind ON evidence(kind, name);
  ANALYZE;
`;
