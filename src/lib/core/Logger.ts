/**
 * Minimal logger interface for the Functional Core.
 *
 * `lib/` modules depend on this interface rather than on the concrete
 * {@link LoggingService} from `services/`, preserving layer isolation.
 *
 * The concrete service (e.g. {@link LoggingService}) creates scoped child
 * loggers via its own mechanism and passes them to `lib/` consumers.
 */
export interface Logger {
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
  debug(...args: unknown[]): void;
}

/** A no-op logger for use when no logging is desired. */
export const NoOpLogger: Logger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
};
