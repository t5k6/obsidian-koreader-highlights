import {
  type App,
  type CachedMetadata,
  type Debouncer,
  debounce,
  Notice,
  type TAbstractFile,
  type TFile,
} from "obsidian";
import type { CacheManager, IterableCache } from "src/lib/cache";

import { isAbortError } from "src/lib/concurrency";
import { isErr, wrapResult } from "src/lib/core/result";
import { extractUidFromFrontmatter } from "src/lib/core/uidRules";
import type { ImportSourceRow } from "src/lib/database/types";
import type { AppResult } from "src/lib/errors/types";
import { isMarkdownFile, isTFile, isTFolder } from "src/lib/obsidian/typeguards";
import { Pathing } from "src/lib/pathing";
import type KoreaderImporterPlugin from "src/main";
import type { FileSystemService } from "src/services/FileSystemService";
import type { LoggingService } from "src/services/LoggingService";
import type { NoteEditorService } from "src/services/parsing/NoteEditorService";
import type { KoreaderHighlightImporterSettings, SettingsObserver } from "src/types";
import type { NotePersistenceService } from "../NotePersistenceService";
import type { VaultBookScanner } from "../VaultBookScanner";
import type { IndexDatabase } from "./IndexDatabase";
import type { IndexRepository } from "./IndexRepository";

export class IndexCoordinator implements SettingsObserver {
  private readonly log;
  private settings!: KoreaderHighlightImporterSettings;
  private pathCache!: IterableCache<string, string[]>;
  private readonly cacheManager: CacheManager;
  private persistIndexDebounced!: Debouncer<[], void>;
  public debouncedHandleMetadataChange!: Debouncer<[TFile, string, CachedMetadata], void>;

  private readonly recentlyImportedPaths = new Map<string, number>();
  private static readonly RECENT_IMPORT_TTL_MS = 3000;
  /** Synchronous in-memory mirror of all tracked KOReader note vault paths. */
  public readonly trackedNotePaths = new Set<string>();
  private readonly trackedPathsListeners = new Set<() => void>();
  private rebuildController: AbortController | null = null;

  constructor(
    private readonly app: App,
    private readonly plugin: KoreaderImporterPlugin,
    private readonly indexDb: IndexDatabase,
    private readonly noteEditorService: NoteEditorService,
    private readonly fsService: FileSystemService,
    logging: LoggingService,
    cacheManager: CacheManager,
    private readonly vaultBookScanner: VaultBookScanner,
    private readonly indexRepo: IndexRepository,
    private readonly persistence: NotePersistenceService,
  ) {
    this.log = logging.scoped("IndexCoordinator");
    this.settings = this.plugin.settings;
    this.cacheManager = cacheManager;
    this.pathCache = this.cacheManager.createLru("db.path", 2000);

    this.persistIndexDebounced = debounce(() => void this.flushIndex().catch(() => {}), 1500, true);
    this.debouncedHandleMetadataChange = debounce(
      (file: TFile, data: string, cache: CachedMetadata, signal?: AbortSignal) =>
        void this._handleMetadataChange(file, data, cache, signal),
      400,
      true,
    );
  }

  public async startBackgroundRebuild(): Promise<void> {
    // Cancel any existing rebuild before starting a new one.
    if (this.rebuildController) {
      this.rebuildController.abort();
    }

    const controller = new AbortController();
    const signal = controller.signal;

    this.rebuildController = controller;

    // Register the promise and controller with IndexDatabase so that
    // whenRebuildComplete() and cancelRebuild() actually work.
    const rebuildPromise = this.runRebuild(signal);
    this.indexDb.trackRebuild(rebuildPromise, controller);

    return rebuildPromise;
  }

