import type { TFile } from "obsidian";
import {
  EMPTY_HELD,
  getOptimalConcurrency,
  type HeldLocks,
  LockKeys,
  type LockManager,
  runPool,
} from "src/lib/concurrency";
import { err, isErr, ok, type Result } from "src/lib/core/result";
import { normalizeUid } from "src/lib/core/uidRules";
import type { AppFailure } from "src/lib/errors/types";
import { Pathing } from "src/lib/pathing";
import {
  composeSnapshotContent,
  computeSnapshotHash,
  legacySnapshotPathFor,
  snapshotErrors,
  snapshotPathForUid,
  verifySnapshotIntegrity,
} from "src/lib/snapshotCore";
import type { Warnings } from "src/services/import/types";
import { notifyOnFsError } from "src/services/interaction/notificationUtils";
import type { FileSystemService } from "../../FileSystemService";
import type { LoggingService } from "../../LoggingService";
import type { VaultBookScanner } from "../VaultBookScanner";

/**
 * Owns the snapshot history store: UID-keyed baseline files (`snapshots/<uid>.md`)
 * used as the 3-way merge base, including integrity verification, legacy path-hash
 * migration, orphan garbage collection, and the eager orphan check.
 */
export class SnapshotStore {
  private readonly log;
  private readonly snapshotDir: string;
  private isGCRunning = false;
  private deletionsSinceLastGC = 0;

  constructor(
    private readonly fs: FileSystemService,
    loggingService: LoggingService,
    private readonly locks: LockManager,
    private readonly vaultScanner: VaultBookScanner,
  ) {
    this.log = loggingService.scoped("SnapshotStore");
    this.snapshotDir = this.fs.joinPluginDataPath("snapshots");
  }

  private withSnapshotLock<T>(
    uid: string,
    task: (held: HeldLocks) => Promise<T>,
    parent: HeldLocks,
  ): Promise<T> {
    return this.locks.withKey(LockKeys.snapshot(uid), task, parent);
  }

  /**
   * Attempts to write the snapshot for a note, recording a warning on failure.
   * @returns true when the snapshot was created successfully.
   */
  public async tryCreateSnapshot(
    file: TFile,
    uid: string,
    content: string,
    warnings: Warnings,
    failureMessage: string,
    parent: HeldLocks,
  ): Promise<boolean> {
    const snapshotResult = await this.createFromContent(uid, content, file.path, parent);
    if (isErr(snapshotResult)) {
      warnings.add("SNAPSHOT_FAILED", failureMessage);
      return false;
    }
    return true;
  }

  public async createFromContent(
    uid: string,
    content: string,
    vaultPath?: string,
    parent: HeldLocks = EMPTY_HELD,
  ): Promise<Result<void, AppFailure>> {
    return this.createSnapshotCore(null, uid, async () => content, vaultPath, parent);
  }

  public async readById(uid: string): Promise<Result<string, AppFailure>> {
    return this.read(uid);
  }

  public async migrateSingleLegacySnapshot(
    file: TFile,
    uid: string,
  ): Promise<Result<void, AppFailure>> {
    const legacyPath = legacySnapshotPathFor(this.snapshotDir, file.path);

    return this.withSnapshotLock(
      uid,
      async (held) => {
        const legacyExistsRes = await this.fs.vaultExists(legacyPath);
        if (isErr(legacyExistsRes) || !legacyExistsRes.value) {
          return ok(undefined);
        }

        // If a snapshot for the UID already exists, just remove legacy and exit.
        if (await this.exists(uid)) {
          const rm = await this.fs.removeVaultPath(legacyPath);
          if (isErr(rm)) {
            this.log.warn(`Failed to remove legacy snapshot at ${legacyPath}`, rm.error);
          }
          return ok(undefined);
        }

        const readRes = await this.fs.readVaultText(legacyPath);
        if (isErr(readRes)) {
          return err(snapshotErrors.readFailed(`Failed to read legacy snapshot`, readRes.error));
        }

        const writeRes = await this.writeLocked(held, uid, readRes.value);
        if (isErr(writeRes)) {
          return writeRes;
        }

        const rm = await this.fs.removeVaultPath(legacyPath);
        if (isErr(rm)) {
          this.log.warn(`Failed to remove legacy snapshot at ${legacyPath}`, rm.error);
        }

        return ok(undefined);
      },
      EMPTY_HELD,
    );
  }

