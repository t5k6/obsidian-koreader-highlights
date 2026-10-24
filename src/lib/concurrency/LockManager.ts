/* ------------------------------------------------------------------ */
/*                 Ordered, non-re-entrant key locking                */
/* ------------------------------------------------------------------ */

import type { Logger } from "src/lib/core/Logger";
import { KeyedQueue } from "./concurrency";
import type { LockKey } from "./LockKeys";
import { dedupeKeys, isLeafLock, lockRank, sortByRankThenKey } from "./LockKeys";

export type { LockKey } from "./LockKeys";

/** A reservation as handed out by {@link KeyedQueue.reserve}. */
interface Reservation {
  wait: Promise<void>;
  release: () => void;
}

/**
 * The explicit "I hold nothing" token. Every top-level acquisition passes it as
 * `parent`. `assertHolds` throws in dev, so it can never be used as a silent
 * "I hold nothing" from inside a `*Locked` method.
 */
export interface HeldLocks {
  readonly keys: readonly LockKey[];
  /** Dev-only assertion; a no-op when order assertions are disabled. */
  assertHolds(key: LockKey, what: string): void;
  has(key: LockKey): boolean;
}

export interface LockManagerOptions {
  /**
   * Emit a stall report when a waiter has been queued longer than this.
   * `0` = off. Default: {@link PRODUCTION_STALL_WARN_MS} in production builds,
   * `0` elsewhere (tests opt out by leaving it unset or passing `0`).
   */
  stallWarnMs?: number;
  /**
   * Receives stall reports; defaults to the injected `logger`, then to
   * `console.warn`. Tests inject a collector.
   */
  onStall?: (info: StallReport) => void;
  /** Enable order/leaf assertions. Default: true unless `NODE_ENV === "production"`. */
  assertOrder?: boolean;
  /**
   * Sink for stall reports that the caller did not handle via `onStall`.
   * Injected by `registerServices` from `LoggingService` so stalls reach the
   * debug log file; `lib/` must not import the concrete service.
   */
  logger?: Logger;
}

/**
 * Stall threshold for production builds, in ms.
 *
 * Order/leaf/ownership assertions are compiled out when `NODE_ENV ===
 * "production"`, so a re-entrant acquisition would otherwise hang with no
 * trace. A bounded timer per waiter keeps that failure debuggable.
 */
const PRODUCTION_STALL_WARN_MS = 5000;

export interface StallReport {
  waitingKey: LockKey;
  /** Keys held by the task that is waiting (its parent chain plus same-call reservations). */
  heldKeys: LockKey[];
  waitedMs: number;
  /** Call site captured at enqueue time (top stack frame outside LockManager). */
  origin: string;
}

/** Thrown when a nested acquisition violates the global lock order. */
export class LockOrderError extends Error {
  public readonly key: LockKey | undefined;

  constructor(message: string, key?: LockKey) {
    super(message);
    this.name = "LockOrderError";
    this.key = key;
  }
}

/** Thrown when a nested acquisition starts while a leaf lock (`ui:`, `dir:`) is held. */
export class LockLeafError extends Error {
  public readonly key: LockKey | undefined;

  constructor(message: string, key?: LockKey) {
    super(message);
    this.name = "LockLeafError";
    this.key = key;
  }
}

/** Thrown when a `*Locked` method receives a token that does not hold its key. */
export class LockOwnershipError extends Error {
  public readonly key: LockKey | undefined;

  constructor(message: string, key?: LockKey) {
    super(message);
    this.name = "LockOwnershipError";
    this.key = key;
  }
}

/**
 * Build-time default for assertions. `process.env.NODE_ENV` is replaced by
 * esbuild, so this is a constant in the bundled plugin (and `true` in tests).
 */
function defaultAssertionsEnabled(): boolean {
  return process.env.NODE_ENV !== "production";
}

/**
 * Build-time default for stall detection: off in tests and dev builds (where
 * assertions already catch the same bugs loudly), on in production builds.
 */
function defaultStallWarnMs(): number {
  return process.env.NODE_ENV === "production" ? PRODUCTION_STALL_WARN_MS : 0;
}

