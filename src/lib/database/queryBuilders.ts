import type { Database, Statement } from "sql.js";
import { z } from "zod";

type SqlValue = string | number | null | Uint8Array;

// SQL used by BookRepository
export const SQL_BOOK = {
  UPSERT_BOOK: `
    INSERT INTO book(key,id,title,authors) VALUES(?,?,?,?)
    ON CONFLICT(key) DO UPDATE SET
      id=COALESCE(excluded.id, book.id),
      title=excluded.title,
      authors=excluded.authors
  `,
  INSERT_BOOK_IF_NOT_EXISTS: `INSERT OR IGNORE INTO book(key) VALUES (?)`,
  UPSERT_INSTANCE: `
    INSERT INTO book_instances(book_key, vault_path) VALUES(?,?)
    ON CONFLICT(vault_path) DO UPDATE SET book_key = excluded.book_key
  `,
  DELETE_INSTANCE_BY_PATH: `DELETE FROM book_instances WHERE vault_path = ?`,
  SELECT_BOOK_KEY_BY_PATH: `SELECT book_key FROM book_instances WHERE vault_path = ?`,
  SELECT_PATHS_BY_BOOK_KEY: `SELECT vault_path FROM book_instances WHERE book_key = ?`,
  RENAME_FOLDER: `
    UPDATE book_instances
    SET vault_path = REPLACE(vault_path, ?, ?)
    WHERE vault_path LIKE ?`,
  RENAME_FILE: `UPDATE book_instances SET vault_path = ? WHERE vault_path = ?`,
};

// SQL used by ImportSourceRepository
export const SQL_SOURCE = {
  GET_BY_PATH: `
    SELECT source_path,last_processed_mtime,last_processed_size,newest_annotation_ts,last_success_ts,last_error,book_key,md5
    FROM import_source WHERE source_path = ?`,
  UPSERT_SUCCESS: `
    INSERT INTO import_source(source_path,last_processed_mtime,last_processed_size,newest_annotation_ts,last_success_ts,last_error,book_key,md5)
    VALUES(?,?,?,?,?,?,?,?)
    ON CONFLICT(source_path) DO UPDATE SET
      last_processed_mtime=excluded.last_processed_mtime,
      last_processed_size=excluded.last_processed_size,
      newest_annotation_ts=excluded.newest_annotation_ts,
      last_success_ts=excluded.last_success_ts,
      last_error=NULL,
      book_key=COALESCE(excluded.book_key, import_source.book_key),
      md5=COALESCE(excluded.md5, import_source.md5)
  `,
  UPSERT_FAILURE: `
    INSERT INTO import_source(source_path,last_processed_mtime,last_processed_size,last_error)
    VALUES(?,?,?,?)
    ON CONFLICT(source_path) DO UPDATE SET last_error = excluded.last_error, last_success_ts = NULL
  `,
  DELETE_BY_PATH: `DELETE FROM import_source WHERE source_path = ?`,
  CLEAR_ALL: `DELETE FROM import_source`,
  LATEST_SOURCE_FOR_BOOK: `
    SELECT source_path
    FROM import_source
    WHERE book_key = ? AND source_path IS NOT NULL
    ORDER BY COALESCE(newest_annotation_ts, '') DESC,
             COALESCE(last_success_ts, 0) DESC,
             COALESCE(last_processed_mtime, 0) DESC
    LIMIT 1`,
  UPSERT_SOURCE_IDENTIFIER: `
    INSERT INTO source_identifier(source_path,scheme,value) VALUES(?,?,?)
    ON CONFLICT(source_path,scheme,value) DO NOTHING
  `,
  DELETE_SOURCE_IDENTIFIERS: `DELETE FROM source_identifier WHERE source_path = ?`,
  SELECT_SOURCES_BY_IDENTIFIER: `
    SELECT DISTINCT s.source_path, s.book_key
    FROM source_identifier i
    JOIN import_source s ON s.source_path = i.source_path
    WHERE i.scheme = ? AND i.value = ?
  `,
};

// Define parameter types for each SQL query
type UpsertBookParams = [string, number | null, string, string];
type InsertBookIfNotExistsParams = [string];
type UpsertInstanceParams = [string, string];
type DeleteInstanceByPathParams = [string];
type SelectBookKeyByPathParams = [string];
type SelectPathsByBookKeyParams = [string];
type RenameFolderParams = [string, string, string];
type RenameFileParams = [string, string];
type GetImportSourceByPathParams = [string];
type UpsertImportSourceSuccessParams = [
  string,
  number,
  number,
  string | null,
  number,
  null,
  string | null,
  string | null,
];
type UpsertImportSourceFailureParams = [string, number, number, string];
type DeleteImportSourceByPathParams = [string];
type ClearAllImportSourcesParams = [];
type LatestSourceForBookParams = [string];
type UpsertSourceIdentifierParams = [string, string, string];
type DeleteSourceIdentifiersParams = [string];
type SelectSourcesByIdentifierParams = [string, string];