  public async exists(uid: string): Promise<boolean> {
    const path = snapshotPathForUid(this.snapshotDir, uid).fullPath;
    const res = await this.fs.vaultExists(path);

    if (isErr(res)) {
      // NotFound -> no snapshot; other errors logged but treated as "no snapshot"
      if (res.error.kind !== "NotFound") {
        this.log.warn(`Failed to check snapshot existence at ${path}`, res.error);
      }
      return false;
    }

    return Boolean(res.value);
  }

  public async read(uid: string): Promise<Result<string, AppFailure>> {
    const path = snapshotPathForUid(this.snapshotDir, uid).fullPath;
    const r = await this.fs.readVaultText(path);
    if (isErr(r)) {
      const e = r.error;
      return e?.kind === "NotFound"
        ? err(snapshotErrors.snapshotMissing(`No snapshot at ${path}`))
        : err(snapshotErrors.readFailed(`Failed to read ${path}`, r.error));
    }
    const verifyResult = verifySnapshotIntegrity(r.value, { path });
    if (isErr(verifyResult)) {
      const error = verifyResult.error;
      this.log.warn(`Snapshot integrity check failed for ${path}: ${error.kind}`, error);
    }
    return verifyResult;
  }

  public async write(
    uid: string,
    body: string,
    vaultPath?: string,
    parent: HeldLocks = EMPTY_HELD,
  ): Promise<Result<void, AppFailure>> {
    return this.withSnapshotLock(
      uid,
      (held) => this.writeLocked(held, uid, body, vaultPath),
      parent,
    );
  }

  /**
   * The body of {@link write}, for callers that already hold `snapshot:<uid>`.
   */
  public async writeLocked(
    held: HeldLocks,
    uid: string,
    body: string,
    vaultPath?: string,
  ): Promise<Result<void, AppFailure>> {
    held.assertHolds(LockKeys.snapshot(uid), "SnapshotStore.writeLocked");
    const path = snapshotPathForUid(this.snapshotDir, uid).fullPath;
    const hash = computeSnapshotHash(body);
    const content = composeSnapshotContent(hash, body, {
      uid,
      vaultPath,
      createdAt: Date.now(),
    });
    const writeResult = await notifyOnFsError(this.fs.writeVaultTextAtomic(path, content, held), {
      onceKey: "snapshotsWritable",
    });
    return isErr(writeResult)
      ? err(
          snapshotErrors.writeFailed(`Failed to write snapshot for UID ${uid}`, writeResult.error),
        )
      : ok(undefined);
  }

  public async remove(
    uid: string,
    parent: HeldLocks = EMPTY_HELD,
  ): Promise<Result<void, AppFailure>> {
    return this.withSnapshotLock(uid, (held) => this.removeLocked(held, uid), parent);
  }

  /**
   * The body of {@link remove}, for callers that already hold `snapshot:<uid>`.
   */
  public async removeLocked(held: HeldLocks, uid: string): Promise<Result<void, AppFailure>> {
    held.assertHolds(LockKeys.snapshot(uid), "SnapshotStore.removeLocked");
    const path = snapshotPathForUid(this.snapshotDir, uid).fullPath;
    const res = await this.fs.removeVaultPath(path);
    return isErr(res)
      ? err(snapshotErrors.writeFailed(`Failed to remove ${path}`, res.error))
      : ok(undefined);
  }

  private async createSnapshotCore(
    targetFile: TFile | null,
    uid: string,
    contentProvider: () => Promise<string>,
    vaultPath: string | undefined,
    parent: HeldLocks,
  ): Promise<Result<void, AppFailure>> {
    if (!uid) {
      return err(snapshotErrors.uidMissing("Cannot create snapshot with empty UID."));
    }

    return this.withSnapshotLock(
      uid,
      async (held) => {
        try {
          const content = await contentProvider();
          const path = vaultPath ?? targetFile?.path;
          return this.writeLocked(held, uid, content, path);
        } catch (e) {
          const path = targetFile?.path ?? `UID ${uid}`;
          this.log.error(`Failed to get content for snapshot of ${path}`, e);
          return err(
            snapshotErrors.readFailed(`Failed to read content for snapshot of ${path}`, e),
          );
        }
      },
      parent,
    );
  }

  public async collectOrphanedSnapshots(highlightsFolder: string): Promise<{
    scanned: number;
    deleted: number;
    failed: number;
  }> {
    if (this.isGCRunning) {
      this.log.info("Snapshot GC is already in progress. Skipping concurrent run.");
      return { scanned: 0, deleted: 0, failed: 0 };
    }
    this.isGCRunning = true;
    try {
      // Delegate to the private core implementation
      const result = await this.executeOrphanSweep(highlightsFolder);
      // Reset deletion counter after successful GC
      this.deletionsSinceLastGC = 0;
      return result;
    } finally {
      this.isGCRunning = false;
    }
  }

