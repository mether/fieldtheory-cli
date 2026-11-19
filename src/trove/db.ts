import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Trove's own store. Kept apart from bookmarks.db (sql.js, whole-file writes) so that
// ratings never share a file with a writer that can drop rows.

export function troveDbPath(): string {
  return process.env.TROVE_DB ?? path.join(os.homedir(), '.fieldtheory', 'trove', 'trove.db');
}

const MIGRATIONS: string[] = [
  `
  CREATE TABLE items (
    id INTEGER PRIMARY KEY,
    source TEXT NOT NULL,
    source_id TEXT NOT NULL,
    url TEXT,
    author TEXT,
    text TEXT NOT NULL DEFAULT '',
    quoted_text TEXT NOT NULL DEFAULT '',
    posted_at TEXT,
    first_seen_at TEXT,
    media_count INTEGER NOT NULL DEFAULT 0,
    imported_at TEXT NOT NULL,
    UNIQUE (source, source_id)
  );

  CREATE TABLE resources (
    id INTEGER PRIMARY KEY,
    key TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL,
    url TEXT NOT NULL,
    name TEXT NOT NULL,
    facts_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL
  );

  CREATE TABLE item_resources (
    item_id INTEGER NOT NULL REFERENCES items(id),
    resource_id INTEGER NOT NULL REFERENCES resources(id),
    url TEXT NOT NULL,
    via TEXT NOT NULL,
    PRIMARY KEY (item_id, resource_id)
  );
  CREATE INDEX item_resources_resource ON item_resources(resource_id);

  CREATE TABLE resource_shelves (
    resource_id INTEGER NOT NULL REFERENCES resources(id),
    shelf TEXT NOT NULL,
    subkind TEXT,
    evidence TEXT NOT NULL,
    PRIMARY KEY (resource_id, shelf)
  );

  -- Every opinion, Mack's or imported, as an event. The latest event per target and kind wins;
  -- nothing is ever edited, so the history of a rating is never lost.
  CREATE TABLE judgements (
    id INTEGER PRIMARY KEY,
    target_kind TEXT NOT NULL CHECK (target_kind IN ('resource', 'item', 'media')),
    target_key TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('verdict', 'good_bit', 'note', 'label')),
    value TEXT NOT NULL,
    note TEXT,
    source TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX judgements_target ON judgements(target_kind, target_key);
  CREATE UNIQUE INDEX judgements_imported_once
    ON judgements(source, target_kind, target_key, kind, value) WHERE source <> 'mack';
  CREATE TRIGGER judgements_no_update BEFORE UPDATE ON judgements
    BEGIN SELECT RAISE(ABORT, 'judgements are append-only'); END;
  CREATE TRIGGER judgements_no_delete BEFORE DELETE ON judgements
    BEGIN SELECT RAISE(ABORT, 'judgements are append-only'); END;

  CREATE VIRTUAL TABLE items_fts USING fts5(text, quoted_text, author, content='items', content_rowid='id');
  CREATE TRIGGER items_fts_insert AFTER INSERT ON items BEGIN
    INSERT INTO items_fts(rowid, text, quoted_text, author) VALUES (new.id, new.text, new.quoted_text, new.author);
  END;
  CREATE TRIGGER items_fts_update AFTER UPDATE ON items BEGIN
    INSERT INTO items_fts(items_fts, rowid, text, quoted_text, author) VALUES ('delete', old.id, old.text, old.quoted_text, old.author);
    INSERT INTO items_fts(rowid, text, quoted_text, author) VALUES (new.id, new.text, new.quoted_text, new.author);
  END;
  `,
  // 2: the component map. Rows are replaced on each catalog refresh; judgements about a component
  // point at "<resource key>/<name>", never at the row id.
  `
  CREATE TABLE components (
    id INTEGER PRIMARY KEY,
    resource_id INTEGER NOT NULL REFERENCES resources(id),
    name TEXT NOT NULL,
    type TEXT NOT NULL,
    title TEXT,
    description TEXT,
    kind TEXT,
    kind_group TEXT,
    categories_json TEXT NOT NULL DEFAULT '[]',
    dependencies_json TEXT NOT NULL DEFAULT '[]',
    item_url TEXT,
    is_pro INTEGER NOT NULL DEFAULT 0,
    fetched_at TEXT NOT NULL,
    UNIQUE (resource_id, name)
  );
  CREATE INDEX components_kind ON components(kind);
  CREATE VIRTUAL TABLE components_fts USING fts5(name, title, description, content='components', content_rowid='id');
  CREATE TRIGGER components_fts_insert AFTER INSERT ON components BEGIN
    INSERT INTO components_fts(rowid, name, title, description) VALUES (new.id, new.name, new.title, new.description);
  END;
  CREATE TRIGGER components_fts_delete AFTER DELETE ON components BEGIN
    INSERT INTO components_fts(components_fts, rowid, name, title, description) VALUES ('delete', old.id, old.name, old.title, old.description);
  END;
  `,
  // 3: search. Word forms ("token" finds "tokens"), joined words ("dead simple sites" finds
  // deadsimplesites.com) and one text vector per save. A vector is stale when its text_hash differs.
  // X article bodies are fetched later (the post text is only the article link); a fetch that finds
  // no article still sets article_fetched_at, so it is not retried.
  `
  ALTER TABLE items ADD COLUMN article_text TEXT NOT NULL DEFAULT '';
  ALTER TABLE items ADD COLUMN article_fetched_at TEXT;
  CREATE VIRTUAL TABLE items_words USING fts5(text, quoted_text, article_text, author, content='items', content_rowid='id', tokenize='porter unicode61');
  CREATE VIRTUAL TABLE items_joined USING fts5(text, quoted_text, article_text, content='items', content_rowid='id', tokenize='trigram');
  INSERT INTO items_words(items_words) VALUES ('rebuild');
  INSERT INTO items_joined(items_joined) VALUES ('rebuild');
  CREATE TRIGGER items_search_insert AFTER INSERT ON items BEGIN
    INSERT INTO items_words(rowid, text, quoted_text, article_text, author) VALUES (new.id, new.text, new.quoted_text, new.article_text, new.author);
    INSERT INTO items_joined(rowid, text, quoted_text, article_text) VALUES (new.id, new.text, new.quoted_text, new.article_text);
  END;
  CREATE TRIGGER items_search_update AFTER UPDATE ON items BEGIN
    INSERT INTO items_words(items_words, rowid, text, quoted_text, article_text, author) VALUES ('delete', old.id, old.text, old.quoted_text, old.article_text, old.author);
    INSERT INTO items_words(rowid, text, quoted_text, article_text, author) VALUES (new.id, new.text, new.quoted_text, new.article_text, new.author);
    INSERT INTO items_joined(items_joined, rowid, text, quoted_text, article_text) VALUES ('delete', old.id, old.text, old.quoted_text, old.article_text);
    INSERT INTO items_joined(rowid, text, quoted_text, article_text) VALUES (new.id, new.text, new.quoted_text, new.article_text);
  END;

  CREATE TABLE item_vectors (
    item_id INTEGER PRIMARY KEY REFERENCES items(id),
    model TEXT NOT NULL,
    text_hash TEXT NOT NULL,
    vector BLOB NOT NULL
  );
  `,
  // 4: suggested flags. A model suggests; only Mack's decision becomes a judgement. One row per save
  // and kind, so a rejected suggestion is never made again. suggestion_checks records every save a
  // method has judged, flagged or not, so each run sends only saves it has not seen. For stale, the
  // basis is the newer saves it was shown: when a closer newer save arrives, the old save is judged again.
  `
  CREATE TABLE suggestions (
    id INTEGER PRIMARY KEY,
    target_key TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('stale', 'slop')),
    reason TEXT NOT NULL,
    replaced_by TEXT,
    method TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'confirmed', 'rejected')),
    created_at TEXT NOT NULL,
    decided_at TEXT,
    UNIQUE (target_key, kind)
  );
  CREATE TABLE suggestion_checks (
    target_key TEXT NOT NULL,
    kind TEXT NOT NULL,
    method TEXT NOT NULL,
    basis TEXT NOT NULL DEFAULT '',
    checked_at TEXT NOT NULL,
    PRIMARY KEY (target_key, kind, method, basis)
  );
  `,
];

export const SCHEMA_VERSION = MIGRATIONS.length;

export function openTroveDb(filePath: string = troveDbPath()): DatabaseSync {
  if (filePath !== ':memory:') fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(filePath);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  migrate(db);
  return db;
}

function migrate(db: DatabaseSync): void {
  const row = db.prepare('PRAGMA user_version').get() as { user_version: number };
  for (let version = row.user_version; version < MIGRATIONS.length; version += 1) {
    db.exec('BEGIN');
    try {
      db.exec(MIGRATIONS[version]);
      db.exec(`PRAGMA user_version = ${version + 1}`);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
}
