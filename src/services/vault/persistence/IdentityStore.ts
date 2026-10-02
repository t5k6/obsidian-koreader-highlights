import type { App, TFile } from "obsidian";
import type { KeyedQueue } from "src/lib/concurrency";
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
    private readonly queue: KeyedQueue,
    private readonly snapshots: SnapshotStore,
    private readonly uidGenerator: () => string,
  ) {
    this.log = loggingService.scoped("IdentityStore");
  }

  private withFileLock<T>(file: TFile, task: () => Promise<T>): Promise<T> {
    return this.queue.run(`file:${file.path}`, task);
  }

  public tryGetId(file: TFile): string | undefined {
    const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
    return extractUidFromFrontmatter(fm as Record<string, unknown>);
  }

  public async ensureId(file: TFile): Promise<Result<string, AppFailure>> {
    return this.withFileLock(file, () => this.ensureIdLocked(file));
  }

  /**
   * Reads and, if needed, assigns a UID while the caller already holds the
   * file lock. Re-reading inside the lock closes the race where two concurrent
   * callers could both observe "no UID" and assign different values to the
   * same note.
   *
   * NOTE: the caller MUST already hold the `file:` lock for `file.path` (e.g.
   * via `withFileLock`). Calling `ensureId` from inside that same lock would
   * re-enter the keyed queue and self-deadlock. Currently only `NoteWriter`
   * uses this locked variant.
   */
  public async ensureIdLocked(file: TFile): Promise<Result<string, AppFailure>> {
    const existingUid = this.tryGetId(file);
    if (validateUid(existingUid)) {
      return ok(existingUid);
    }
    return this.assignNewIdUnlocked(file, existingUid);
  }

  public async assignNewId(
    file: TFile,
    oldUid?: string,
    opts?: { targetUid?: string },
  ): Promise<Result<string, AppFailure>> {
    return this.withFileLock(file, () => this.assignNewIdUnlocked(file, oldUid, opts));
  }

  /**
   * The UID-reassignment implementation. Assumes the caller already holds the
   * file lock (via `assignNewId` or `ensureIdLocked`) so the read-check and
   * the write are atomic with respect to the note.
   */
  private async assignNewIdUnlocked(
    file: TFile,
    oldUid?: string,
    opts?: { targetUid?: string },
  ): Promise<Result<string, AppFailure>> {
    const newUid = opts?.targetUid ?? this.uidGenerator();

    if (!oldUid || oldUid === newUid) {
      // Pass through targetUid for idempotency
      return this.updateFrontmatterUid(file, newUid);
    }

    return this.queue.runAll([`snapshot:${oldUid}`, `snapshot:${newUid}`], async () => {
      const status = await this.checkMigrationStatus(oldUid, newUid);

      if (status.oldExists && !status.newExists) {
        const read = await this.snapshots.read(oldUid);
        if (isErr(read)) return read;

        const write = await this.snapshots.write(newUid, read.value);
        if (isErr(write)) return write;
      } else if (!status.oldExists) {
        this.log.warn(
          `assignNewId: No snapshot for old UID ${oldUid}; proceeding without baseline.`,
        );
      }

      const commit = await this.updateFrontmatterUid(file, newUid);

      // If frontmatter update fails, roll back any newly-created snapshot.
      if (isErr(commit)) {
        if (status.oldExists && !status.newExists) {
          const rb = await this.snapshots.remove(newUid);
          if (isErr(rb)) {
            this.log.error(`CRITICAL: Rollback failed for ${newUid} after commit error.`, rb.error);
          }
        }
        return commit;
      }

      if (status.oldExists) {
        const rm = await this.snapshots.remove(oldUid);
        if (isErr(rm)) {
          this.log.warn(
            `assignNewId: Succeeded, but failed to clean up old snapshot ${oldUid}.`,
            rm.error,
          );
        }
      }

      return ok(newUid);
    });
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

  private async updateFrontmatterUid(
    file: TFile,
    newUid: string,
  ): Promise<Result<string, AppFailure>> {
    const edit = await this.noteEditorService.editFrontmatter(file, (fm) => {
      const updated = updateUidFrontmatter((fm as Record<string, unknown>) ?? {}, newUid);
      Object.assign(fm, updated);
    });
    if (isErr(edit)) return edit;
    return ok(newUid);
  }
}
