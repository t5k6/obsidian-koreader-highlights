import type { TFile } from "obsidian";
import {
  backupGroupKey,
  getBackupPathHash,
  type ParsedBackupFilename,
  parseBackupFilename,
} from "src/lib/backupCore";
import {
  EMPTY_HELD,
  getOptimalConcurrency,
  type HeldLocks,
  LockKeys,
  type LockManager,
  runPool,
} from "src/lib/concurrency";
import { sha1Hex } from "src/lib/core/crypto";
import { err, isErr, ok, type Result } from "src/lib/core/result";
import { toFailure } from "src/lib/errors/mapper";
import type { AppFailure } from "src/lib/errors/types";
import { Pathing } from "src/lib/pathing";
import { generateBackupFileName, snapshotErrors } from "src/lib/snapshotCore";
import { notifyOnFsError } from "src/services/interaction/notificationUtils";
import type { FileSystemService } from "../../FileSystemService";
import type { LoggingService } from "../../LoggingService";
import type { IdentityStore } from "./IdentityStore";
import type { SnapshotStore } from "./SnapshotStore";

/**
 * Information about a backup file for display in the UI.
 */
export interface BackupInfo {
  path: string;
  basename: string;
  size: number;
  timestamp: Date;
  formattedTime: string;
}

interface ParsedBackupEntry {
  path: string;
  basename: string;
  size: number;
  parsed: ParsedBackupFilename;
}

/**
 * Owns the timestamped pre-write backups (`backups/<base>-<uid>-<hash>-<ts>.md`):
 * creation (with content-duplicate skip), retention cleanup, listing for the
 * restore UI, and destructive restore that resets the snapshot baseline.
 */
export class BackupStore {
  private readonly log;
  private readonly backupDir: string;

  constructor(
    private readonly fs: FileSystemService,
    loggingService: LoggingService,
    private readonly locks: LockManager,
    private readonly identity: IdentityStore,
    private readonly snapshots: SnapshotStore,
  ) {
    this.log = loggingService.scoped("BackupStore");
    this.backupDir = this.fs.joinPluginDataPath("backups");
  }

  private withNoteLock<T>(
    fileOrPath: TFile | string,
    task: (held: HeldLocks) => Promise<T>,
    parent: HeldLocks,
  ): Promise<T> {
    const path = typeof fileOrPath === "string" ? fileOrPath : fileOrPath.path;
    return this.locks.withKey(LockKeys.note(path), task, parent);
  }

  public async createBackup(
    targetFile: TFile,
    opts?: { skipIfDuplicate?: boolean; uid?: string },
    parent: HeldLocks = EMPTY_HELD,
  ): Promise<Result<boolean, AppFailure>> {
    return this.withNoteLock(
      targetFile,
      (held) => this.createBackupLocked(held, targetFile, opts),
      parent,
    );
  }

  /**
   * The body of {@link createBackup}, for callers that already hold
   * `note:<path>` (e.g. `NoteWriter` and `restoreBackup`).
   */
  public async createBackupLocked(
    held: HeldLocks,
    targetFile: TFile,
    opts?: { skipIfDuplicate?: boolean; uid?: string },
  ): Promise<Result<boolean, AppFailure>> {
    held.assertHolds(LockKeys.note(targetFile.path), "BackupStore.createBackupLocked");
    const uid = opts?.uid ?? this.identity.tryGetId(targetFile);
    const backupFileName = generateBackupFileName(targetFile.basename, targetFile.path, uid);
    const backupPath = Pathing.joinVaultPath(this.backupDir, backupFileName);

    const readResult = await this.fs.readVaultTextWithRetry(targetFile);
    if (isErr(readResult)) {
      return err(snapshotErrors.readFailed(`Failed to read for backup`, readResult.error));
    }
    const currentContent = readResult.value;

    // --- DUPLICATE DETECTION LOGIC ---
    if (opts?.skipIfDuplicate) {
      const latestBackup = await this.getLatestBackupForFile(targetFile.path, uid);
      if (latestBackup) {
        const latestContentRes = await this.fs.readVaultText(latestBackup.path);
        if (!isErr(latestContentRes)) {
          // Use existing sha1Hex utility for content comparison
          const currentHash = sha1Hex(currentContent);
          const latestHash = sha1Hex(latestContentRes.value);

          if (currentHash === latestHash) {
            this.log.info(`Skipped backup for ${targetFile.path} (content unchanged).`);
            return ok(false); // false = not created (was duplicate)
          }
        }
      }
    }
    // --- END DUPLICATE DETECTION LOGIC ---

    const writeResult = await notifyOnFsError(
      this.fs.writeVaultTextAtomic(backupPath, currentContent),
      {
        message: "KOReader Importer: Failed to create backup. Check folder permissions.",
        onceKey: "snapshotsWritable",
      },
    );

    if (isErr(writeResult)) {
      return err(snapshotErrors.writeFailed(`Failed to create backup`, writeResult.error));
    }

    this.log.info(`Created backup for ${targetFile.path} at ${backupPath}`);
    return ok(true); // true = created successfully
  }