  private async runRebuild(signal: AbortSignal): Promise<void> {
    try {
      // Set initial status
      this.indexDb.setRebuildStatus({
        phase: "rebuilding",
        progress: { current: 0, total: 0 },
      });

      const batchSize = 64; // Same as ParallelIndexProcessor default
      const batch: import("src/types").BookMetadata[] = [];
      const stream = this.vaultBookScanner.scanBooks({
        signal,
        onProgress: (current) => {
          this.indexDb.setRebuildStatus({
            phase: "rebuilding",
            progress: { current, total: 0 },
          });
        },
      });

      for await (const item of stream) {
        if (isErr(item)) {
          // Log scan error but continue rebuilding
          this.log.warn(
            `Scan error during index rebuild: ${item.error.file.path}`,
            item.error.error,
          );
          continue;
        }

        const { metadata } = item.value;
        batch.push(metadata);
        if (batch.length >= batchSize) {
          await this.writeBatchToIndex(batch.splice(0, batch.length));
        }
      }

      // Write remaining items
      if (batch.length > 0) {
        await this.writeBatchToIndex(batch);
      }

      // Success
      this.indexDb.setRebuildStatus({ phase: "complete" });
      this.log.info("Index rebuild completed successfully");
    } catch (e) {
      if (isAbortError(e)) {
        this.indexDb.setRebuildStatus({ phase: "cancelled" });
        this.log.info("Index rebuild was cancelled");
      } else {
        this.indexDb.setRebuildStatus({ phase: "failed", error: e });
        this.log.error("Index rebuild failed", e);
        throw e;
      }
    } finally {
      this.rebuildController = null;
    }
  }

  private async writeBatchToIndex(batch: import("src/types").BookMetadata[]): Promise<void> {
    for (const { key, title, authors, vaultPath } of batch) {
      await this.indexRepo.upsertBookWithInstance({ key, id: null, title, authors }, vaultPath);
      if (vaultPath) {
        this.touchTrackedPath(vaultPath, true);
      }
    }
  }

  public async initialize(): Promise<void> {
    await this.indexDb.whenReady();
    this.registerVaultEvents();

    // Populate the in-memory path mirror for all index states
    try {
      const allPaths = await this.indexRepo.getAllVaultPaths();
      for (const p of allPaths) {
        this.touchTrackedPath(p, true);
      }
    } catch (e) {
      this.log.warn("Failed to populate tracked paths mirror on startup", e);
    }

    if (this.indexDb.getState() === "in_memory") {
      void this.startBackgroundRebuild();
    }
  }

  public onSettingsChanged(
    newSettings: KoreaderHighlightImporterSettings,
    oldSettings?: KoreaderHighlightImporterSettings,
  ): void {
    this.settings = newSettings;
    if (!oldSettings || oldSettings.highlightsFolder !== newSettings.highlightsFolder) {
      this.invalidateIndexCaches();
      if (this.indexDb.getState() === "in_memory") {
        // Cancel any ongoing rebuild for previous settings and start a new one.
        if (this.rebuildController) {
          this.rebuildController.abort();
        }
        void this.startBackgroundRebuild();
      }
    }
  }

  private registerVaultEvents(): void {
    this.plugin.registerEvent(this.app.vault.on("rename", this.handleRename.bind(this)));
    this.plugin.registerEvent(this.app.vault.on("delete", this.handleDelete.bind(this)));
    this.plugin.registerEvent(
      this.app.metadataCache.on("changed", this.debouncedHandleMetadataChange),
    );
  }

  public async handleRename(file: TAbstractFile, oldPath: string): Promise<void> {
    if (isTFolder(file)) {
      await this.indexRepo.handleRenameFolder(oldPath, file.path);
      // Invalidate pathCache after folder rename — cached book keys still
      // point to pre-rename paths, which would make duplicate detection
      // miss existing notes under the renamed folder.
      this.invalidateIndexCaches();
    } else if (isTFile(file)) {
      const key = await this.findKeyByVaultPath(oldPath);
      await this.indexRepo.handleRenameFile(oldPath, file.path);
      // Update tracked paths mirror
      if (this.trackedNotePaths.has(oldPath)) {
        this.touchTrackedPath(oldPath, false);
        this.touchTrackedPath(file.path, true);
      }
      if (key) {
        this.pathCache.delete(key);
      }
    }
  }

