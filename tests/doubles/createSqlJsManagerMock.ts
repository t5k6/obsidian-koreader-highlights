import type { Database } from "sql.js";
import { err } from "src/lib/core/result";
import type { SqlJsManager } from "src/services/SqlJsManager";
import { vi } from "vitest";
import { mock } from "vitest-mock-extended";

export type MockSqlJsManager = ReturnType<typeof createSqlJsManagerMockImpl>;

function createSqlJsManagerMockImpl() {
  const mockManager = mock<SqlJsManager>();

  mockManager.openDatabase.mockResolvedValue(
    err({
      kind: "DbOpenFailed",
      path: "mock.db",
      cause: new Error("Mock Failure"),
    }),
  );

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
  mockManager.createInMemoryDatabase.mockResolvedValue(mockDb);

  mockManager.persistDatabase.mockResolvedValue(
    err({
      kind: "DbPersistFailed",
      path: "mock.db",
      cause: new Error("Mock persist not implemented"),
    }),
  );
  mockManager.closeDatabase.mockImplementation((_path: string) => {});
  mockManager.applySchema.mockImplementation((_db: Database, _ddl: string) => {});
  mockManager.setDirty.mockImplementation((_path: string, _dirty: boolean) => {});

  return mockManager;
}

export function createSqlJsManagerMock(): MockSqlJsManager {
  return createSqlJsManagerMockImpl();
}
