import { Notice, Plugin } from "obsidian";
import { isErr } from "src/lib/core/result";
import { CommandManager } from "src/services/command/CommandManager";
import { FileSystemService } from "src/services/FileSystemService";
import { IndexRebuildStatusService } from "src/services/interaction/IndexRebuildStatusService";
import { notifyOnError } from "src/services/interaction/notificationUtils";
import { LoggingService } from "src/services/LoggingService";
import { TemplateManager } from "src/services/parsing/TemplateManager";
import { IndexCoordinator } from "src/services/vault/index/IndexCoordinator";
import { InteractionModal } from "src/ui/InteractionModal";
import { SettingsTab } from "src/ui/SettingsTab";
import { StatusBarManager } from "src/ui/StatusBarManager";
import { DIContainer } from "./core/DIContainer";
import { registerServices } from "./core/registerServices";
import { SETTINGS_TOKEN } from "./core/tokens";
import { LockManager } from "./lib/concurrency/LockManager";
import { DEFAULT_SETTINGS } from "./lib/core/settingsSchema";
import { type AppResult, formatError } from "./lib/errors/types";
import { isTFile, isTFolder } from "./lib/obsidian/typeguards";
import { Pathing } from "./lib/pathing";
import { MigrationManager } from "./services/MigrationManager";
import { PluginDataStore } from "./services/PluginDataStore";
import { NotePersistenceService } from "./services/vault/NotePersistenceService";
import type { KoreaderHighlightImporterSettings } from "./types";

export default class KoreaderImporterPlugin extends Plugin {
  declare public settings: KoreaderHighlightImporterSettings;
  public settingTab!: SettingsTab;
  public loggingService!: LoggingService;
  private diContainer!: DIContainer;
  private servicesInitialized = false;
  private migrationManager!: MigrationManager;
  private dataStore!: PluginDataStore;
  public templateManager!: TemplateManager;
  public localIndexService!: IndexCoordinator;
  public statusBarManager!: StatusBarManager;

  get isServicesInitialized(): boolean {
    return this.servicesInitialized;
  }

  get pluginDataStore(): PluginDataStore {
    return this.dataStore;
  }

  async onload() {
    console.log("KOReaderImporterPlugin: Loading...");

    await this.initialize();

    if (this.servicesInitialized) {
      this.registerPluginCommands();
      this.registerFileMenuHandler();
      this.addSettingTab(new SettingsTab(this.app, this));
      this.loggingService.info("KoreaderImporterPlugin", "UI components loaded.");
      this.loggingService.info("KoreaderImporterPlugin", "Plugin loaded successfully.");
    } else {
      this.loggingService.error(
        "KoreaderImporterPlugin",
        "Plugin loaded in a disabled state due to initialization errors.",
      );
    }
  }

  private async initialize(): Promise<void> {
    try {
      this.servicesInitialized = false;

      await this.phase("Logging & DI", async () => {
        this.initLogging();
        this.initDI();
        this.registerCoreServices();
      });

      await this.phase("Persistence & Migrations", async () => {
        await this.initPersistenceAndMigrations();
      });

      await this.phase("Core Services", async () => {
        await this.initCoreServices();
      });

      await this.phase("UI Managers", async () => {
        this.initUIManagers();
      });

      this.servicesInitialized = true;
      this.loggingService.info("KoreaderImporterPlugin", "All services initialized successfully.");
    } catch (error) {
      this.servicesInitialized = false;
      const errorMessage =
        "KOReader Importer failed to initialize. Check the developer console for more details. The plugin will be disabled.";
      this.loggingService.error("KoreaderImporterPlugin", "CRITICAL BOOTSTRAP ERROR", error);
      new Notice(errorMessage, 0); // Display notice indefinitely until dismissed
    }
  }

  private async phase<T>(name: string, fn: () => Promise<T> | T): Promise<T> {
    const t0 = (globalThis as any).performance?.now?.() ?? Date.now();
    try {
      const result = await Promise.resolve(fn());
      const t1 = (globalThis as any).performance?.now?.() ?? Date.now();
      this.loggingService?.info(
        "KoreaderImporterPlugin",
        `Phase "${name}" completed in ${(t1 - t0).toFixed(1)}ms`,
      );
      return result;
    } catch (e) {
      this.loggingService?.error("KoreaderImporterPlugin", `Phase "${name}" failed`, e);
      throw e;
    }
  }

  private initLogging(): void {
    this.loggingService = new LoggingService(this.app.vault);
  }

  private initDI(): void {
    this.diContainer = new DIContainer(this.loggingService.scoped("DIContainer"));
    this.diContainer.registerValue(LoggingService, this.loggingService);
    // Register default settings early so service dependencies can resolve
    this.diContainer.registerValue(SETTINGS_TOKEN, { ...DEFAULT_SETTINGS });
  }

