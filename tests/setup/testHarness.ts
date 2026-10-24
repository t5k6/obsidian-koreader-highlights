import { parseYaml, stringifyYaml, type TFile } from "obsidian";
import { DIContainer } from "src/core/DIContainer";
import { registerServices } from "src/core/registerServices";
import {
  APP_TOKEN,
  INTERACTION_SERVICE_TOKEN,
  PLUGIN_TOKEN,
  SETTINGS_TOKEN,
  VAULT_TOKEN,
} from "src/core/tokens";
import { CacheManager } from "src/lib/cache";
import {
  EMPTY_HELD,
  type HeldLocks,
  LockManager,
  type LockManagerOptions,
} from "src/lib/concurrency/LockManager";
import type { Logger } from "src/lib/core/Logger";
import { DEFAULT_SETTINGS } from "src/lib/core/settingsSchema";
import { Pathing } from "src/lib/pathing";
import { DeviceService } from "src/services/device/DeviceService";
import { FileSystemService } from "src/services/FileSystemService";
import type { ExecutorIO } from "src/services/import/types";
import type { InteractionService } from "src/services/interaction/InteractionService";
import { LoggingService } from "src/services/LoggingService";
import { TemplateManager } from "src/services/parsing/TemplateManager";
import { SqlJsManager } from "src/services/SqlJsManager";
import { IndexDatabase } from "src/services/vault/index/IndexDatabase";
import { MergeHandler } from "src/services/vault/MergeHandler";
import { NotePersistenceService } from "src/services/vault/NotePersistenceService";
import type { KoreaderHighlightImporterSettings } from "src/types";
import { expect, vi } from "vitest";

// =============================================================================
// TEST ASSERTIONS - Fluent API for common test assertions
// =============================================================================

/**
 * Fluent assertion API for test harness.
 * Provides chainable, readable assertions for common test scenarios.
 *
 * @example
 * harness.assert()
 *   .fileExists("note.md")
 *   .frontmatterMatches("note.md", { title: "Book" })
 *   .fileContains("note.md", "highlight text")
 *   .noErrors();
 */
export class TestAssertions {
  constructor(private harness: TestHarness) {}

  // --- File Existence ---

  /** Assert that a file exists in the vault */
  fileExists(path: string): this {
    const normPath = Pathing.toVaultPath(path);
    const exists = this.harness.vaultMock.files.has(normPath);
    expect(exists, `Expected file "${path}" to exist in vault`).toBe(true);
    return this;
  }

  /** Assert that a file does NOT exist in the vault */
  fileNotExists(path: string): this {
    const normPath = Pathing.toVaultPath(path);
    const exists = this.harness.vaultMock.files.has(normPath);
    expect(exists, `Expected file "${path}" to NOT exist in vault`).toBe(false);
    return this;
  }

  // --- File Content ---

  /** Assert that a file contains specific text */
  fileContains(path: string, text: string): this {
    const content = this.harness.expectFileContent(path);
    expect(content, `Expected file "${path}" to contain "${text}"`).toContain(text);
    return this;
  }

  /** Assert that a file does NOT contain specific text */
  fileNotContains(path: string, text: string): this {
    const content = this.harness.expectFileContent(path);
    expect(content, `Expected file "${path}" to NOT contain "${text}"`).not.toContain(text);
    return this;
  }

  /** Assert that file content matches exactly */
  fileContentEquals(path: string, expected: string): this {
    const content = this.harness.expectFileContent(path);
    expect(content).toBe(expected);
    return this;
  }

  // --- Frontmatter Assertions ---

  /** Assert that a file has frontmatter */
  hasFrontmatter(path: string): this {
    const content = this.harness.expectFileContent(path);
    const match = content.match(/^---\n([\s\S]+?)\n---/);
    expect(match, `Expected file "${path}" to have frontmatter`).toBeTruthy();
    return this;
  }

  /** Assert that a file has a specific frontmatter key */
  frontmatterHasKey(path: string, key: string): this {
    const fm = this.harness.expectFrontmatter(path);
    expect(fm, `Expected frontmatter in "${path}" to have key "${key}"`).toHaveProperty(key);
    return this;
  }

  /** Assert that frontmatter matches expected values (partial match) */
  frontmatterMatches(path: string, expected: Record<string, any>): this {
    const fm = this.harness.expectFrontmatter(path);
    expect(fm).toMatchObject(expected);
    return this;
  }