  public async handleDelete(file: TAbstractFile): Promise<void> {
    if (isTFile(file)) {
      const pathToDelete = file.path;

      // Check if this file is in the highlights folder and has a UID.
      // Use segment-aware Pathing.isAncestor instead of startsWith to avoid
      // false positives (e.g., "HighlightsBackup/" matching "Highlights/").
      if (
        this.settings.highlightsFolder &&
        Pathing.isAncestor(
          Pathing.toVaultPath(this.settings.highlightsFolder),
          Pathing.toVaultPath(pathToDelete),
        )
      ) {
        // Try to get UID from metadata cache (fast, no file I/O).
        // Route through extractUidFromFrontmatter so the UID is canonicalized
        // (trimmed/lowercased) before it is compared against active UIDs and
        // used as a snapshot key.
        const cache = this.app.metadataCache.getFileCache(file);
        const uid = extractUidFromFrontmatter(cache?.frontmatter as Record<string, unknown>);

        if (uid) {
          // Record deletion for threshold tracking
          this.persistence.recordDeletion();

          // Fire-and-forget: Eagerly attempt to delete snapshot if orphaned
          // This doesn't block the vault event
          void this.persistence.deleteSnapshotIfOrphaned(uid, this.settings.highlightsFolder);
        }
      }

      this.touchTrackedPath(pathToDelete, false);
      const key = await this.findKeyByVaultPath(pathToDelete);
      const sourcePath = await this.indexRepo.deleteNoteAndResetSource(pathToDelete);
      if (sourcePath) {
        this.log.info(
          `Reset import status for source '${sourcePath}' due to deletion of note '${pathToDelete}'`,
        );
      }
      if (key) {
        this.pathCache.delete(key);
      }
    } else if (isTFolder(file)) {
      await this.indexRepo.deleteInstancesInFolder(file.path);
      // For folders, invalidate all as it may affect multiple entries
      this.invalidateIndexCaches();
    }
  }

  private shouldSkipMetadataUpdate(path: string): boolean {
    const expiresAt = this.recentlyImportedPaths.get(path);
    if (expiresAt === undefined) return false;
    if (expiresAt <= Date.now()) {
      this.recentlyImportedPaths.delete(path);
      return false;
    }
    return true;
  }

  /**
   * Mark a path as recently imported using lazy expiry instead of one timer per
   * import (large imports used to schedule hundreds of un-cancellable timers).
   */
  private markRecentlyImported(path: string): void {
    const now = Date.now();
    if (this.recentlyImportedPaths.size > 1000) {
      for (const [trackedPath, expiresAt] of this.recentlyImportedPaths) {
        if (expiresAt <= now) this.recentlyImportedPaths.delete(trackedPath);
      }
    }
    this.recentlyImportedPaths.set(path, now + IndexCoordinator.RECENT_IMPORT_TTL_MS);
  }

  private async _handleMetadataChange(
    file: TFile,
    _data: string,
    _cache: CachedMetadata,
    signal?: AbortSignal,
  ): Promise<void> {
    if (this.shouldSkipMetadataUpdate(file.path)) {
      this.log.info(`Skipping metadata update for recently imported file: ${file.path}`);
      return;
    }

    try {
      signal?.throwIfAborted();
      if (
        !isMarkdownFile(file) ||
        !this.settings.highlightsFolder ||
        !Pathing.isAncestor(
          Pathing.toVaultPath(this.settings.highlightsFolder),
          Pathing.toVaultPath(file.path),
        )
      ) {
        return;
      }

      const metadata = await this.noteEditorService.extractMetadata(file);

      if (!metadata) {
        const { changed, oldKey } = await this.indexRepo.deleteInstanceForFile(file.path);
        if (changed && oldKey) {
          this.pathCache.delete(oldKey);
          this.touchTrackedPath(file.path, false);
        }
      } else {
        const { changed, oldKey, newKey } = await this.indexRepo.upsertFromMetadata(file.path, {
          key: metadata.key,
          title: metadata.title,
          authors: metadata.authors,
        });
        if (changed) {
          if (oldKey) this.pathCache.delete(oldKey);
          if (newKey) this.pathCache.delete(newKey);
          this.touchTrackedPath(file.path, true);
        }
      }
    } catch (e) {
      if (!isAbortError(e)) {
        this.log.warn("Failed handling metadata change", e);
      }
    }
  }

  public async getImportSource(path: string): Promise<ImportSourceRow | null> {
    await this.indexDb.whenReady();
    return this.indexRepo.getByPath(path);
  }

  public async getImportSourceSafe(path: string): Promise<AppResult<ImportSourceRow | null>> {
    return wrapResult(
      async () => {
        await this.indexDb.whenReady();
        return this.indexRepo.getByPath(path);
      },
      (e) =>
        ({
          kind: "DbOperationFailed",
          operation: "getImportSource",
          cause: e,
        }) as const,
    );
  }

