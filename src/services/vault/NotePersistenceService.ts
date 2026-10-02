import type { App, TFile } from "obsidian";
import { KeyedQueue } from "src/lib/concurrency";
import type { Result } from "src/lib/core/result";
import { generateUid as genUid } from "src/lib/core/uidRules";
import type { AppFailure, AppResult } from "src/lib/errors/types";
import type { NoteEditorService } from "src/services/parsing/NoteEditorService";
import type { NoteUpdater } from "../../types";
import type { FileSystemService } from "../FileSystemService";
import type { LoggingService } from "../LoggingService";
import { type BackupInfo, BackupStore } from "./persistence/BackupStore";
import { IdentityStore } from "./persistence/IdentityStore";
import { NoteWriter, type PersistenceResult } from "./persistence/NoteWriter";
import { SnapshotStore } from "./persistence/SnapshotStore";
import type { VaultBookScanner } from "./VaultBookScanner";

export type { BackupInfo } from "./persistence/BackupStore";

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
 * - A SINGLE shared `KeyedQueue` must be injected into every store. The
 *   `file:` and `snapshot:` lock keys must serialize across stores; if each
 *   store gets its own queue (e.g. via naive DI auto-wiring), the cross-store
 *   serialization silently breaks and races return. Register one shared
 *   `KeyedQueue` instance when migrating to DI.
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
    vaultScanner: VaultBookScanner,
  ) {
    // One shared queue: `file:` and `snapshot:` lock keys must serialize
    // across all stores to preserve the per-resource concurrency guarantees.
    const queue = new KeyedQueue();
    this.snapshots = new SnapshotStore(fs, loggingService, queue, vaultScanner);
    this.identity = new IdentityStore(
      app,
      noteEditorService,
      loggingService,
      queue,
      this.snapshots,
      () => this.generateUid(),
    );
    this.backups = new BackupStore(fs, loggingService, queue, this.identity, this.snapshots);
    this.writer = new NoteWriter(
      noteEditorService,
      fs,
      queue,
      this.identity,
      this.snapshots,
      this.backups,
    );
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

  public cleanupOldBackups(
    retentionDays: number,
    maxBackupsPerNote: number,
  ): Promise<Result<void, AppFailure>> {
    return this.backups.cleanupOldBackups(retentionDays, maxBackupsPerNote);
  }

  public migrateSingleLegacySnapshot(file: TFile, uid: string): Promise<Result<void, AppFailure>> {
    return this.snapshots.migrateSingleLegacySnapshot(file, uid);
  }

  public createNoteAtomically(params: {
    folderPath: string;
    baseStem: string;
    content: string;
    signal?: AbortSignal;
  }): Promise<AppResult<PersistenceResult>> {
    return this.writer.createNoteAtomically(params);
  }

  public updateNoteAtomically(params: {
    file: TFile;
    updater: NoteUpdater;
    uid?: string;
    signal?: AbortSignal;
  }): Promise<AppResult<PersistenceResult>> {
    return this.writer.updateNoteAtomically(params);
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
