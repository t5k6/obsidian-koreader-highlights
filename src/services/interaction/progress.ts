import type { App } from "obsidian";
import { composeAbortSignals } from "src/lib/concurrency/cancellation";
import { ProgressModal } from "src/ui/ProgressModal";

export interface ProgressReporter {
  setStatus(message: string): void;
  setTotal(n: number): void;
}

export type TickFn = ((message?: string) => void) & ProgressReporter;

export interface WithProgressOptions {
  title?: string;
  showWhenTotalIsZero?: boolean;
  autoMessage?: boolean;
  signal?: AbortSignal;
}

export function withProgress<T>(
  app: App,
  total: number | (() => number),
  runner: (tick: TickFn, signal: AbortSignal) => Promise<T>,
  options?: WithProgressOptions,
): Promise<T> {
  const initialTotal = typeof total === "function" ? total() : total;
  const modal = new ProgressModal(app, options?.title);
  const shouldOpen = Boolean(options?.showWhenTotalIsZero || initialTotal > 0);

  if (shouldOpen) {
    modal.open();
    if (initialTotal > 0) modal.setTotal(initialTotal);
  }

  let currentTotal = initialTotal;
  let done = 0;
  let lastStatus = "";

  const setStatus = (message: string) => {
    if (message && message !== lastStatus) {
      lastStatus = message;
      if (shouldOpen) modal.setStatus(message);
    }
  };

  const setTotal = (n: number) => {
    currentTotal = n;
    if (shouldOpen) modal.setTotal(n);
  };

  const tick = Object.assign(
    (message?: string) => {
      done++;
      if (message) setStatus(message);
      if (shouldOpen) {
        const autoMsg =
          options?.autoMessage !== false && !lastStatus
            ? `${done}/${Math.max(currentTotal, done)} complete`
            : undefined;
        modal.updateProgress(done, autoMsg);
      }
    },
    { setStatus, setTotal },
  ) as TickFn;

  const composed = composeAbortSignals([modal.abortSignal, options?.signal]);

  // Wrap runner so synchronous throws are caught (modal always closes)
  const operation = Promise.resolve().then(() => runner(tick, composed.signal));

  return operation.finally(() => {
    if (shouldOpen) modal.close();
  });
}