  /**
   * Get the number of deletions since the last GC run.
   * Used to determine if an immediate GC should be triggered.
   */
  public getDeletionsSinceLastGC(): number {
    return this.deletionsSinceLastGC;
  }

  /**
   * Increment the deletion counter. Called when a note is deleted.
   * This helps trigger GC more frequently when many deletions occur.
   */
  public recordDeletion(): void {
    this.deletionsSinceLastGC++;
  }

  /**
   * Eagerly delete a snapshot if it's confirmed to be orphaned.
   * This is an optimization for the common case of single-note deletions.
   *
   * Strategy:
   * 1. Quick scan of highlights folder using metadata cache (fast, no file I/O)
   * 2. If UID not found in any note, delete the snapshot
   * 3. Fire-and-forget: errors are logged but don't block the caller
   *
   * @param uid - The UID to check and potentially delete
   * @param highlightsFolder - The folder to scan for active notes
   */
  public async deleteSnapshotIfOrphaned(uid: string, highlightsFolder: string): Promise<void> {
    try {
      const isActive = await this.vaultScanner.isUidActive(uid, highlightsFolder);
      if (isActive) {
        this.log.info(`Snapshot ${uid} is not orphaned.`);
        return;
      }

      this.log.info(`Eagerly deleting orphaned snapshot for UID ${uid} (not found in vault)`);

      const deleteResult = await this.remove(uid);
      if (isErr(deleteResult)) {
        this.log.warn(`Failed to eagerly delete orphaned snapshot ${uid}`, deleteResult.error);
      } else {
        this.log.info(`Successfully deleted orphaned snapshot ${uid}`);
      }
    } catch (error) {
      // Don't throw - this is a best-effort optimization
      this.log.warn(`Error during eager snapshot deletion for UID ${uid}`, error);
    }
  }

  private async executeOrphanSweep(highlightsFolder: string): Promise<{
    scanned: number;
    deleted: number;
    failed: number;
  }> {
    const summary = { scanned: 0, deleted: 0, failed: 0 };
    this.log.info("Starting orphaned snapshot garbage collection...");

    try {
      const activeUids = await this.vaultScanner.getAllActiveUids(highlightsFolder);
      this.log.info(`Mark phase complete. Found ${activeUids.size} active UIDs.`);

      // --- SWEEP PHASE ---
      const listResult = await this.fs.listVaultDir(this.snapshotDir);
      if (isErr(listResult)) {
        this.log.error("Failed to list snapshot directory during GC", listResult.error);
        return summary; // Abort on failure to list
      }

      const snapshotFiles = listResult.value.files;
      summary.scanned = snapshotFiles.length;

      const orphansToDelete = snapshotFiles.filter((fileName) => {
        if (!fileName.endsWith(".md")) return false;
        // Normalize the filename before comparing to the (canonical) active
        // UID set, so snapshots written with a non-canonical value in the past
        // are not falsely treated as orphaned.
        const uid = normalizeUid(fileName.slice(0, -3)); // remove .md
        return uid !== undefined && !activeUids.has(uid);
      });

      if (orphansToDelete.length === 0) {
        this.log.info("Sweep phase complete. No orphaned snapshots found.");
        return summary;
      }

      this.log.info(`Sweep phase: Found ${orphansToDelete.length} orphaned snapshots to delete.`);

      const concurrency = getOptimalConcurrency({ min: 1, max: 4 });
      const resultsStream = runPool(
        orphansToDelete,
        async (fileName: string) => {
          const fullPath = Pathing.joinVaultPath(this.snapshotDir, fileName);
          const removeResult = await this.fs.removeVaultPath(fullPath);
          if (isErr(removeResult)) {
            this.log.warn(`Failed to delete orphaned snapshot ${fullPath}`, removeResult.error);
            return "failed";
          }
          return "deleted";
        },
        { concurrency },
      );

      for await (const result of resultsStream) {
        if (result.ok) {
          if (result.value === "deleted") summary.deleted++;
          else if (result.value === "failed") summary.failed++;
        }
      }

      this.log.info(
        `Snapshot GC complete. Scanned: ${summary.scanned}, Deleted: ${summary.deleted}, Failed: ${summary.failed}`,
      );
      return summary;
    } catch (error) {
      this.log.error("Failed to scan vault for active UIDs during snapshot GC", error);
      return summary; // Abort on failure to scan
    }
  }
}