  public async cleanupOldBackups(
    retentionDays: number,
    maxBackupsPerNote: number,
  ): Promise<Result<void, AppFailure>> {
    const days = Number.isFinite(retentionDays) ? retentionDays : 0;
    const max = Number.isFinite(maxBackupsPerNote) ? maxBackupsPerNote : 0;

    if (days <= 0 && max <= 0) {
      return ok(undefined);
    }

    this.log.info(`Cleaning backups (retention: ${days} days, max per note: ${max})...`);

    // Use walkVaultDirPaths which works with adapter.list() - safe for .obsidian folder
    const filePaths = await this.fs.walkVaultDirPaths(this.backupDir, {
      recursive: true,
      extensions: ["md"],
    });

    if (filePaths.length === 0) {
      return ok(undefined);
    }

    const parsedBackups = await this.parseAndSortBackupFiles(filePaths);
    const pathsToDelete = new Set<string>();
    const metrics = {
      scanned: filePaths.length,
      parsed: parsedBackups.length,
      unparseable: filePaths.length - parsedBackups.length,
      groupedByUid: 0,
      groupedByPathHash: 0,
      agePruned: 0,
      capPruned: 0,
      deleted: 0,
      deleteFailed: 0,
    };

    for (const entry of parsedBackups) {
      if (entry.parsed.uid) metrics.groupedByUid++;
      else metrics.groupedByPathHash++;
    }

    if (metrics.scanned > 0 && metrics.unparseable / metrics.scanned > 0.1) {
      this.log.warn(
        `Backup cleanup parse warning: ${metrics.unparseable}/${metrics.scanned} files were not parseable.`,
      );
    }

    // Age-based cleanup
    if (days > 0) {
      const cutoffTime = Date.now() - days * 24 * 60 * 60 * 1000;
      const oldFiles = parsedBackups.filter((entry) => {
        return entry.parsed.timestamp.getTime() < cutoffTime;
      });
      for (const entry of oldFiles) {
        pathsToDelete.add(entry.path);
        metrics.agePruned++;
      }
    }

    // Per-note limit cleanup
    if (max > 0) {
      const filesByNote = new Map<string, ParsedBackupEntry[]>();

      for (const entry of parsedBackups) {
        const groupKey = backupGroupKey(entry.parsed);
        if (!filesByNote.has(groupKey)) {
          filesByNote.set(groupKey, []);
        }
        filesByNote.get(groupKey)!.push(entry);
      }

      for (const entries of filesByNote.values()) {
        if (entries.length > max) {
          for (const entry of entries.slice(max)) {
            pathsToDelete.add(entry.path);
            metrics.capPruned++;
          }
        }
      }
    }

    if (pathsToDelete.size === 0) {
      return ok(undefined);
    }

    let deletedCount = 0;
    const concurrency = getOptimalConcurrency({ min: 1 });

    const resultsStream = runPool(
      Array.from(pathsToDelete),
      async (path: string) => {
        const removeResult = await this.fs.removeVaultPath(path);
        if (isErr(removeResult)) {
          this.log.warn(`Failed to delete backup: ${path}`, removeResult.error);
        }
        return !isErr(removeResult);
      },
      { concurrency },
    );

    for await (const result of resultsStream) {
      if (result.ok && result.value === true) {
        deletedCount++;
        metrics.deleted++;
      } else if (result.ok && result.value === false) {
        metrics.deleteFailed++;
      }
    }

    this.log.info(`Cleanup complete. Deleted ${deletedCount} backup(s).`);
    this.log.info("Backup cleanup metrics", metrics);
    return ok(undefined);
  }

  /**
   * Decide whether a parsed backup belongs to the note identified by
   * `(pathHash, uid)`:
   * - UID match wins: it survives folder moves.
   * - pathHash is only a fallback for legacy (UID-less) backups, or when the
   *   note has no UID yet. A new-format backup carrying a different UID at the
   *   same path belongs to a note that previously occupied that path.
   */
  private isBackupOf(parsed: ParsedBackupFilename, pathHash: string, uid?: string | null): boolean {
    if (uid && parsed.uid === uid) return true;
    if (parsed.pathHash !== pathHash) return false;
    return !uid || parsed.uid === null;
  }