  /** Assert that frontmatter equals expected values (exact match) */
  frontmatterEquals(path: string, expected: Record<string, any>): this {
    const fm = this.harness.expectFrontmatter(path);
    expect(fm).toEqual(expected);
    return this;
  }

  /** Assert that a frontmatter field has a specific value */
  frontmatterFieldEquals(path: string, key: string, value: any): this {
    const fm = this.harness.expectFrontmatter(path);
    expect(
      fm[key],
      `Expected frontmatter["${key}"] in "${path}" to equal ${JSON.stringify(value)}`,
    ).toEqual(value);
    return this;
  }

  // --- Snapshot Assertions ---

  /** Assert that a snapshot was created for a UID */
  snapshotExists(uid: string): this {
    const path = this.harness.fsMock.joinPluginDataPath(`snapshots/${uid}.md`);
    return this.fileExists(path);
  }

  /** Assert that a snapshot was NOT created for a UID */
  snapshotNotExists(uid: string): this {
    const path = this.harness.fsMock.joinPluginDataPath(`snapshots/${uid}.md`);
    return this.fileNotExists(path);
  }

  // --- Mock Call Assertions ---

  /** Assert that no error logs were recorded */
  noErrors(): this {
    // Check if loggingMock has __getCalls (from enhanced logger)
    const getCalls = (this.harness.loggingMock as any).__getCalls;
    if (getCalls) {
      const errorCalls = getCalls().filter((c: any) => c.level === "error");
      expect(errorCalls, "Expected no error logs").toHaveLength(0);
    }
    return this;
  }

  /** Assert that a specific error was logged */
  hasError(pattern: string): this {
    const getCalls = (this.harness.loggingMock as any).__getCalls;
    if (getCalls) {
      const hasMatch = getCalls().some(
        (c: any) => c.level === "error" && c.message.includes(pattern),
      );
      expect(hasMatch, `Expected error log containing "${pattern}"`).toBe(true);
    }
    return this;
  }

  // --- Vault Mock Assertions ---

  /** Assert that vault.create was called */
  vaultCreateCalled(): this {
    expect(this.harness.vaultMock.mock.create).toHaveBeenCalled();
    return this;
  }

  /** Assert that vault.modify was called */
  vaultModifyCalled(): this {
    expect(this.harness.vaultMock.mock.modify).toHaveBeenCalled();
    return this;
  }

  /** Assert that vault.modify was NOT called */
  vaultModifyNotCalled(): this {
    expect(this.harness.vaultMock.mock.modify).not.toHaveBeenCalled();
    return this;
  }

  // --- Collection Assertions ---

  /** Assert that multiple files exist */
  filesExist(...paths: string[]): this {
    for (const path of paths) {
      this.fileExists(path);
    }
    return this;
  }

  /** Assert that multiple files do NOT exist */
  filesNotExist(...paths: string[]): this {
    for (const path of paths) {
      this.fileNotExists(path);
    }
    return this;
  }

  // --- Advanced Assertions ---

  /** Assert that a file count matches */
  fileCount(expected: number): this {
    const actual = this.harness.vaultMock.files.size;
    expect(actual, `Expected ${expected} files in vault, but found ${actual}`).toBe(expected);
    return this;
  }

  /** Custom assertion with a callback */
  custom(assertionFn: (harness: TestHarness) => void): this {
    assertionFn(this.harness);
    return this;
  }
}

import { createAppMock, type MockApp } from "../doubles/createAppMock";
import { createCacheManagerMock } from "../doubles/createCacheManagerMock";
import {
  createDeviceServiceMock,
  type MockDeviceService,
} from "../doubles/createDeviceServiceMock";
import { createFsMock, type MockFileSystemService } from "../doubles/createFsMock";
import {
  createIndexDatabaseMock,
  type MockIndexDatabase,
} from "../doubles/createIndexDatabaseMock";
import { createLoggerMock, type MockLoggingService } from "../doubles/createLoggerMock";
import { createPluginMock, type MockPlugin } from "../doubles/createPluginMock";
import { createSqlJsManagerMock, type MockSqlJsManager } from "../doubles/createSqlJsManagerMock";
import { createVaultMock, type MockVault } from "../doubles/createVaultMock";

export class TestHarness {
  public di!: DIContainer;

  // Tracks plugin data files (e.g. snapshots) so fsMock can see what withFile creates.
  private pluginDataFiles = new Map<string, string>();

