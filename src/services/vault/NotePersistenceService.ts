import type { App, TFile } from "obsidian";
import { type HeldLocks, LockKeys, type LockManager } from "src/lib/concurrency";
import type { Result } from "src/lib/core/result";
import { generateUid as genUid } from "src/lib/core/uidRules";
import type { AppFailure, AppResult } from "src/lib/errors/types";
import type { NoteEditorService } from "src/services/parsing/NoteEditorService";
import type { FileSystemService } from "../FileSystemService";
import type { LoggingService } from "../LoggingService";
import { type BackupInfo, BackupStore } from "./persistence/BackupStore";
import { IdentityStore } from "./persistence/IdentityStore";
import { NoteWriter, type PersistenceResult, type UpdateParams } from "./persistence/NoteWriter";
import { SnapshotStore } from "./persistence/SnapshotStore";
import type { VaultBookScanner } from "./VaultBookScanner";

export type { BackupInfo } from "./persistence/BackupStore";
export type { UpdateParams } from "./persistence/NoteWriter";

/**
 * Facade over the persistence sub-stores. It owns composition and exposes the
 * stable public API. Call sites can migrate to the sub-stores directly; the
 * facade is then deletable incrementally.
 *
 * Composition notes for anyone deleting this facade:
 * - The stores are NOT independently constructible. Dependencies are
 *   `SnapshotStore` → (none), `IdentityStore` → `SnapshotStore`,
 *   `BackupStore` → `IdentityStore` + `SnapshotStore`, `NoteWriter` → all
 *   three, and the facade constructs them in that order.
 * - A SINGLE shared `LockManager` must be injected into every store. The
 *   `note:` and `snapshot:` keys must serialize across stores; if each store
 *   gets its own manager (e.g. via naive DI auto-wiring), the cross-store
 *   serialization silently breaks and races return.
 */
export class NotePersistenceService {
  private readonly identity: IdentityStore;
  private readonly snapshots: SnapshotStore;
  private readonly backups: BackupStore;
  private readonly writer: NoteWriter;

  constructor(
    app: App,
    noteEditorService: NoteEditorService,
    fs: FileSystemService,
    loggingService: LoggingService,
    private readonly locks: LockManager,
    vaultScanner: VaultBookScanner,
  ) {
    // One shared manager: `note:` and `snapshot:` keys must serialize across
    // all stores to preserve the per-resource concurrency guarantees.
    this.snapshots = new SnapshotStore(fs, loggingService, locks, vaultScanner);
    this.identity = new IdentityStore(
      app,
      noteEditorService,
      loggingService,
      locks,
      this.snapshots,
      () => this.generateUid(),
    );
    this.backups = new BackupStore(fs, loggingService, locks, this.identity, this.snapshots);
    this.writer = new NoteWriter(
      noteEditorService,
      fs,
      locks,
      this.identity,
      this.snapshots,
      this.backups,
    );
  }

  /**
   * Runs `task` while holding `note:<file.path>`. This is the primitive
   * `MergeHandler` uses to compose identity + atomic update into one critical
   * section.
   */
  public withNoteLock<T>(
    file: TFile,
    task: (held: HeldLocks) => Promise<T>,
    parent: HeldLocks,
  ): Promise<T> {
    return this.locks.withKey(LockKeys.note(file.path), task, parent);
  }

  public generateUid(): string {
    return genUid();
  }

  public tryGetId(file: TFile): string | undefined {
    return this.identity.tryGetId(file);
  }

  public ensureId(file: TFile): Promise<Result<string, AppFailure>> {
    return this.identity.ensureId(file);
  }

  /**
   * The body of {@link ensureId}, for callers that already hold
   * `note:<file.path>`.
   */
  public ensureIdLocked(held: HeldLocks, file: TFile): Promise<Result<string, AppFailure>> {
    return this.identity.ensureIdLocked(held, file);
  }

  public assignNewId(
    file: TFile,
    oldUid?: string,
    opts?: { targetUid?: string },
  ): Promise<Result<string, AppFailure>> {
    return this.identity.assignNewId(file, oldUid, opts);
  }

  public createSnapshotFromContent(
    uid: string,
    content: string,
    vaultPath?: string,
  ): Promise<Result<void, AppFailure>> {
    return this.snapshots.createFromContent(uid, content, vaultPath);
  }

  public readSnapshotById(uid: string): Promise<Result<string, AppFailure>> {
    return this.snapshots.readById(uid);
  }

  public createBackup(
    targetFile: TFile,
    opts?: { skipIfDuplicate?: boolean; uid?: string },
  ): Promise<Result<boolean, AppFailure>> {
    return this.backups.createBackup(targetFile, opts);
  }

  /** The body of {@link createBackup}, for callers that hold `note:<path>`. */
  public createBackupLocked(
    held: HeldLocks,
    targetFile: TFile,
    opts?: { skipIfDuplicate?: boolean; uid?: string },
  ): Promise<Result<boolean, AppFailure>> {
    return this.backups.createBackupLocked(held, targetFile, opts);
  }

  public cleanupOldBackups(
    retentionDays: number,
    maxBackupsPerNote: number,
  ): Promise<Result<void, AppFailure>> {
    return this.backups.cleanupOldBackups(retentionDays, maxBackupsPerNote);
  }

  public migrateSingleLegacySnapshot(file: TFile, uid: string): Promise<Result<void, AppFailure>> {
    return this.snapshots.migrateSingleLegacySnapshot(file, uid);
  }

  public createNoteAtomically(
    params: {
      folderPath: string;
      baseStem: string;
      content: string;
      signal?: AbortSignal;
    },
    parent: HeldLocks,
  ): Promise<AppResult<PersistenceResult>> {
    return this.writer.createNoteAtomically(params, parent);
  }

  public updateNoteAtomically(
    params: UpdateParams,
    parent: HeldLocks,
  ): Promise<AppResult<PersistenceResult>> {
    return this.writer.updateNoteAtomically(params, parent);
  }

  /**
   * The body of {@link updateNoteAtomically}, for callers that already hold
   * `note:<params.file.path>`.
   */
  public updateNoteAtomicallyLocked(
    held: HeldLocks,
    params: UpdateParams,
  ): Promise<AppResult<PersistenceResult>> {
    return this.writer.updateNoteAtomicallyLocked(held, params);
  }

  public collectOrphanedSnapshots(highlightsFolder: string): Promise<{
    scanned: number;
    deleted: number;
    failed: number;
  }> {
    return this.snapshots.collectOrphanedSnapshots(highlightsFolder);
  }

  public getDeletionsSinceLastGC(): number {
    return this.snapshots.getDeletionsSinceLastGC();
  }

  public recordDeletion(): void {
    this.snapshots.recordDeletion();
  }

  public deleteSnapshotIfOrphaned(uid: string, highlightsFolder: string): Promise<void> {
    return this.snapshots.deleteSnapshotIfOrphaned(uid, highlightsFolder);
  }

  public getBackupsForFile(file: TFile): Promise<BackupInfo[]> {
    return this.backups.getBackupsForFile(file);
  }

  public restoreBackup(file: TFile, backupPath: string): Promise<Result<void, AppFailure>> {
    return this.backups.restoreBackup(file, backupPath);
  }
}