  /**
   * Find the most recent backup file for a given target file.
   * Uses the UID (stable across moves) and the pathHash in the filename to
   * identify backups for the same file.
   * Avoids loading/parsing/sorting the whole backup directory: filenames are
   * pre-filtered by the dash-delimited path hash / UID segment before parsing.
   */
  private async getLatestBackupForFile(
    filePath: string,
    uid?: string | null,
  ): Promise<ParsedBackupEntry | null> {
    const pathHash = getBackupPathHash(filePath);
    const filePaths = await this.fs.walkVaultDirPaths(this.backupDir, {
      recursive: true,
      extensions: ["md"],
    });

    let latest: ParsedBackupEntry | null = null;
    for (const path of filePaths) {
      const basename = Pathing.vaultBasenameOf(path);
      // Cheap pre-filter: the path hash is a dash-delimited segment in both
      // new- and legacy-format backup filenames.
      if (!basename.includes(`-${pathHash}-`) && !(uid && basename.includes(`-${uid}-`))) {
        continue;
      }
      const parsed = parseBackupFilename(basename);
      if (parsed && this.isBackupOf(parsed, pathHash, uid)) {
        if (!latest || parsed.timestamp.getTime() > latest.parsed.timestamp.getTime()) {
          latest = { path, basename, size: 0, parsed };
        }
      }
    }
    return latest;
  }

  /**
   * Find all backups for a given file by UID first, falling back to pathHash
   * for legacy backups. UID grouping survives folder moves.
   * Returns backups sorted by timestamp (newest first).
   */
  public async getBackupsForFile(file: TFile): Promise<BackupInfo[]> {
    try {
      const pathHash = getBackupPathHash(file.path);
      const uid = this.identity.tryGetId(file);
      const backups = await this.loadAllParsedBackups({ includeSize: true });

      return backups
        .filter((entry) => this.isBackupOf(entry.parsed, pathHash, uid))
        .map((entry) => {
          const timestamp = entry.parsed.timestamp;
          return {
            path: entry.path,
            basename: entry.basename,
            size: entry.size,
            timestamp,
            formattedTime: timestamp.toLocaleString(),
          };
        });
    } catch (error) {
      this.log.warn(`Error finding backups for file ${file.path}`, error);
      return [];
    }
  }

  /**
   * Restore a note from a backup file.
   * This is a destructive operation that overwrites the current note content.
   *
   * @param file - The target file to restore
   * @param backupPath - The backup file path to restore from (vault-relative)
   * @returns Result indicating success or failure
   */
  public async restoreBackup(file: TFile, backupPath: string): Promise<Result<void, AppFailure>> {
    return this.withNoteLock(
      file,
      async (held) => {
        try {
          // Step 1: Create a safety backup of the current state
          const safetyBackupRes = await this.createBackupLocked(held, file);
          if (isErr(safetyBackupRes)) {
            this.log.warn(`Failed to create safety backup before restore`, safetyBackupRes.error);
            // Continue anyway - the restore is more important than the safety backup
          }

          // Step 2: Read the backup content
          const backupContentRes = await this.fs.readVaultText(backupPath);
          if (isErr(backupContentRes)) {
            return err(toFailure(backupContentRes.error, backupPath, "ReadFailed"));
          }

          // Step 3: Replace the file content atomically
          const writeRes = await this.fs.writeVaultTextAtomic(
            file.path,
            backupContentRes.value,
            held,
          );
          if (isErr(writeRes)) {
            return err(toFailure(writeRes.error, file.path, "WriteFailed"));
          }

          // Step 4: CRITICAL - Reset the 3-way merge baseline to the restored content.
          // `snapshot:` (50) is acquired under `note:` (40): legal by rank.
          const uid = this.identity.tryGetId(file);
          if (uid) {
            const snapshotRes = await this.snapshots.createFromContent(
              uid,
              backupContentRes.value,
              file.path,
              held,
            );
            if (isErr(snapshotRes)) {
              this.log.warn(`Failed to reset snapshot after restore`, snapshotRes.error);
              // Don't fail the restore operation, but log the warning
            }
          }

          this.log.info(`Successfully restored ${file.path} from backup ${backupPath}`);
          return ok(undefined);
        } catch (error) {
          this.log.error(`Failed to restore backup for ${file.path}`, error);
          return err(toFailure(error, file.path, "WriteFailed"));
        }
      },
      EMPTY_HELD,
    );
  }

  private async parseAndSortBackupFiles(
    filePaths: string[],
    opts?: { includeSize?: boolean },
  ): Promise<ParsedBackupEntry[]> {
    const entries: ParsedBackupEntry[] = [];
    const includeSize = opts?.includeSize ?? false;

    for (const path of filePaths) {
      const basename = Pathing.vaultBasenameOf(path);
      const parsed = parseBackupFilename(basename);
      if (!parsed) continue;

      let size = 0;
      if (includeSize) {
        // Use stat, not a content read, for size.
        const stat = await this.fs.statVaultPath(path);
        size = stat?.size ?? 0;
      }

      entries.push({ path, basename, size, parsed });
    }

    return entries.sort((a, b) => b.parsed.timestamp.getTime() - a.parsed.timestamp.getTime());
  }

  private async loadAllParsedBackups(opts?: {
    includeSize?: boolean;
  }): Promise<ParsedBackupEntry[]> {
    // Use walkVaultDirPaths which works with adapter.list() - safe for .obsidian folder
    const filePaths = await this.fs.walkVaultDirPaths(this.backupDir, {
      recursive: true,
      extensions: ["md"],
    });
    return this.parseAndSortBackupFiles(filePaths, opts);
  }
}