/**
 * Used when no `Logger` was injected, so a stall is never silently dropped in
 * a build that forgot to wire the diagnostics.
 */
const warnToConsole = (...args: unknown[]): void => {
  console.warn("[LockManager]", ...args);
};

const ConsoleStallLogger: Logger = {
  info: () => {},
  warn: warnToConsole,
  error: warnToConsole,
  debug: () => {},
};

function quote(key: string): string {
  return JSON.stringify(key);
}

function describeKeys(keys: readonly LockKey[]): string {
  return keys.length === 0 ? "nothing" : keys.map(quote).join(", ");
}

/**
 * Captures the first stack frame outside this module. Best effort: bundling and
 * source maps change file names, so the origin is diagnostic, never logic.
 */
function captureOrigin(): string {
  const stack = new Error("lock").stack;
  if (!stack) return "";
  for (const frame of stack.split("\n").slice(1)) {
    const trimmed = frame.trim();
    if (!trimmed) continue;
    if (trimmed.includes("LockManager")) continue;
    return trimmed;
  }
  return "";
}

class HeldLocksToken implements HeldLocks {
  public readonly keys: readonly LockKey[];
  private readonly enabled: boolean;

  constructor(keys: readonly LockKey[], enabled: boolean) {
    this.keys = keys;
    this.enabled = enabled;
  }

  public has(key: LockKey): boolean {
    return this.keys.includes(key);
  }

  public assertHolds(key: LockKey, what: string): void {
    if (!this.enabled) return;
    if (this.has(key)) return;
    throw new LockOwnershipError(
      `${what} requires lock ${quote(key)}, but the supplied HeldLocks holds ${describeKeys(
        this.keys,
      )}.`,
      key,
    );
  }
}

export const EMPTY_HELD: HeldLocks = new HeldLocksToken([], defaultAssertionsEnabled());

/**
 * One queue, one total order. All multi-key acquisition goes through
 * {@link withKeys}, which reserves every key synchronously in
 * `(rank, key)` order before awaiting any of them.
 *
 * Not re-entrant: acquiring a key that is already in `parent.keys` deadlocks
 * (and throws in dev).
 */
export class LockManager {
  private readonly queue = new KeyedQueue();
  private readonly stallWarnMs: number;
  private readonly onStall: ((info: StallReport) => void) | undefined;
  private readonly log: Logger;
  private readonly assertionsEnabled: boolean;

  constructor(opts: LockManagerOptions = {}) {
    this.stallWarnMs = opts.stallWarnMs ?? defaultStallWarnMs();
    this.onStall = opts.onStall;
    this.log = opts.logger ?? ConsoleStallLogger;
    this.assertionsEnabled = opts.assertOrder ?? defaultAssertionsEnabled();
  }

  /**
   * Acquires all `keys` (deduplicated, sorted by rank then key) and runs
   * `task` with a cumulative token: `parent.keys ∪ keys`.
   *
   * `parent` is required so that forgetting to forward a token is a type error.
   * Top-level callers pass {@link EMPTY_HELD}.
   */
  public async withKeys<T>(
    keys: readonly LockKey[],
    task: (held: HeldLocks) => Promise<T>,
    parent: HeldLocks,
  ): Promise<T> {
    const sorted = sortByRankThenKey(dedupeKeys(keys));
    if (sorted.length === 0) return task(parent);

    // Dev-only: throws on out-of-order, leaf, or already-held keys.
    if (this.assertionsEnabled) this.assertAcquisitionOrder(parent, sorted);

    // Phase 1: reserve every key synchronously, in canonical order. No `await`
    // between reservations, so no competing task can slip in between our keys.
    const gates: Reservation[] = [];
    for (let i = 0; i < sorted.length; i++) {
      gates.push(this.reserveKey(sorted[i], parent, sorted.slice(0, i)));
    }

    // Phase 2: wait for all reservations. `wait` never rejects, so a prior
    // holder's failure cannot strand the reservations made above.
    await Promise.all(gates.map((gate) => gate.wait));

    const held = new HeldLocksToken(
      sortByRankThenKey(dedupeKeys([...parent.keys, ...sorted])),
      this.assertionsEnabled,
    );

    try {
      return await task(held);
    } finally {
      // Release in reverse order; `release` is idempotent and never throws.
      for (let i = gates.length - 1; i >= 0; i--) gates[i].release();
    }
  }

