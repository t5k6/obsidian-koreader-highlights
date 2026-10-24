import type { TFile } from "obsidian";
import { type HeldLocks, LockKeys, type LockManager } from "src/lib/concurrency";
import { err, isErr, ok } from "src/lib/core/result";
import type { AppResult } from "src/lib/errors/types";
import { type ImportWarning, Warnings } from "src/services/import/types";
import type { NoteUpdater } from "src/types";
import type { FileSystemService } from "../../FileSystemService";
import type { NoteEditorService } from "../../parsing/NoteEditorService";
import type { BackupStore } from "./BackupStore";
import type { IdentityStore } from "./IdentityStore";
import type { SnapshotStore } from "./SnapshotStore";

/** The result of an atomic note create/update, including snapshot status. */
export interface PersistenceResult {
  file: TFile;
  uid: string;
  snapshotCreated: boolean;
  warnings?: ImportWarning[];
}

/**
 * The parameters of {@link NoteWriter.updateNoteAtomically}, named so the
 * locked and unlocked forms cannot drift.
 */
export interface UpdateParams {
  file: TFile;
  updater: NoteUpdater;
  uid?: string;
  signal?: AbortSignal;
}

/**
 * Composes the identity, snapshot, and backup stores into atomic note
 * create/update operations. This is the only store that coordinates the
 * others; each sub-store is independent on its own.
 */
export class NoteWriter {
  constructor(
    private readonly noteEditorService: NoteEditorService,
    private readonly fs: FileSystemService,
    private readonly locks: LockManager,
    private readonly identity: IdentityStore,
    private readonly snapshots: SnapshotStore,
    private readonly backups: BackupStore,
  ) {}

  private withNoteLock<T>(
    file: TFile,
    task: (held: HeldLocks) => Promise<T>,
    parent: HeldLocks,
  ): Promise<T> {
    return this.locks.withKey(LockKeys.note(file.path), task, parent);
  }

  public async createNoteAtomically(
    params: {
      folderPath: string;
      baseStem: string;
      content: string;
      signal?: AbortSignal;
    },
    parent: HeldLocks,
  ): Promise<AppResult<PersistenceResult>> {
    const { folderPath, baseStem, content, signal } = params;
    signal?.throwIfAborted();

    // Creation takes `create:<dir>`, which is a different resource from the
    // note itself, so it stays outside the note lock.
    const createRes = await this.fs.createVaultFileUnique(folderPath, baseStem, content);
    if (isErr(createRes)) return err(createRes.error);
    const { file: targetFile, warnings: initialWarnings } = createRes.value;

    // Lock the newly created file to perform UID, backup, and snapshot operations atomically.
    return this.withNoteLock(
      targetFile,
      async (held) => {
        signal?.throwIfAborted();

        // The note lock is already held: use the locked variant to avoid
        // re-entering the same key and to re-check the UID under the lock.
        const uidResult = await this.identity.ensureIdLocked(held, targetFile);
        if (isErr(uidResult)) return err(uidResult.error);
        const uid = uidResult.value;

        const warnings = new Warnings().addAll(initialWarnings);
        // For new notes, we don't need duplicate detection since there are no previous backups
        const backupRes = await this.backups.createBackupLocked(held, targetFile, { uid });
        if (isErr(backupRes)) {
          warnings.add("BACKUP_FAILED", "Backup creation failed for new note.");
        }

        const snapshotCreated = await this.snapshots.tryCreateSnapshot(
          targetFile,
          uid,
          content,
          warnings,
          "Snapshot creation failed for new note.",
          held,
        );

        return ok({
          file: targetFile,
          uid,
          snapshotCreated,
          warnings: warnings.toResult(),
        });
      },
      parent,
    );
  }

  public async updateNoteAtomically(
    params: UpdateParams,
    parent: HeldLocks,
  ): Promise<AppResult<PersistenceResult>> {
    return this.withNoteLock(
      params.file,
      (held) => this.updateNoteAtomicallyLocked(held, params),
      parent,
    );
  }

  /**
   * The body of {@link updateNoteAtomically}, for callers that already hold
   * `note:<file.path>` (e.g. `MergeHandler`).
   */
  public async updateNoteAtomicallyLocked(
    held: HeldLocks,
    params: UpdateParams,
  ): Promise<AppResult<PersistenceResult>> {
    held.assertHolds(LockKeys.note(params.file.path), "NoteWriter.updateNoteAtomicallyLocked");
    const { file: targetFile, updater, signal } = params;
    signal?.throwIfAborted();

    const uidResult = params.uid
      ? ok(params.uid)
      : await this.identity.ensureIdLocked(held, targetFile);
    if (isErr(uidResult)) return err(uidResult.error);
    const uid = uidResult.value;

    const warnings = new Warnings();
    const backupRes = await this.backups.createBackupLocked(held, targetFile, {
      skipIfDuplicate: true,
      uid,
    });
    if (isErr(backupRes)) {
      warnings.add("BACKUP_FAILED", "Backup creation failed prior to write.");
    }

    let snapshotCreated = false;
    const editRes = await this.noteEditorService.editFileLocked(held, targetFile, updater, {
      detectConcurrentModification: true,
      skipIfNoChange: true,
      signal,
      afterWrite: async (ctx) => {
        signal?.throwIfAborted();
        snapshotCreated = await this.snapshots.tryCreateSnapshot(
          targetFile,
          uid,
          ctx.newContent,
          warnings,
          "Snapshot creation failed after note update.",
          held,
        );
      },
    });

    if (isErr(editRes)) return err(editRes.error);

    return ok({
      file: targetFile,
      uid,
      snapshotCreated,
      warnings: warnings.toResult(),
    });
  }
}
