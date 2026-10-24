import type { Plugin } from "obsidian";
import { EMPTY_HELD, type HeldLocks, LockKeys, type LockManager } from "src/lib/concurrency";
import { err, isErr, ok, type Result } from "src/lib/core/result";
import type { AppFailure } from "src/lib/errors/types";
import type { FileSystemService } from "src/services/FileSystemService";
import type { LoggingService } from "src/services/LoggingService";
import type { KoreaderHighlightImporterSettings, PluginData } from "src/types";
import { normalizePluginData, normalizeSettings } from "../lib/core/settingsSchema";

/**
 * Owns `data.json` / `data.json.bak` and the in-memory cache.
 *
 * Every read-modify-write of the cache runs under `plugin-data:global`, so two
 * concurrent `updateSettings` calls cannot lose each other's changes. The byte
 * layer nests legally underneath: `dir:` (90) for the folder, `vault:` (60) for
 * each file.
 */
export class PluginDataStore {
  private cached: PluginData | null = null;

  constructor(
    _plugin: Plugin,
    private fs: FileSystemService,
    private log: LoggingService,
    private locks: LockManager,
  ) {}

  private dataPath(): string {
    return "data.json";
  }
  private backupPath(): string {
    return "data.json.bak";
  }

  public async load(): Promise<PluginData> {
    return this.locks.withKey(LockKeys.pluginData(), (held) => this.loadLocked(held), EMPTY_HELD);
  }

  private normalize = normalizePluginData;

  public async save(data: PluginData): Promise<Result<void, AppFailure>> {
    return this.locks.withKey(
      LockKeys.pluginData(),
      (held) => this.saveLocked(held, data),
      EMPTY_HELD,
    );
  }

  /**
   * Atomically saves new settings. The entire load-transform-save cycle runs in
   * one `plugin-data:global` section, so concurrent callers cannot lose updates.
   */
  public async saveSettings(
    newSettings: KoreaderHighlightImporterSettings,
  ): Promise<Result<PluginData, AppFailure>> {
    return this.locks.withKey(
      LockKeys.pluginData(),
      async (held) => {
        const curr = this.cached ?? (await this.loadLocked(held));
        const next: PluginData = {
          ...curr,
          settings: normalizeSettings(newSettings),
        };
        const saveResult = await this.saveLocked(held, next);
        if (isErr(saveResult)) {
          return err(saveResult.error);
        }
        return ok(next);
      },
      EMPTY_HELD,
    );
  }

  /**
   * Atomically updates settings via an updater function. The entire
   * load-transform-save cycle runs in one `plugin-data:global` section.
   */
  public async updateSettings(
    updater: (
      current: KoreaderHighlightImporterSettings,
    ) => Partial<KoreaderHighlightImporterSettings>,
  ): Promise<Result<PluginData, AppFailure>> {
    return this.locks.withKey(
      LockKeys.pluginData(),
      async (held) => {
        const curr = this.cached ?? (await this.loadLocked(held));
        const newPartial = updater(curr.settings);
        const nextSettings = { ...curr.settings, ...newPartial };
        const next: PluginData = {
          ...curr,
          settings: normalizeSettings(nextSettings),
        };
        const saveResult = await this.saveLocked(held, next);
        if (isErr(saveResult)) {
          return err(saveResult.error);
        }
        return ok(next);
      },
      EMPTY_HELD,
    );
  }

  /**
   * Load data while already holding `plugin-data:global`. Internal use only.
   */
  private async loadLocked(held: HeldLocks): Promise<PluginData> {
    held.assertHolds(LockKeys.pluginData(), "PluginDataStore.loadLocked");
    if (this.cached) return this.cached;

    const ensured = await this.fs.ensurePluginDataDir(held);
    if (isErr(ensured)) {
      // Type-safe error access
      const error = ensured.error;
      this.log.warn("PluginDataStore: failed to ensure plugin data dir", error);
    }

    let data = await this.fs.tryReadPluginDataJson(this.dataPath());
    if (!data) {
      this.log.warn("PluginDataStore: data.json unreadable, trying backup.");
      data = await this.fs.tryReadPluginDataJson(this.backupPath());
    }
    if (!data) {
      this.log.warn("PluginDataStore: No valid data found. Using defaults.");
      data = {};
    }

    const normalized = this.normalize(data);
    this.cached = normalized;
    return normalized;
  }

  /**
   * Save data while already holding `plugin-data:global`. Internal use only.
   */
  private async saveLocked(held: HeldLocks, data: PluginData): Promise<Result<void, AppFailure>> {
    held.assertHolds(LockKeys.pluginData(), "PluginDataStore.saveLocked");
    const ensured = await this.fs.ensurePluginDataDir(held);
    if (isErr(ensured)) {
      this.log.warn("PluginDataStore: failed to ensure plugin data dir before save", ensured.error);
    }

    const primaryResult = await this.fs.writePluginDataJsonAtomic(this.dataPath(), data);
    if (isErr(primaryResult)) {
      this.log.error("PluginDataStore: failed to save primary data.json", primaryResult.error);
      return err(primaryResult.error);
    }

    const backupResult = await this.fs.writePluginDataJsonAtomic(this.backupPath(), data);
    if (isErr(backupResult)) {
      this.log.warn("PluginDataStore: failed to update backup", backupResult.error);
    }

    this.cached = data;
    return ok(void 0);
  }
}
