import type { LoggingService } from "src/services/LoggingService";
import { vi } from "vitest";
import { mock } from "vitest-mock-extended";

export type MockLoggingService = ReturnType<typeof createLoggerMock>;

export function createLoggerMock() {
  const logger = mock<LoggingService>();
  const scopedLogger = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  };
  logger.scoped.mockReturnValue(scopedLogger);
  return logger;
}