  public async recordImportSuccess(params: {
    path: string;
    mtime: number;
    size: number;
    newestAnnotationTs: string | null;
    bookKey?: string | null;
    md5?: string | null;
    vaultPath?: string | null;
    title?: string;
    authors?: string;
    identifiers?: readonly { scheme: string; value: string }[] | null;
  }): Promise<void> {
    await this.indexRepo.recordImportSuccess(params);

    if (params.bookKey) {
      this.pathCache.delete(params.bookKey);
    }

    if (params.vaultPath) {
      this.touchTrackedPath(params.vaultPath, true);
      // TTL guards against redundant metadata updates triggered by the import itself.
      this.markRecentlyImported(params.vaultPath);
    }
  }

  public async recordImportSuccessSafe(params: {
    path: string;
    mtime: number;
    size: number;
    newestAnnotationTs: string | null;
    bookKey?: string | null;
    md5?: string | null;
    vaultPath?: string | null;
    title?: string;
    authors?: string;
    identifiers?: readonly { scheme: string; value: string }[] | null;
  }): Promise<AppResult<void>> {
    return wrapResult(
      async () => {
        await this.indexRepo.recordImportSuccess(params);

        if (params.bookKey) {
          this.pathCache.delete(params.bookKey);
        }

        if (params.vaultPath) {
          this.touchTrackedPath(params.vaultPath, true);
          this.markRecentlyImported(params.vaultPath);
        }
      },
      (e) =>
        ({
          kind: "DbOperationFailed",
          operation: "recordImportSuccess",
          cause: e,
        }) as const,
    );
  }

  public async recordImportFailure(path: string, error: unknown): Promise<void> {
    await this.indexRepo.recordImportFailure(path, error);
  }

  public async recordImportFailureSafe(path: string, error: unknown): Promise<AppResult<void>> {
    return wrapResult(
      () => this.indexRepo.recordImportFailure(path, error),
      (e) =>
        ({
          kind: "DbOperationFailed",
          operation: "recordImportFailure",
          cause: e,
        }) as const,
    );
  }

  public async deleteImportSource(path: string): Promise<void> {
    await this.indexRepo.deleteByPath(path);
  }

  public async deleteImportSourceSafe(path: string): Promise<AppResult<void>> {
    return wrapResult(
      () => this.indexRepo.deleteByPath(path),
      (e) =>
        ({
          kind: "DbOperationFailed",
          operation: "deleteImportSource",
          cause: e,
        }) as const,
    );
  }

  public async clearImportSource(): Promise<void> {
    await this.indexRepo.clearAll();
  }

  public async clearImportSourceSafe(): Promise<AppResult<void>> {
    return wrapResult(
      () => this.indexRepo.clearAll(),
      (e) =>
        ({
          kind: "DbOperationFailed",
          operation: "clearImportSource",
          cause: e,
        }) as const,
    );
  }

  public async findExistingBookFiles(bookKey: string): Promise<string[]> {
    const cached = this.pathCache.get(bookKey);
    if (cached) return cached;

    await this.indexDb.whenReady();
    const paths = await this.indexRepo.findPathsByKey(bookKey);
    this.pathCache.set(bookKey, paths);
    return paths;
  }

  public async upsertBook(
    id: number | null,
    key: string,
    title: string,
    authors: string,
    vaultPath?: string,
  ): Promise<void> {
    await this.indexRepo.upsertBookWithInstance({ key, id, title, authors }, vaultPath);
    this.pathCache.delete(key);
    if (vaultPath) {
      this.touchTrackedPath(vaultPath, true);
    }
  }

  public async findKeyByVaultPath(vaultPath: string): Promise<string | null> {
    try {
      await this.indexDb.whenReady();
      const key = await this.indexRepo.findKeyByPath(vaultPath);
      return key ?? null;
    } catch (error) {
      this.log.warn(`Failed to find book key for path ${vaultPath}: ${error}`);
      return null;
    }
  }

  public async deleteBookInstanceByPath(vaultPath: string): Promise<void> {
    this.touchTrackedPath(vaultPath, false);
    const key = await this.findKeyByVaultPath(vaultPath);
    const changed = await this.indexRepo.deleteInstanceByPath(vaultPath);
    if (changed && key) this.pathCache.delete(key);
  }