  private registerCoreServices(): void {
    registerServices(this.diContainer, this, this.app);
  }

  private async initPersistenceAndMigrations(): Promise<void> {
    const fs = this.diContainer.resolve<FileSystemService>(FileSystemService);
    this.loggingService.setFileSystem(fs);
    const locks = this.diContainer.resolve<LockManager>(LockManager);
    this.dataStore = new PluginDataStore(this, fs, this.loggingService, locks);

    this.migrationManager = new MigrationManager(
      this.app,
      fs,
      this.loggingService,
      this.manifest.version,
    );

    await this.migrationManager.migrateLegacySettingsIfNeeded(this, this.dataStore);

    const loadedData = await this.dataStore.load();
    const notePersistenceService =
      this.diContainer.resolve<NotePersistenceService>(NotePersistenceService);
    const localIndexService = this.diContainer.resolve<IndexCoordinator>(IndexCoordinator);
    const migratedData = await this.migrationManager.runAll(loadedData, {
      notePersistenceService,
      localIndexService,
      settings: loadedData.settings,
    });
    if (migratedData !== loadedData) {
      const saveRes = await this.dataStore.save(migratedData);
      if (isErr(saveRes)) {
        this.loggingService?.error(
          "KoreaderImporterPlugin",
          "Failed to save migrated data",
          saveRes.error,
        );
      }
    }

    this.settings = migratedData.settings;
    this.diContainer.registerValue(SETTINGS_TOKEN, this.settings);
    this.loggingService.onSettingsChanged(this.settings);
    this.diContainer.notifySettingsChanged(this.settings, this.settings);
    this.loggingService.info("KoreaderImporterPlugin", "Migrations checked.");

    // Schedule deferred migrations to run after UI is ready
    this.app.workspace.onLayoutReady(() => {
      void this.migrationManager.runDeferred(this.dataStore, {
        notePersistenceService,
        localIndexService,
        settings: this.settings,
      });
    });
  }

  private async initCoreServices(): Promise<void> {
    this.localIndexService = this.diContainer.resolve<IndexCoordinator>(IndexCoordinator);
    // Eager init for perf; IndexCoordinator.whenReady() will lazy-init if needed
    await this.localIndexService.initialize();

    this.templateManager = this.diContainer.resolve<TemplateManager>(TemplateManager);
    await this.templateManager.loadBuiltInTemplates();
    await this.templateManager.ensureTemplates();
    this.loggingService.info("KoreaderImporterPlugin", "Templates initialized.");
  }

  private initUIManagers(): void {
    this.statusBarManager = this.diContainer.resolve<StatusBarManager>(StatusBarManager);
    this.addChild(this.statusBarManager);

    // Initialize UI services that subscribe to state changes
    const rebuildStatusService =
      this.diContainer.resolve<IndexRebuildStatusService>(IndexRebuildStatusService);
    rebuildStatusService.initialize();
  }

  async onunload() {
    this.loggingService?.info("KoreaderImporterPlugin", "Plugin unloading...");

    if (this.diContainer) {
      await this.diContainer.dispose();
    }

    if (this.loggingService) {
      await this.loggingService.dispose();
    }

    this.servicesInitialized = false;
  }

  // --- Command Registration ---
  private registerPluginCommands(): void {
    const commandManager = this.diContainer.resolve<CommandManager>(CommandManager);
    for (const command of commandManager.getCommands()) {
      this.addCommand(command);
    }
  }

  private registerFileMenuHandler(): void {
    const commandManager = this.diContainer.resolve<CommandManager>(CommandManager);
    this.registerEvent(
      this.app.workspace.on("file-menu", (menu, file, _source, _leaf) => {
        // Only show for files/folders in highlights folder
        if (Pathing.isAncestor(this.settings.highlightsFolder, file.path)) {
          if (isTFile(file)) {
            menu.addItem((item) => {
              item
                .setTitle("Finalize KOReader note(s)")
                .setIcon("check-circle")
                .onClick(async () => {
                  void this.runAndNotify(commandManager.executeFinalizeCurrentNote(file), {
                    onSuccess: (result) => {
                      new Notice(
                        result.changed
                          ? "KOReader tracking comments removed from this note."
                          : "No tracking comments found in this note.",
                        5000,
                      );
                    },
                  });
                });
            });

            menu.addItem((item) => {
              item
                .setTitle("Restore KOReader backup")
                .setIcon("history")
                .onClick(() => {
                  void commandManager.executeRestoreFromBackup(file);
                });
            });
          } else if (isTFolder(file)) {
            // Folder - show confirmation for recursive
            menu.addItem((item) => {
              item
                .setTitle("Finalize KOReader note(s)")
                .setIcon("check-circle")
                .onClick(async () => {
                  // Show confirmation for folder
                  const confirmed = await InteractionModal.confirm(this.app, {
                    title: "Finalize notes in this folder?",
                    message:
                      "This will permanently remove tracking comments from all KOReader notes in this folder and its subfolders. Continue?",
                    ctaText: "Finalize",
                  });
                  if (confirmed) {
                    // TODO: Implement recursive finalization
                    new Notice("Folder finalization not yet implemented.", 4000);
                  }
                });
            });
          }
        }
      }),
    );

    this.registerEvent(
      this.app.workspace.on("editor-menu", (menu, _editor, view) => {
        const file = view.file;
        if (!file || !Pathing.isAncestor(this.settings.highlightsFolder, file.path)) {
          return;
        }

        menu.addItem((item) => {
          item
            .setTitle("Restore KOReader backup")
            .setIcon("history")
            .onClick(() => {
              void commandManager.executeRestoreFromBackup(file);
            });
        });
      }),
    );
  }