  // Mocks and state controllers
  public settings!: KoreaderHighlightImporterSettings;
  public vaultMock!: MockVault;
  public appMock!: MockApp;
  public pluginMock!: MockPlugin;
  public loggingMock!: MockLoggingService;
  public fsMock!: MockFileSystemService;
  public deviceMock!: MockDeviceService;
  public sqlJsManagerMock!: MockSqlJsManager;
  public indexDbMock!: MockIndexDatabase;
  public cacheManager!: CacheManager;
  public interactionService!: InteractionService;
  /**
   * The real singleton registered by `registerServices`. Frozen after
   * `reset()`: tests that need a different configuration (e.g. a stall
   * collector) construct their own `LockManager` and pass it directly.
   */
  public locks!: LockManager;

  constructor() {
    // Lazy init: actual wiring is done on-demand via reset().
  }

  public async dispose(): Promise<void> {
    if (this.di) {
      await this.di.dispose();
    }
  }

  public reset(lockOptions: LockManagerOptions = {}): void {
    this.settings = { ...DEFAULT_SETTINGS };

    // --- 1. Create all mocks. They are self-contained or depend only on raw state. ---
    this.loggingMock = createLoggerMock();
    this.cacheManager = createCacheManagerMock(
      this.loggingMock.scoped("CacheManager") as unknown as Logger,
    );
    this.vaultMock = createVaultMock();
    this.appMock = createAppMock({
      vault: this.vaultMock.mock,
      vaultFiles: this.vaultMock.files,
    });
    this.pluginMock = createPluginMock({
      app: this.appMock,
      settings: this.settings,
    });
    this.pluginDataFiles.clear();
    this.fsMock = createFsMock({
      vaultFiles: this.vaultMock.files,
      pluginDataFiles: this.pluginDataFiles,
      fileObjects: this.vaultMock.fileObjects,
      createFileObject: (path) => this.vaultMock.createFileObject(path),
      addFile: (path, content, stats) => this.vaultMock.addFile(path, content, stats),
    });

    this.deviceMock = createDeviceServiceMock();
    this.sqlJsManagerMock = createSqlJsManagerMock();
    this.indexDbMock = createIndexDatabaseMock();
    this.interactionService = {
      confirm: vi.fn().mockResolvedValue(true),
      confirmStaleLocation: vi.fn().mockResolvedValue({
        choice: "merge-stale" as const,
        applyToAll: false,
      }),
      showRestoreBackup: vi.fn().mockResolvedValue(undefined),
    };

    // --- 2. Create and configure the DI Container ---
    this.di = new DIContainer(this.loggingMock.scoped("DIContainer") as unknown as Logger);
    this.registerDependencies(lockOptions);
  }

  private registerDependencies(lockOptions: LockManagerOptions): void {
    // Register foundational values and ALL mocks first.
    // This ensures that when real services are constructed, they receive the mock dependencies.
    this.di.registerValue(APP_TOKEN, this.appMock);
    this.di.registerValue(VAULT_TOKEN, this.vaultMock.mock);
    this.di.registerValue(PLUGIN_TOKEN, this.pluginMock as any);
    this.di.registerValue(SETTINGS_TOKEN, this.settings);
    this.di.registerValue(LoggingService, this.loggingMock);
    this.di.registerValue(CacheManager, this.cacheManager);
    this.di.registerValue(FileSystemService, this.fsMock);
    this.di.registerValue(DeviceService, this.deviceMock.mock);
    // Note: TemplateManager is NOT registered as a mock here to allow unit testing
    // of the real TemplateManager. Tests that need a mock can create their own.
    this.di.registerValue(SqlJsManager, this.sqlJsManagerMock);
    this.di.registerValue(IndexDatabase, this.indexDbMock);
    this.di.registerValue(INTERACTION_SERVICE_TOKEN, this.interactionService);

    // Now register the REAL service definitions. The container will wire them up with the mocks above.
    registerServices(this.di, this.pluginMock as any, this.appMock as any, lockOptions);
    this.locks = this.di.resolve(LockManager);
  }

  // --- Fluent Test Setup API ---

  public withFile(
    path: string,
    content: string,
    stats?: Partial<{ mtime: number; size: number }>,
  ): this {
    const normPath = Pathing.toVaultPath(path);

    // 1) Always write into the vault mock (source of truth for note content)
    this.vaultMock.addFile(normPath, content, stats);

    // 2) If the file is in the plugin data directory, expose it via fsMock as well.
    const pluginDataRoot = Pathing.toVaultPath(this.fsMock.getPluginDataDir() as string);
    if (normPath.startsWith(pluginDataRoot)) {
      this.pluginDataFiles.set(normPath, content);
    }

    return this;
  }

