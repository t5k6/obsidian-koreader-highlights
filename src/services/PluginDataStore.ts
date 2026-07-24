import type { Plugin } from "obsidian";
import { Mutex } from "src/lib/concurrency/concurrency";
import { err, isErr, ok, type Result } from "src/lib/core/result";
import type { AppFailure } from "src/lib/errors/types";
import type { FileSystemService } from "src/services/FileSystemService";
import type { LoggingService } from "src/services/LoggingService";
import type { KoreaderHighlightImporterSettings, PluginData } from "src/types";
import { normalizePluginData, normalizeSettings } from "../lib/core/settingsSchema";

export class PluginDataStore {
  private readonly mutex = new Mutex();
  private cached: PluginData | null = null;

  constructor(
    _plugin: Plugin,
    private fs: FileSystemService,
    private log: LoggingService,
  ) {}

  private dataPath(): string {
    return "data.json";
  }
  private backupPath(): string {
    return "data.json.bak";
  }

  public async load(): Promise<PluginData> {
    return this.mutex.lock(async () => {
      if (this.cached) return this.cached;

      const ensured = await this.fs.ensurePluginDataDir();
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
    });
  }

  private normalize = normalizePluginData;

  public async save(data: PluginData): Promise<Result<void, AppFailure>> {
    return this.mutex.lock(async () => {
      const ensured = await this.fs.ensurePluginDataDir();
      if (isErr(ensured)) {
        const error = ensured.error;
        this.log.warn("PluginDataStore: failed to ensure plugin data dir before save", error);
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
    });
  }

  /**
   * Atomically saves new settings. The entire load-transform-save cycle is
   * serialized under the mutex to prevent lost updates from concurrent calls.
   */
  public async saveSettings(
    newSettings: KoreaderHighlightImporterSettings,
  ): Promise<Result<PluginData, AppFailure>> {
    return this.mutex.lock(async () => {
      const curr = this.cached ?? (await this.loadUnderLock());
      const next: PluginData = {
        ...curr,
        settings: normalizeSettings(newSettings),
      };
      const saveResult = await this.saveUnderLock(next);
      if (isErr(saveResult)) {
        return err(saveResult.error);
      }
      return ok(next);
    });
  }

  /**
   * Atomically updates settings via an updater function. The entire
   * load-transform-save cycle is serialized under the mutex.
   */
  public async updateSettings(
    updater: (
      current: KoreaderHighlightImporterSettings,
    ) => Partial<KoreaderHighlightImporterSettings>,
  ): Promise<Result<PluginData, AppFailure>> {
    return this.mutex.lock(async () => {
      const curr = this.cached ?? (await this.loadUnderLock());
      const newPartial = updater(curr.settings);
      const nextSettings = { ...curr.settings, ...newPartial };
      const next: PluginData = {
        ...curr,
        settings: normalizeSettings(nextSettings),
      };
      const saveResult = await this.saveUnderLock(next);
      if (isErr(saveResult)) {
        return err(saveResult.error);
      }
      return ok(next);
    });
  }

  /**
   * Load data while already holding the mutex. Internal use only.
   */
  private async loadUnderLock(): Promise<PluginData> {
    if (this.cached) return this.cached;

    const ensured = await this.fs.ensurePluginDataDir();
    if (isErr(ensured)) {
      this.log.warn("PluginDataStore: failed to ensure plugin data dir", ensured.error);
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
   * Save data while already holding the mutex. Internal use only.
   */
  private async saveUnderLock(data: PluginData): Promise<Result<void, AppFailure>> {
    const ensured = await this.fs.ensurePluginDataDir();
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
