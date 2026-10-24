import type { App, TFile } from "obsidian";
import { EMPTY_HELD, type HeldLocks, LockKeys, type LockManager } from "src/lib/concurrency";
import { isErr, ok, type Result } from "src/lib/core/result";
import {
  extractUidFromFrontmatter,
  updateUidFrontmatter,
  validateUid,
} from "src/lib/core/uidRules";
import type { AppFailure } from "src/lib/errors/types";
import type { LoggingService } from "../../LoggingService";
import type { NoteEditorService } from "../../parsing/NoteEditorService";
import type { SnapshotStore } from "./SnapshotStore";

/**
 * Owns the note's stable identity (`kohl-uid`): reading it from the metadata
 * cache, assigning it race-safely under the per-file lock, and reassigning it
 * on collisions while migrating the snapshot baseline.
 */
export class IdentityStore {
  private readonly log;

  constructor(
    private readonly app: App,
    private readonly noteEditorService: NoteEditorService,
    loggingService: LoggingService,
    private readonly locks: LockManager,
    private readonly snapshots: SnapshotStore,
    private readonly uidGenerator: () => string,
  ) {
    this.log = loggingService.scoped("IdentityStore");
  }

  private withNoteLock<T>(
    file: TFile,
    task: (held: HeldLocks) => Promise<T>,
    parent: HeldLocks,
  ): Promise<T> {
    return this.locks.withKey(LockKeys.note(file.path), task, parent);
  }

  public tryGetId(file: TFile): string | undefined {
    const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
    return extractUidFromFrontmatter(fm as Record<string, unknown>);
  }

  public async ensureId(file: TFile): Promise<Result<string, AppFailure>> {
    return this.withNoteLock(file, (held) => this.ensureIdLocked(held, file), EMPTY_HELD);
  }

  /**
   * Reads and, if needed, assigns a UID while the caller already holds the
   * `note:` lock. Re-reading inside the lock closes the race where two
   * concurrent callers could both observe "no UID" and assign different values
   * to the same note.
   *
   * NOTE: the caller MUST already hold `note:<file.path>`. Calling `ensureId`
   * from inside that lock would re-enter the same key and deadlock (and throw
   * in dev).
   */
  public async ensureIdLocked(held: HeldLocks, file: TFile): Promise<Result<string, AppFailure>> {
    held.assertHolds(LockKeys.note(file.path), "IdentityStore.ensureIdLocked");
    const existingUid = this.tryGetId(file);
    if (validateUid(existingUid)) {
      return ok(existingUid);
    }
    return this.assignNewIdLocked(held, file, existingUid);
  }

  public async assignNewId(
    file: TFile,
    oldUid?: string,
    opts?: { targetUid?: string },
  ): Promise<Result<string, AppFailure>> {
    return this.withNoteLock(
      file,
      (held) => this.assignNewIdLocked(held, file, oldUid, opts),
      EMPTY_HELD,
    );
  }

  /**
   * The UID-reassignment implementation. Assumes the caller already holds the
   * `note:` lock (via `assignNewId` or `ensureIdLocked`) so the read-check and
   * the write are atomic with respect to the note.
   *
   * The snapshot migration takes both `snapshot:` keys in one `withKeys` call,
   * deduped and rank-sorted, so `oldUid === newUid` is harmless.
   */
  public async assignNewIdLocked(
    held: HeldLocks,
    file: TFile,
    oldUid?: string,
    opts?: { targetUid?: string },
  ): Promise<Result<string, AppFailure>> {
    held.assertHolds(LockKeys.note(file.path), "IdentityStore.assignNewIdLocked");
    const newUid = opts?.targetUid ?? this.uidGenerator();

    if (!oldUid || oldUid === newUid) {
      // Pass through targetUid for idempotency
      return this.updateFrontmatterUidLocked(held, file, newUid);
    }

    return this.locks.withKeys(
      [LockKeys.snapshot(oldUid), LockKeys.snapshot(newUid)],
      async (snapshotHeld) => {
        const status = await this.checkMigrationStatus(oldUid, newUid);

        if (status.oldExists && !status.newExists) {
          const read = await this.snapshots.read(oldUid);
          if (isErr(read)) return read;

          const write = await this.snapshots.writeLocked(snapshotHeld, newUid, read.value);
          if (isErr(write)) return write;
        } else if (!status.oldExists) {
          this.log.warn(
            `assignNewId: No snapshot for old UID ${oldUid}; proceeding without baseline.`,
          );
        }

        const commit = await this.updateFrontmatterUidLocked(snapshotHeld, file, newUid);

        // If frontmatter update fails, roll back any newly-created snapshot.
        if (isErr(commit)) {
          if (status.oldExists && !status.newExists) {
            const rb = await this.snapshots.removeLocked(snapshotHeld, newUid);
            if (isErr(rb)) {
              this.log.error(
                `CRITICAL: Rollback failed for ${newUid} after commit error.`,
                rb.error,
              );
            }
          }
          return commit;
        }

        if (status.oldExists) {
          const rm = await this.snapshots.removeLocked(snapshotHeld, oldUid);
          if (isErr(rm)) {
            this.log.warn(
              `assignNewId: Succeeded, but failed to clean up old snapshot ${oldUid}.`,
              rm.error,
            );
          }
        }

        return ok(newUid);
      },
      held,
    );
  }

  private async checkMigrationStatus(
    oldUid: string,
    newUid: string,
  ): Promise<{ oldExists: boolean; newExists: boolean }> {
    const [oldExists, newExists] = await Promise.all([
      this.snapshots.exists(oldUid),
      this.snapshots.exists(newUid),
    ]);
    return { oldExists, newExists };
  }

  private async updateFrontmatterUidLocked(
    held: HeldLocks,
    file: TFile,
    newUid: string,
  ): Promise<Result<string, AppFailure>> {
    const edit = await this.noteEditorService.editFrontmatterLocked(held, file, (fm) => {
      const updated = updateUidFrontmatter((fm as Record<string, unknown>) ?? {}, newUid);
      Object.assign(fm, updated);
    });
    if (isErr(edit)) return edit;
    return ok(newUid);
  }
}