// Type-safe query builders
export const QueryBuilders = {
  selectBookKeyByPath: (vaultPath: string) => ({
    sql: SQL_BOOK.SELECT_BOOK_KEY_BY_PATH,
    params: [vaultPath] as SelectBookKeyByPathParams,
  }),

  upsertBook: (key: string, id: number | null, title: string, authors: string) => ({
    sql: SQL_BOOK.UPSERT_BOOK,
    params: [key, id, title, authors] as UpsertBookParams,
  }),

  selectPathsByBookKey: (bookKey: string) => ({
    sql: SQL_BOOK.SELECT_PATHS_BY_BOOK_KEY,
    params: [bookKey] as SelectPathsByBookKeyParams,
  }),

  upsertInstance: (bookKey: string, vaultPath: string) => ({
    sql: SQL_BOOK.UPSERT_INSTANCE,
    params: [bookKey, vaultPath] as UpsertInstanceParams,
  }),

  insertBookIfNotExists: (key: string) => ({
    sql: SQL_BOOK.INSERT_BOOK_IF_NOT_EXISTS,
    params: [key] as InsertBookIfNotExistsParams,
  }),

  deleteInstanceByPath: (vaultPath: string) => ({
    sql: SQL_BOOK.DELETE_INSTANCE_BY_PATH,
    params: [vaultPath] as DeleteInstanceByPathParams,
  }),

  renameFolder: (oldPath: string, newPath: string, likePattern: string) => ({
    sql: SQL_BOOK.RENAME_FOLDER,
    params: [oldPath, newPath, likePattern] as RenameFolderParams,
  }),

  renameFile: (newPath: string, oldPath: string) => ({
    sql: SQL_BOOK.RENAME_FILE,
    params: [newPath, oldPath] as RenameFileParams,
  }),

  getImportSourceByPath: (sourcePath: string) => ({
    sql: SQL_SOURCE.GET_BY_PATH,
    params: [sourcePath] as GetImportSourceByPathParams,
  }),

  upsertImportSourceSuccess: (
    sourcePath: string,
    mtime: number,
    size: number,
    newestAnnotationTs: string | null,
    lastSuccessTs: number,
    bookKey: string | null,
    md5: string | null,
  ) => ({
    sql: SQL_SOURCE.UPSERT_SUCCESS,
    params: [
      sourcePath,
      mtime,
      size,
      newestAnnotationTs,
      lastSuccessTs,
      null,
      bookKey,
      md5,
    ] as UpsertImportSourceSuccessParams,
  }),

  upsertImportSourceFailure: (sourcePath: string, mtime: number, size: number, error: string) => ({
    sql: SQL_SOURCE.UPSERT_FAILURE,
    params: [sourcePath, mtime, size, error] as UpsertImportSourceFailureParams,
  }),

  deleteImportSourceByPath: (sourcePath: string) => ({
    sql: SQL_SOURCE.DELETE_BY_PATH,
    params: [sourcePath] as DeleteImportSourceByPathParams,
  }),

  clearAllImportSources: () => ({
    sql: SQL_SOURCE.CLEAR_ALL,
    params: [] as ClearAllImportSourcesParams,
  }),

  latestSourceForBook: (bookKey: string) => ({
    sql: SQL_SOURCE.LATEST_SOURCE_FOR_BOOK,
    params: [bookKey] as LatestSourceForBookParams,
  }),

  upsertSourceIdentifier: (sourcePath: string, scheme: string, value: string) => ({
    sql: SQL_SOURCE.UPSERT_SOURCE_IDENTIFIER,
    params: [sourcePath, scheme, value] as UpsertSourceIdentifierParams,
  }),

  deleteSourceIdentifiers: (sourcePath: string) => ({
    sql: SQL_SOURCE.DELETE_SOURCE_IDENTIFIERS,
    params: [sourcePath] as DeleteSourceIdentifiersParams,
  }),

  selectSourcesByIdentifier: (scheme: string, value: string) => ({
    sql: SQL_SOURCE.SELECT_SOURCES_BY_IDENTIFIER,
    params: [scheme, value] as SelectSourcesByIdentifierParams,
  }),
} as const;

/**
 * Executes a write query (INSERT, UPDATE, DELETE) with type-safe parameters.
 */
export function executeWrite(
  db: Database,
  query: { sql: string; params: readonly unknown[] },
): void {
  const stmt = db.prepare(query.sql);
  try {
    stmt.bind([...query.params] as SqlValue[]);
    stmt.step();
  } finally {
    stmt.free();
  }
}

// Type-safe statement executor
export function executeTyped<T>(
  db: Database,
  query: { sql: string; params: readonly unknown[] },
  mapper: (row: Record<string, unknown>) => T,
): T[] {
  const stmt: Statement = db.prepare(query.sql);
  const results: T[] = [];
  try {
    stmt.bind([...query.params] as SqlValue[]);
    while (stmt.step()) {
      results.push(mapper(stmt.getAsObject()));
    }
    return results;
  } finally {
    stmt.free();
  }
}

// Robust schema with fallbacks for data resilience
const ImportSourceRowSchema = z.object({
  source_path: z.coerce.string(),
  last_processed_mtime: z.coerce.number().catch(0),
  last_processed_size: z.coerce.number().catch(0),
  newest_annotation_ts: z.string().nullable().catch(null),
  last_success_ts: z.coerce.number().nullable().catch(null),
  last_error: z.string().nullable().catch(null),
  book_key: z.string().nullable().catch(null),
  md5: z.string().nullable().catch(null),
});

// Row mappers
export const RowMappers = {
  bookKey: (row: Record<string, unknown>) => row.book_key as string,

  vaultPath: (row: Record<string, unknown>) => row.vault_path as string,

  sourcePath: (row: Record<string, unknown>) => row.source_path as string,

  sourceBookKey: (row: Record<string, unknown>) => ({
    source_path: row.source_path as string,
    book_key: (row.book_key ?? null) as string | null,
  }),

  importSource: (row: Record<string, unknown>) => {
    return ImportSourceRowSchema.parse(row);
  },
} as const;