  public withFrontmatter(path: string, fm: Record<string, any>, body = ""): this {
    const yaml = stringifyYaml(fm);
    return this.withFile(path, `---\n${yaml}\n---\n\n${body}`);
  }

  public withSdrFile(sdrRelativePath: string, luaContent: string): this {
    this.deviceMock.addSdrFile(sdrRelativePath, luaContent);
    return this;
  }

  public withSettings(partial: Partial<KoreaderHighlightImporterSettings>): this {
    Object.assign(this.settings, partial);
    this.di.notifySettingsChanged(this.settings, this.settings);
    return this;
  }

  public createFile(path: string): TFile {
    return this.vaultMock.createFileObject(path);
  }

  // --- Assertion Helpers ---

  /**
   * Get a fluent assertion API for common test scenarios.
   * @example
   * harness.assert()
   *   .fileExists("note.md")
   *   .frontmatterMatches("note.md", { title: "Book" })
   *   .noErrors();
   */
  public assert(): TestAssertions {
    return new TestAssertions(this);
  }

  public expectFileContent(path: string): string {
    const normPath = Pathing.toVaultPath(path);
    const pluginRoot = Pathing.toVaultPath(this.fsMock.getPluginDataDir() as string);

    let content: string | undefined;

    // For plugin data paths (e.g. snapshots), read from pluginDataFiles store.
    if (normPath.startsWith(pluginRoot)) {
      content = this.pluginDataFiles.get(normPath);
    } else {
      // For regular vault files, use the vault mock as before.
      content = this.vaultMock.getFileContent(normPath);
    }

    expect(content, `File "${path}" was not found in the harness vault.`).toBeDefined();
    return content!;
  }

  /**
   * Existence check for plugin-data files (snapshots, backups, index db).
   * They live in a separate in-memory store from vault files, so the generic
   * `assert().fileExists()` cannot see them.
   */
  public pluginDataFileExists(relativePath: string): boolean {
    const full = this.fsMock.joinPluginDataPath(relativePath) as string;
    return this.pluginDataFiles.has(Pathing.toVaultPath(full));
  }

  public expectFrontmatter(path: string): Record<string, any> {
    const content = this.expectFileContent(path);
    const match = content.match(/^---\n([\s\S]+?)\n---/);
    expect(match, `File "${path}" does not contain frontmatter.`).toBeTruthy();
    return parseYaml(match![1]) ?? {};
  }

  // --- Test-only Controls ---

  public setIndexDbState(state: "persistent" | "in_memory" | "unavailable"): void {
    this.indexDbMock.__setState(state);
  }

  // --- Helper Methods ---

  /**
   * The DI-resolved (real) `TemplateManager` — the single source of truth for
   * template behavior in tests.
   *
   * The harness intentionally does NOT expose a shadow template mock: a shadow
   * instance is unreachable from `createExecutorIO()` / `ImportService`, which
   * resolve `TemplateManager` from the container. Tests that need to control
   * template rendering must spy on this instance (or on
   * `createExecutorIO().templateManager`, which is the same object).
   */
  public get templateManager(): TemplateManager {
    return this.di.resolve(TemplateManager);
  }

  public createExecutorIO(held: HeldLocks = EMPTY_HELD): ExecutorIO {
    return {
      app: this.appMock,
      fs: this.di.resolve(FileSystemService),
      templateManager: this.di.resolve(TemplateManager),
      mergeHandler: this.di.resolve(MergeHandler),
      persistence: this.di.resolve(NotePersistenceService),
      settings: this.settings,
      log: this.loggingMock,
      held,
    };
  }

  public externallyModifyFile(path: string, newContent?: string): void {
    const normPath = Pathing.toVaultPath(path);
    const finalContent = newContent ?? this.vaultMock.files.get(normPath) ?? "";
    this.vaultMock.addFile(path, finalContent, {
      mtime: (this.vaultMock.fileStats.get(normPath)?.mtime ?? Date.now()) + 1000,
    });
  }
}

export function createHarness(lockOptions: LockManagerOptions = {}): TestHarness {
  const harness = new TestHarness();
  harness.reset(lockOptions);
  return harness;
}
