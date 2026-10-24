import type { Database } from "sql.js";
import { formatError } from "src/lib/errors/types";

export {
  executeTyped,
  executeWrite,
  QueryBuilders,
  RowMappers,
  SQL_BOOK,
  SQL_SOURCE,
} from "src/lib/database/queryBuilders";

// Ordered migrations array - single source of truth for schema evolution
export const MIGRATIONS: { version: number; sql: string }[] = [
  // v1 boot (legacy schema)
  {
    version: 1,
    sql: `
    CREATE TABLE IF NOT EXISTS book(
      key        TEXT PRIMARY KEY,
      id         INTEGER,
      title      TEXT NOT NULL,
      authors    TEXT,
      vault_path TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_book_path ON book(vault_path);
  `,
  },
  // v2 import_source table
  {
    version: 2,
    sql: `
    CREATE TABLE IF NOT EXISTS import_source(
      source_path TEXT PRIMARY KEY,
      last_processed_mtime INTEGER NOT NULL,
      last_processed_size INTEGER NOT NULL,
      newest_annotation_ts TEXT,
      last_success_ts INTEGER,
      last_error TEXT,
      book_key TEXT,
      md5 TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_import_source_book_key ON import_source(book_key);
    CREATE INDEX IF NOT EXISTS idx_import_source_md5 ON import_source(md5);
  `,
  },
  // v3 split instances + GC trigger
  {
    version: 3,
    sql: `
    CREATE TABLE IF NOT EXISTS book_new(
      key        TEXT PRIMARY KEY,
      id         INTEGER,
      title      TEXT NOT NULL,
      authors    TEXT
    );
    CREATE TABLE IF NOT EXISTS book_instances(
      book_key   TEXT NOT NULL REFERENCES book_new(key) ON DELETE CASCADE,
      vault_path TEXT NOT NULL,
      PRIMARY KEY (book_key, vault_path)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS uniq_book_instance_path ON book_instances(vault_path);
    CREATE INDEX IF NOT EXISTS idx_instances_book_key ON book_instances(book_key);
    INSERT OR IGNORE INTO book_new(key,id,title,authors) SELECT key,id,title,authors FROM book;
    -- if old 'book.vault_path' exists, backfill instances:
    -- (safe if column missing; ignore errors in migrateDb wrapper)
    INSERT OR IGNORE INTO book_instances(book_key, vault_path)
      SELECT key, vault_path FROM book WHERE vault_path IS NOT NULL;
    DROP INDEX IF EXISTS idx_book_path;
    DROP TABLE IF EXISTS book;
    ALTER TABLE book_new RENAME TO book;
    CREATE TRIGGER IF NOT EXISTS trg_gc_book AFTER DELETE ON book_instances
    BEGIN
      DELETE FROM book
      WHERE key = OLD.book_key
        AND NOT EXISTS (SELECT 1 FROM book_instances WHERE book_key = OLD.book_key);
    END;
  `,
  },
  // v4 strong identifiers per import source (plan A7).
  // Unreleased: table creation and ASIN-family canonicalization are combined
  // in one step. The public release (1c88692, v1.4.5) is at v3 and no build
  // ever shipped an intermediate split, so every DB upgrades v3 -> v4 once.
  // The rename statements are a no-op on fresh upgrades and self-heal any
  // sub-v4 DB holding alias rows; INSERT OR IGNORE + DELETE dedupes against
  // rows already stored under 'asin'.
  {
    version: 4,
    sql: `
    CREATE TABLE IF NOT EXISTS source_identifier(
      source_path TEXT NOT NULL REFERENCES import_source(source_path) ON DELETE CASCADE,
      scheme      TEXT NOT NULL,
      value       TEXT NOT NULL,
      PRIMARY KEY (source_path, scheme, value)
    );
    CREATE INDEX IF NOT EXISTS idx_source_identifier_lookup ON source_identifier(scheme, value);
    INSERT OR IGNORE INTO source_identifier(source_path, scheme, value)
      SELECT source_path, 'asin', value FROM source_identifier
      WHERE scheme IN ('mobi-asin', 'amazon');
    DELETE FROM source_identifier WHERE scheme IN ('mobi-asin', 'amazon');
  `,
  },
];

// Derive DDL from migrations - ensures no drift between DDL and migrations
export const CURRENT_DB_VERSION = MIGRATIONS[MIGRATIONS.length - 1].version;
export const DDL = MIGRATIONS.map((m) => m.sql).join("\n");

function tableExists(db: Database, tableName: string): boolean {
  try {
    const stmt = db.prepare('SELECT 1 FROM sqlite_master WHERE type="table" AND name=?');
    try {
      stmt.bind([tableName]);
      const exists = stmt.step();
      return exists;
    } finally {
      stmt.free();
    }
  } catch {
    return false;
  }
}

function getUserVersion(db: Database): number {
  try {
    const res = db.exec("PRAGMA user_version");
    const v = res?.[0]?.values?.[0]?.[0];
    return typeof v === "number" ? v : 0;
  } catch {
    return 0;
  }
}

function setUserVersion(db: Database, v: number): void {
  db.run(`PRAGMA user_version = ${v};`);
}

// Minimal logger interface used for optional logging in migrateDb
type LoggerLike = {
  info: (message: string, ...args: unknown[]) => void;
  warn: (message: string, ...args: unknown[]) => void;
  error: (message: string, ...args: unknown[]) => void;
};

// Migration entrypoint - applies ordered migrations based on PRAGMA user_version
export function migrateDb(db: Database, log?: LoggerLike): void {
  const start = getUserVersion(db);

  // --- Remediation for databases incorrectly stamped >=2 but missing import_source ---
  if (start >= 2 && !tableExists(db, "import_source")) {
    try {
      log?.warn(
        "KOReader Importer: Detected corrupt index (missing import_source table). Attempting repair.",
      );
      db.run("BEGIN IMMEDIATE;");
      db.run(`
		      CREATE TABLE IF NOT EXISTS import_source(
		        source_path TEXT PRIMARY KEY,
		        last_processed_mtime INTEGER NOT NULL,
		        last_processed_size INTEGER NOT NULL,
		        newest_annotation_ts TEXT,
		        last_success_ts INTEGER,
		        last_error TEXT,
		        book_key TEXT,
		        md5 TEXT
		      );
		    `);
      db.run("CREATE INDEX IF NOT EXISTS idx_import_source_book_key ON import_source(book_key);");
      db.run("CREATE INDEX IF NOT EXISTS idx_import_source_md5 ON import_source(md5);");
      db.run("COMMIT;");
      log?.info("KOReader Importer: Index repair successful.");
    } catch (e) {
      db.run("ROLLBACK;");
      log?.error(
        "KOReader Importer: CRITICAL - Failed to repair the index database.",
        formatError(e),
      );
      throw e;
    }
  }

  // Apply migrations in order
  for (const m of MIGRATIONS) {
    const v = getUserVersion(db);
    if (v >= m.version) continue;

    // Always ensure pragmas for older DBs being upgraded
    if (m.version >= 1) {
      db.run("PRAGMA foreign_keys = ON;");
      try {
        db.run("PRAGMA journal_mode = WAL;");
      } catch {
        /* ignore in-memory */
      }
    }

    db.run("BEGIN IMMEDIATE;");
    try {
      db.exec(m.sql);
      setUserVersion(db, m.version);
      db.run("COMMIT;");
      log?.info?.(`Applied migration v${m.version}`);
    } catch (e) {
      db.run("ROLLBACK;");
      log?.error?.(`Migration to v${m.version} failed`, formatError(e));
      throw e;
    }
  }
}
