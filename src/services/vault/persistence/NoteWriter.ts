import type { TFile } from "obsidian";
import type { KeyedQueue } from "src/lib/concurrency";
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
 * Composes the identity, snapshot, and backup stores into atomic note
 * create/update operations. This is the only store that coordinates the
 * others; each sub-store is independent on its own.
 */
export class NoteWriter {
  constructor(
    private readonly noteEditorService: NoteEditorService,
    private readonly fs: FileSystemService,
    private readonly queue: KeyedQueue,
    private readonly identity: IdentityStore,
    private readonly snapshots: SnapshotStore,
    private readonly backups: BackupStore,
  ) {}

  private withFileLock<T>(file: TFile, task: () => Promise<T>): Promise<T> {
    return this.queue.run(`file:${file.path}`, task);
  }

  public async createNoteAtomically(params: {
    folderPath: string;
    baseStem: string;
    content: string;
    signal?: AbortSignal;
  }): Promise<AppResult<PersistenceResult>> {
    const { folderPath, baseStem, content, signal } = params;
    signal?.throwIfAborted();

    const createRes = await this.fs.createVaultFileUnique(folderPath, baseStem, content);
    if (isErr(createRes)) return err(createRes.error);
    const { file: targetFile, warnings: initialWarnings } = createRes.value;

    // Lock the newly created file to perform UID, backup, and snapshot operations atomically.
    return this.withFileLock(targetFile, async () => {
      signal?.throwIfAborted();

      // The file lock is already held: use the locked variant to avoid
      // re-entering the queue and to re-check the UID under the lock.
      const uidResult = await this.identity.ensureIdLocked(targetFile);
      if (isErr(uidResult)) return err(uidResult.error);
      const uid = uidResult.value;

      const warnings = new Warnings().addAll(initialWarnings);
      // For new notes, we don't need duplicate detection since there are no previous backups
      const backupRes = await this.backups.createBackup(targetFile, { uid });
      if (isErr(backupRes)) {
        warnings.add("BACKUP_FAILED", "Backup creation failed for new note.");
      }

      const snapshotCreated = await this.snapshots.tryCreateSnapshot(
        targetFile,
        uid,
        content,
        warnings,
        "Snapshot creation failed for new note.",
      );

      return ok({
        file: targetFile,
        uid,
        snapshotCreated,
        warnings: warnings.toResult(),
      });
    });
  }

  public async updateNoteAtomically(params: {
    file: TFile;
    updater: NoteUpdater;
    uid?: string;
    signal?: AbortSignal;
  }): Promise<AppResult<PersistenceResult>> {
    const { file: targetFile, updater, signal } = params;
    signal?.throwIfAborted();

    const uidResult = params.uid ? ok(params.uid) : await this.identity.ensureId(targetFile);
    if (isErr(uidResult)) return err(uidResult.error);
    const uid = uidResult.value;

    return this.withFileLock(targetFile, async () => {
      signal?.throwIfAborted();

      const warnings = new Warnings();
      const backupRes = await this.backups.createBackup(targetFile, {
        skipIfDuplicate: true,
        uid,
      });
      if (isErr(backupRes)) {
        warnings.add("BACKUP_FAILED", "Backup creation failed prior to write.");
      }

      let snapshotCreated = false;
      const editRes = await this.noteEditorService.editFile(targetFile, updater, {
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
    });
  }
}
