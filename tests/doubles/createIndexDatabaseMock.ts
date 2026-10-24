import type { Database } from "sql.js";
import type { ConcurrentDatabase } from "src/lib/concurrency";
import type { IndexDatabase } from "src/services/vault/index/IndexDatabase";
import { vi } from "vitest";
import { type MockProxy, mock } from "vitest-mock-extended";

export type MockIndexDatabase = MockProxy<IndexDatabase> & {
  __setState(state: "persistent" | "in_memory" | "unavailable"): void;
  __getMockDb(): Database;
  __setConcurrentDatabase(db: ConcurrentDatabase): void;
};

export function createIndexDatabaseMock(): MockIndexDatabase {
  type DbState = "persistent" | "in_memory" | "unavailable";
  let state: DbState = "persistent";
  let concurrentDb: ConcurrentDatabase;

  const mockDb = {
    run: vi.fn(),
    exec: vi.fn(() => []),
    close: vi.fn(),
    prepare: vi.fn(() => ({
      bind: vi.fn(),
      step: vi.fn(() => false),
      getAsObject: vi.fn(() => ({})),
      free: vi.fn(),
    })),
    getRowsModified: vi.fn(() => 1),
  } as unknown as Database;

  // Use mockDeep for nested properties if needed, but mock is often sufficient
  const indexDbMock = mock<IndexDatabase>();

  // Default implementations
  indexDbMock.whenReady.mockResolvedValue(undefined);
  indexDbMock.whenFullyReady.mockResolvedValue(undefined);
  indexDbMock.getState.mockImplementation(() => state);
  indexDbMock.isReady.mockReturnValue(true);
  indexDbMock.isRebuilding.mockReturnValue(false);
  // Production flush() is a no-op for non-persistent state; mirror that so
  // callers (IndexCoordinator.flushIndex, dispose) get a valid Result instead
  // of undefined (which crashes isErr checks).
  indexDbMock.flush.mockResolvedValue({ ok: true, value: undefined });

  // Setup ConcurrentDatabase to use our mockDb
  concurrentDb = {
    execute: vi.fn(async (cb) => cb(mockDb)),
    writeTx: vi.fn(async (cb) => cb(mockDb)),
  } as any;
  indexDbMock.getConcurrent.mockReturnValue(concurrentDb);

  // Add test helper methods by casting to 'any'
  (indexDbMock as any).__setState = (s: DbState) => {
    state = s;
  };
  (indexDbMock as any).__getMockDb = () => mockDb;
  (indexDbMock as any).__setConcurrentDatabase = (db: ConcurrentDatabase) => {
    concurrentDb = db;
    indexDbMock.getConcurrent.mockReturnValue(concurrentDb);
  };

  return indexDbMock as MockIndexDatabase;
}
