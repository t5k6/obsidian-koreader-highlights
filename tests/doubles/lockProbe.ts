// Test doubles for the lock-ordering tests.
//
// `deferred()` gives a promise whose settlement the test controls, so
// interleavings are deterministic (no sleeps, no fake timers).
// `LockProbe` records enter/exit of named critical sections and detects
// overlap, so "did these two sections ever run at the same time?" is data.

export interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
  isSettled: () => boolean;
}

export function deferred<T = void>(): Deferred<T> {
  let resolvePromise!: (value: T) => void;
  let rejectPromise!: (reason?: unknown) => void;
  let settled = false;

  const promise = new Promise<T>((resolve, reject) => {
    resolvePromise = (value) => {
      settled = true;
      resolve(value);
    };
    rejectPromise = (reason) => {
      settled = true;
      reject(reason);
    };
  });

  // A rejected deferred that the test never awaits must not surface as an
  // unhandled rejection in the runner.
  promise.catch(() => {});

  return {
    promise,
    resolve: resolvePromise,
    reject: rejectPromise,
    isSettled: () => settled,
  };
}

export interface OverlapReport {
  events: string[];
  /** Pairs of sections that were active at the same time. */
  overlaps: [string, string][];
  maxConcurrent: number;
}

export class LockProbe {
  private readonly active = new Set<string>();
  private readonly eventLog: string[] = [];
  private readonly overlapPairs: [string, string][] = [];
  private peak = 0;

  /** Runs `fn` inside a named critical section. */
  public async section<T>(name: string, fn: () => Promise<T> | T): Promise<T> {
    this.enter(name);
    try {
      return await fn();
    } finally {
      this.exit(name);
    }
  }

  public enter(name: string): void {
    for (const other of this.active) {
      if (other !== name) this.overlapPairs.push([other, name]);
    }
    this.active.add(name);
    this.eventLog.push(`enter:${name}`);
    this.peak = Math.max(this.peak, this.active.size);
  }

  public exit(name: string): void {
    this.active.delete(name);
    this.eventLog.push(`exit:${name}`);
  }

  public get events(): readonly string[] {
    return this.eventLog;
  }

  public get overlaps(): readonly [string, string][] {
    return this.overlapPairs;
  }

  public get maxConcurrent(): number {
    return this.peak;
  }

  public reset(): void {
    this.active.clear();
    this.eventLog.length = 0;
    this.overlapPairs.length = 0;
    this.peak = 0;
  }

  public report(): OverlapReport {
    return {
      events: [...this.eventLog],
      overlaps: [...this.overlapPairs],
      maxConcurrent: this.peak,
    };
  }
}

/**
 * Lets every pending microtask and one macrotask turn run. Used for negative
 * assertions ("this waiter has not entered yet"): a single microtask is not
 * enough for `reserve → wait → occupancy` chains.
 */
export function settleQueue(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** Real (non-fake) delay, for stall-timer tests. */
export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