  private async runAndNotify<T>(
    p: Promise<AppResult<T>>,
    options?: {
      onSuccess?: (v: T) => void;
    },
  ) {
    const res = await notifyOnError(p, {
      message: (err) => formatError(err),
      timeout: 10000, // Show for 10 seconds to give user time to read.
    });
    if (!isErr(res) && options?.onSuccess) {
      options.onSuccess(res.value);
    }
  }

  // --- Public API used by Settings UI ---
  public async triggerImport(): Promise<void> {
    const commandManager = this.diContainer.resolve<CommandManager>(CommandManager);
    await this.runAndNotify(commandManager.executeImport());
  }

  public async triggerScan(): Promise<void> {
    const commandManager = this.diContainer.resolve<CommandManager>(CommandManager);
    await this.runAndNotify(commandManager.executeScan());
  }

  public async triggerForceImport(): Promise<void> {
    const commandManager = this.diContainer.resolve<CommandManager>(CommandManager);
    await this.runAndNotify(commandManager.executeForceImport());
  }

  public async triggerClearCaches(): Promise<void> {
    const commandManager = this.diContainer.resolve<CommandManager>(CommandManager);
    await this.runAndNotify(commandManager.executeClearCaches());
  }

  public async triggerConvertCommentStyle(): Promise<void> {
    const commandManager = this.diContainer.resolve<CommandManager>(CommandManager);
    await this.runAndNotify(commandManager.executeConvertCommentStyle());
  }

  public async triggerRecheckCapabilities(): Promise<void> {
    const commandManager = this.diContainer.resolve<CommandManager>(CommandManager);
    await this.runAndNotify(commandManager.executeRecheckCapabilities());
  }

  public async triggerFullReset(): Promise<void> {
    const commandManager = this.diContainer.resolve<CommandManager>(CommandManager);
    const res = await commandManager.executeFullResetWithConfirm();
    if (res.status === "cancelled") return;
    if (res.status === "success") {
      new Notice("KOReader Importer has been reset. Reloading plugin now...", 5000);
    }
  }

  public async triggerCleanupCompletedBooks(): Promise<void> {
    const commandManager = this.diContainer.resolve<CommandManager>(CommandManager);
    await this.runAndNotify(commandManager.executeCleanupCompletedBooks());
  }

  async saveSettings(forceUpdate: boolean = false): Promise<void> {
    const oldSettings = { ...this.settings };
    // The `this.settings` object has already been mutated by the UI.
    // We are now explicitly saving that state.
    const result = await this.dataStore.saveSettings(this.settings);
    if (isErr(result)) {
      new Notice(`Failed to save settings: ${result.error.kind}`);
      return;
    }

    this.settings = result.value.settings; // Re-assign the normalized settings
    this.diContainer.notifySettingsChanged(this.settings, oldSettings);

    if (forceUpdate && this.settingTab) {
      this.settingTab.display();
    }

    this.loggingService.info(
      "KoreaderImporterPlugin",
      "Settings saved. Services notified of changes.",
    );
  }

  public async reloadPlugin(): Promise<void> {
    const pluginId = this.manifest.id;
    const pluginsApi = (this.app as any).plugins as {
      disablePlugin: (id: string) => Promise<void>;
      enablePlugin: (id: string) => Promise<void>;
    };

    if (pluginsApi?.disablePlugin && pluginsApi?.enablePlugin) {
      await pluginsApi.disablePlugin(pluginId);
      await pluginsApi.enablePlugin(pluginId);
    } else {
      new Notice("Unable to reload plugin programmatically.", 5000);
    }
  }
}
