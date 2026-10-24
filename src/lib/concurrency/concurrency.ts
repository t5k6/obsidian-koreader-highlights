/* ------------------------------------------------------------------ */
/*                    Generic concurrency primitives                  */
/* ------------------------------------------------------------------ */

/**
 * Lazily initializes an async value once; resets on failure so callers can retry.
 */
export function asyncLazy<T>(factory: () => Promise<T>): () => Promise<T> {
  let promise: Promise<T> | undefined;
  return () => {
    if (!promise) {
      promise = factory().catch((e) => {
        promise = undefined; // allow retry after failure
        throw e;
      });
    }
    return promise;
  };
}

/**
 * A minimal mutex that serializes async functions.
 * Guarantees release even if the callback throws/rejects.
 */
export class Mutex {
  private chain: Promise<void> = Promise.resolve();
  // Number of holders/waiters reserved. >0 means lock is held or queued.
  private pending = 0;

  /** Acquires the lock, runs `fn`, then releases. */
  async lock<T>(fn: () => Promise<T>): Promise<T> {
    // Reserve immediately to avoid races with tryLock.
    this.pending++;

    // Create a gate that resolves when this holder releases.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    // Chain the gate after the current chain so the next waiter sees it.
    const prev = this.chain;
    this.chain = prev.then(() => gate).catch(() => gate); // ensure chain continues after errors

    // Wait for previous to complete, then run.
    await prev;
    try {
      return await fn();
    } finally {
      this.pending--;
      release(); // let the next waiter proceed
    }
  }

  /** Attempts to run `fn` only if mutex is free; returns null if busy. */
  async tryLock<T>(fn: () => Promise<T>): Promise<T | null> {
    // Fast check: if anyone holds or has reserved the lock, bail.
    if (this.pending > 0) return null;

    // Reserve immediately to avoid a race with another locker starting now.
    this.pending++;

    // Create a gate and link into the chain just like lock().
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const prev = this.chain;
    this.chain = prev.then(() => gate).catch(() => gate);

    // If pending was zero, there should be no one ahead; awaiting prev will
    // resolve immediately. If, due to unexpected reentrancy, someone slipped in,
    // pending would have been >0 and we would have returned null above.
    await prev;
    try {
      return await fn();
    } finally {
      this.pending--;
      release();
    }
  }

  /** Whether the mutex is currently held or has queued reservations. */
  isLocked(): boolean {
    return this.pending > 0;
  }
}

/**
 * Provides per-key serial execution of asynchronous tasks. If a task fails,
 * subsequent tasks for the same key will still be executed after the failure.
 * This is a lightweight, memory-safe alternative to maintaining a pool of mutexes.
 */
export class KeyedQueue {
  private queues = new Map<string, Promise<unknown>>();

  /**
   * Reserves a slot on the queue for `key`, synchronously.
   *
   * The returned `wait` settles when every previously reserved slot for the key
   * has released; it never rejects. The caller owns the slot from the moment
   * `reserve` returns (i.e. it is queued, not yet holding) until `release()`.
   * `release` is idempotent and never throws.
   *
   * Because reservation is synchronous, several keys can be reserved in one
   * turn with no interleaving — the primitive that makes `LockManager.withKeys`
   * atomic.
   */
  public reserve(key: string): { wait: Promise<void>; release: () => void } {
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });

    const prev = this.queues.get(key) ?? Promise.resolve();
    // Prior holder settled, either way: a failed task must not block its queue.
    const wait = prev.then(
      () => undefined,
      () => undefined,
    );
    const occupancy = wait.then(() => gate); // our holding interval
    this.queues.set(key, occupancy);

    occupancy.catch(() => {
      /* occupancy never rejects; defensive for tail cleanup */
    });

    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      releaseGate();
      // Only the tail removes the entry; earlier holders must keep the chain.
      if (this.queues.get(key) === occupancy) this.queues.delete(key);
    };
    return { wait, release };
  }

  /**
   * Schedules a task to be run after all previously scheduled tasks for the
   * same key have completed.
   *
   * The task always starts one microtask after `run` is called (`await wait`),
   * even when the key is uncontended.
   * @param key A unique identifier for the queue (e.g., a file path).
   * @param task The asynchronous function to execute.
   * @returns A promise that resolves or rejects with the result of the task.
   */
  public async run<T>(key: string, task: () => Promise<T> | T): Promise<T> {
    const reservation = this.reserve(key);
    await reservation.wait;
    try {
      return await task();
    } finally {
      reservation.release();
    }
  }

  /**
   * @internal
   * FOR TESTING PURPOSES ONLY. Returns the number of active queues.
   */
  public _getInternalQueueCount(): number {
    return this.queues.size;
  }

  /**
   * @internal
   * FOR DIAGNOSTICS ONLY. Returns every key with an active holder or waiter.
   */
  public _getActiveKeys(): string[] {
    return [...this.queues.keys()];
  }

  /**
   * @internal
   * FOR LOCK DIAGNOSTICS ONLY. True when `key` already has a holder or waiter,
   * i.e. a reservation taken right now will actually queue. Lets `LockManager`
   * arm a stall timer (and capture a call site) only where a stall is possible:
   * an uncontended reservation settles in one microtask.
   */
  public _isOccupied(key: string): boolean {
    return this.queues.has(key);
  }
}

/**
 * Calculates an optimal concurrency level for I/O-bound pools.
 * It adapts to the host's hardware, provides a safe fallback,
 * and clamps the value to prevent resource exhaustion or underutilization.
 *
 * @param options - Configuration for the calculation.
 * @param options.factor - Multiplier for hardwareConcurrency. Defaults to 0.75 for a good balance.
 * @param options.max - The maximum concurrency allowed. Defaults to 8.
 * @param options.min - The minimum concurrency allowed. Defaults to 2.
 * @param options.fallback - The value to use if hardwareConcurrency is unavailable. Defaults to 4.
 * @returns The calculated optimal concurrency.
 */
export function getOptimalConcurrency(
  options: { factor?: number; max?: number; min?: number; fallback?: number } = {},
): number {
  const { factor = 0.75, max = 8, min = 2, fallback = 4 } = options;

  const hc =
    typeof navigator !== "undefined" && (navigator as any).hardwareConcurrency
      ? (navigator as any).hardwareConcurrency
      : 0;

  if (hc <= 0) {
    return fallback;
  }

  const calculated = Math.floor(hc * factor);
  return Math.max(min, Math.min(max, calculated));
}