  public async latestSourceForBook(bookKey: string): Promise<string | null> {
    await this.indexDb.whenReady();
    const raw = await this.indexRepo.latestSourceForBook(bookKey);
    return raw ? Pathing.stripRootFromDevicePath(raw) : null;
  }

  public async getImportSourcesByMd5(
    md5: string,
  ): Promise<Array<{ source_path: string; book_key: string | null; md5: string | null }>> {
    await this.indexDb.whenReady();
    return this.indexRepo.getImportSourcesByMd5(md5);
  }

  public async getImportSourcesByIdentifier(
    scheme: string,
    value: string,
  ): Promise<Array<{ source_path: string; book_key: string | null }>> {
    await this.indexDb.whenReady();
    return this.indexRepo.getImportSourcesByIdentifier(scheme, value);
  }

  public async deleteIndexFile(): Promise<void> {
    this.log.warn("Deleting persistent index database file.");
    await this.indexDb.dispose();
    this.pathCache.clear();
    for (const p of [...this.trackedNotePaths]) {
      this.touchTrackedPath(p, false);
    }
    try {
      const dbPath = this.fsService.joinPluginDataPath("index.db");
      const exists = await this.fsService.vaultExists(dbPath);
      if (!isErr(exists) && exists.value) {
        const rm = await this.fsService.removeVaultPath(dbPath);
        if (isErr(rm)) throw rm.error as any;
        this.log.info("Successfully deleted index file.");
      }
    } catch (e) {
      this.log.error("Failed to delete index file", e as Error);
    }
  }

  /**
   * Check whether a vault path belongs to a tracked KOReader note.
   * Synchronous — uses the in-memory path mirror.
   */
  public hasFile(path: string): boolean {
    return this.trackedNotePaths.has(path);
  }

  /**
   * Subscribes to changes of the tracked-paths mirror. Returns an unsubscribe
   * function. Listeners fire (unbuffered) whenever paths are added or removed.
   */
  public onTrackedPathsChanged(listener: () => void): () => void {
    this.trackedPathsListeners.add(listener);
    return () => this.trackedPathsListeners.delete(listener);
  }

  /** Single mutation point for the mirror so listeners always stay in sync. */
  private touchTrackedPath(path: string, present: boolean): void {
    const existed = this.trackedNotePaths.has(path);
    if (present === existed) return;
    if (present) {
      this.trackedNotePaths.add(path);
    } else {
      this.trackedNotePaths.delete(path);
    }
    for (const listener of this.trackedPathsListeners) {
      try {
        listener();
      } catch (e) {
        this.log.warn("trackedNotePaths listener threw", e);
      }
    }
  }

  public invalidateIndexCaches(): void {
    try {
      this.pathCache.clear();
      this.log.info("Index path cache invalidated");
    } catch (e) {
      this.log.warn("Error invalidating index caches", e);
    }
  }

  public async flushIndex(): Promise<void> {
    this.persistIndexDebounced.cancel();
    const result = await this.indexDb.flush();
    if (isErr(result)) {
      this.log.error("Failed to flush index", result.error);
      new Notice(`Failed to save index: ${result.error}`, 8000);
      throw result.error;
    }
  }

  public async flushIndexSafe(): Promise<AppResult<void>> {
    this.persistIndexDebounced.cancel();
    return this.indexDb.flush();
  }

  public isRebuildingIndex(): boolean {
    return this.indexDb.getState() === "in_memory" && this.indexDb.isRebuilding();
  }

  public async whenRebuildComplete(): Promise<void> {
    if (this.indexDb.getState() !== "in_memory") return;
    await this.indexDb.whenRebuildComplete();
  }

  public async whenReady(): Promise<void> {
    await this.indexDb.whenFullyReady();
  }

  public isReady(): boolean {
    if (!this.indexDb.isReady()) return false;
    if (this.indexDb.getState() === "in_memory" && this.indexDb.isRebuilding()) {
      return false;
    }
    return true;
  }

  public getIndexState(): "persistent" | "in_memory" | "unavailable" {
    return this.indexDb.getState();
  }

  public isIndexPersistent(): boolean {
    return this.indexDb.getState() === "persistent";
  }
}
