// `MergeHandler` runs its body under `persistence.withNoteLock` and calls the
// `*Locked` variants (PR 4). Tests that stub a partial `NotePersistenceService`
// still want to stub the public, unlocked methods, so this adapter supplies the
// three lock-aware methods and forwards to the stubs.
//
// `withNoteLock` uses a real `LockManager` (not a passthrough token) so the
// `HeldLocks` handed to the merge body genuinely holds `note:<path>`; tests can
// assert on it.

import type { TFile } from "obsidian";
import { EMPTY_HELD, type HeldLocks, LockKeys, LockManager } from "src/lib/concurrency";

export function attachMergeLockDoubles<T extends Record<string, any>>(persistence: T): T {
  const locks = new LockManager();
  const p = persistence as Record<string, any>;

  p.withNoteLock = <R>(file: TFile, task: (held: HeldLocks) => Promise<R>): Promise<R> =>
    locks.withKey(LockKeys.note(file.path), task, EMPTY_HELD);

  p.ensureIdLocked = (_held: HeldLocks, file: TFile) => p.ensureId(file);

  p.updateNoteAtomicallyLocked = (held: HeldLocks, params: unknown) =>
    p.updateNoteAtomically(params, held);

  return persistence;
}