  /** Single-key convenience wrapper around {@link withKeys}. */
  public withKey<T>(
    key: LockKey,
    task: (held: HeldLocks) => Promise<T>,
    parent: HeldLocks,
  ): Promise<T> {
    return this.withKeys([key], task, parent);
  }

  /**
   * Leak/diagnostic snapshot of every key with an active holder or waiter.
   * Never call from production code.
   */
  public inspect(): { keys: LockKey[] } {
    // Every key in the queue was validated by `withKeys` before insertion.
    const keys = this.queue._getActiveKeys() as LockKey[];
    return { keys: sortByRankThenKey(keys) };
  }

  private reserveKey(
    key: LockKey,
    parent: HeldLocks,
    alreadyReserved: readonly LockKey[],
  ): Reservation {
    // Detection costs a timer plus a stack capture per waiter, and the detector
    // is armed by default in production builds. An uncontended reservation
    // settles in one microtask, so a stall there is impossible: check occupancy
    // before reserving and skip the instrumentation for it.
    const mayStall = this.stallWarnMs > 0 && this.queue._isOccupied(key);
    const gate = this.queue.reserve(key);
    if (!mayStall) return gate;

    const startedAt = Date.now();
    const origin = captureOrigin();
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      this.emitStall({
        waitingKey: key,
        heldKeys: sortByRankThenKey(dedupeKeys([...parent.keys, ...alreadyReserved])),
        waitedMs: Date.now() - startedAt,
        origin,
      });
    }, this.stallWarnMs);

    void gate.wait.then(() => {
      settled = true;
      clearTimeout(timer);
    });

    return gate;
  }

  private emitStall(info: StallReport): void {
    try {
      if (this.onStall) {
        this.onStall(info);
        return;
      }
      const held = info.heldKeys.length > 0 ? info.heldKeys.join(", ") : "nothing";
      // `heldKeys` belongs to the waiting task, so a re-entrant hang is visible
      // as the waiting key appearing in that list.
      this.log.warn(
        `waited ${info.waitedMs}ms for ${info.waitingKey} ` +
          `(the waiting task already holds: ${held}) at ${info.origin}`,
      );
    } catch {
      // Diagnostics must never break the operation that triggered them.
    }
  }

  /**
   * Enforces, in this order: no re-acquisition (the error names the key), no
   * acquisition under a leaf, and strictly increasing ranks.
   */
  private assertAcquisitionOrder(parent: HeldLocks, keys: readonly LockKey[]): void {
    if (parent.keys.length === 0) return;

    for (const key of keys) {
      if (parent.has(key)) {
        throw new LockOrderError(
          `Lock ${quote(key)} is already held by this operation; ` +
            "LockManager is not re-entrant.",
          key,
        );
      }
    }

    for (const parentKey of parent.keys) {
      if (isLeafLock(parentKey)) {
        throw new LockLeafError(
          `Cannot acquire ${keys.map(quote).join(", ")} while holding leaf lock ` +
            `${quote(parentKey)}; ui: and dir: must never be held across another acquisition.`,
          parentKey,
        );
      }
    }

    let maxParentRank = Number.NEGATIVE_INFINITY;
    for (const parentKey of parent.keys) {
      maxParentRank = Math.max(maxParentRank, lockRank(parentKey));
    }
    for (const key of keys) {
      const rank = lockRank(key);
      if (rank <= maxParentRank) {
        throw new LockOrderError(
          `Cannot acquire ${quote(key)} (rank ${rank}) while holding ` +
            `${describeKeys(parent.keys)}; nested acquisitions require a strictly ` +
            "greater rank (equal ranks must be acquired together in one withKeys call).",
          key,
        );
      }
    }
  }
}
