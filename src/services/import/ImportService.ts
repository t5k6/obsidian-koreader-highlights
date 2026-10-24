import { type App, Notice, type TFile } from "obsidian";
import {
  EMPTY_HELD,
  getOptimalConcurrency,
  type HeldLocks,
  LockKeys,
  type LockManager,
  runPool,
} from "src/lib/concurrency";
import { isAbortError, throwIfAborted } from "src/lib/concurrency/cancellation";
import { isErr } from "src/lib/core/result";
import { formatAppFailure } from "src/lib/errors/types";
import { buildBookKey, getNormalizedStrongIdentifiers } from "src/lib/metadata/identity";
import type { Diagnostic } from "src/lib/parsing/luaParser";
import { Pathing } from "src/lib/pathing";
import type KoreaderImporterPlugin from "src/main";
import type { DeviceService } from "src/services/device/DeviceService";
import { executeImportPlan } from "src/services/import/importExecutor";
import type { EnrichedImportContext } from "src/services/import/importPlanner";
import {
  enrichWithStatistics,
  parseLuaMetadata,
  planImport,
} from "src/services/import/importPlanner";
import type {
  ExecResult,
  ExecutorIO,
  ImportContext,
  ImportPlan,
  PlannerIO,
} from "src/services/import/types";
import type {
  InteractionService,
  StaleLocationDecision,
} from "src/services/interaction/InteractionService";
import { withProgress } from "src/services/interaction/progress";
import type { IndexCoordinator } from "src/services/vault/index/IndexCoordinator";
import { type DuplicateMatch, type LuaMetadata, Summary } from "src/types";
import type { FileSystemService } from "../FileSystemService";
import type { LoggingService } from "../LoggingService";
import type { NoteEditorService } from "../parsing/NoteEditorService";
import type { TemplateManager } from "../parsing/TemplateManager";
import type { DuplicateFinder } from "../vault/DuplicateFinder";
import type { MergeHandler } from "../vault/MergeHandler";
import type { NotePersistenceService } from "../vault/NotePersistenceService";

export class ImportService {
  private readonly log;
  private staleLocationCache: {
    choice: StaleLocationDecision;
    applyToAll: boolean;
  } | null = null;
  private loggedEmptyBookKey = false;

  constructor(
    private readonly app: App,
    private readonly plugin: KoreaderImporterPlugin,
    private readonly device: DeviceService,
    private readonly localIndexService: IndexCoordinator,
    private readonly persistence: NotePersistenceService,
    private readonly loggingService: LoggingService,
    private readonly fs: FileSystemService,
    private readonly dupFinder: DuplicateFinder,
    _noteEditorService: NoteEditorService,
    private readonly templateManager: TemplateManager,
    private readonly mergeHandler: MergeHandler,
    private readonly interactionService: InteractionService,
    private readonly locks: LockManager,
  ) {
    this.log = this.loggingService.scoped("ImportService");
  }

  private async _cleanupStaleIndexEntries(paths: string[], signal?: AbortSignal): Promise<void> {
    if (paths.length === 0) return;

    this.log.info(`Cleaning ${paths.length} stale index entries...`);

    const cleanupStream = runPool(
      paths,
      async (p: string) => {
        try {
          throwIfAborted(signal);
          await this.localIndexService.deleteBookInstanceByPath(p);
        } catch (e) {
          if (!isAbortError(e)) {
            this.log.warn(`Failed to clean stale index entry for path: ${p}`, e);
          }
        }
      },
      { concurrency: 4, signal },
    );

    for await (const result of cleanupStream) {
      if (!result.ok && !isAbortError(result.error)) {
        this.log.error("Unexpected error during index cleanup stream", result.error);
      }
    }
  }

  // --- Core Logic ---

  private buildPlannerIO(): PlannerIO {
    return {
      fs: this.fs,
      index: this.localIndexService,
      dupFinder: this.dupFinder,
      settings: this.plugin.settings,
    };
  }

  private buildExecutorIO(held: HeldLocks): ExecutorIO {
    return {
      app: this.app,
      fs: this.fs,
      templateManager: this.templateManager,
      mergeHandler: this.mergeHandler,
      persistence: this.persistence,
      settings: this.plugin.settings,
      log: this.loggingService,
      held,
    };
  }
  public plan(
    initial: ImportContext & {
      luaMetadata: LuaMetadata;
      latestTs: string | null;
    },
    degradedScanCache: Map<string, TFile[]> | null,
    opts?: { signal?: AbortSignal },
  ): Promise<{
    plan: ImportPlan;
    ctx: ImportContext;
    diagnostics: Diagnostic[];
  }> {
    return planImport(initial, this.buildPlannerIO(), degradedScanCache, opts);
  }

  public execute(
    plan: ImportPlan,
    ctx: ImportContext,
    opts?: { signal?: AbortSignal; held?: HeldLocks },
  ): Promise<ExecResult> {
    const { signal, held = EMPTY_HELD } = opts ?? {};
    return executeImportPlan(plan, ctx, this.buildExecutorIO(held), { signal });
  }

  // --- Orchestration Logic ---

  private async recordOutcome(ctx: ImportContext, exec: ExecResult) {
    try {
      await this.localIndexService.recordImportSuccess({
        path: ctx.metadataPath,
        mtime: ctx.stats?.mtimeMs ?? 0,
        size: ctx.stats?.size ?? 0,
        newestAnnotationTs: ctx.latestTs,
        bookKey: ctx.luaMetadata ? buildBookKey(ctx.luaMetadata.docProps) : null,
        md5: ctx.luaMetadata?.md5 ?? null,
        vaultPath: exec.file?.path ?? null,
        title: ctx.luaMetadata?.docProps.title ?? undefined,
        authors: ctx.luaMetadata?.docProps.authors ?? undefined,
        identifiers: ctx.luaMetadata
          ? getNormalizedStrongIdentifiers(ctx.luaMetadata.docProps)
          : null,
      });
    } catch (e) {
      this.log.warn("Failed to record import success", e);
    }
  }

  public async importHighlights(options?: {
    forceReimportAll?: boolean;
    signal?: AbortSignal;
  }): Promise<void> {
    this.log.info("Starting KOReader highlight import process…");

    if (this.localIndexService.isRebuildingIndex?.()) {
      this.log.warn("Index is rebuilding; duplicate checks may be slower.");
      new Notice("KOReader: index is rebuilding — duplicate checks may be slower.", 6000);
    }

    const metadataPaths = await withProgress(
      this.app,
      0,
      (_tick, signal) => this.device.findSdrDirectoriesWithMetadata({ signal }),
      {
        title: "Scanning KOReader device…",
        showWhenTotalIsZero: true,
        signal: options?.signal,
      },
    );

    if (!metadataPaths?.length) {
      new Notice("No KOReader highlight files found (.sdr with metadata.lua).");
      return;
    }

    await this.localIndexService.whenReady();

    let degradedScanCache: Map<string, TFile[]> | null = null;
    if (this.localIndexService.isRebuildingIndex() || !this.localIndexService.isIndexPersistent()) {
      this.log.info("Index is in degraded mode. Building a pre-scan cache for duplicates.");
      degradedScanCache = await this.dupFinder.buildDegradedScanCache();
    }

    // Reset per-run caches
    this.mergeHandler.resetApplyToAllCache();
    this.staleLocationCache = null;

    let summary = Summary.empty();
    const timedOutTitles: string[] = [];

    try {
      await withProgress(
        this.app,
        metadataPaths.length,
        async (tick, signal) => {
          const concurrency = getOptimalConcurrency();

          const resultsStream = runPool(
            metadataPaths,
            // Worker function with explicit type annotation
            async (metadataPath: string) => {
              const initialCtx: ImportContext = {
                metadataPath,
                sdrPath: Pathing.systemDirname(metadataPath),
                forceNote: null,
                forceReimport: !!options?.forceReimportAll,
                stats: null,
                latestTs: null,
                luaMetadata: null,
                warnings: [],
              };

              const execResult = await this._runPipelineForItem(
                initialCtx,
                degradedScanCache,
                signal,
              );

              // Track titles instead of a boolean flag
              if (
                initialCtx.warnings.includes("duplicate-timeout") &&
                initialCtx.luaMetadata?.docProps.title
              ) {
                timedOutTitles.push(initialCtx.luaMetadata.docProps.title);
              }

              return execResult;
            },
            { concurrency, signal },
          );

          for await (const result of resultsStream) {
            if (result.ok) {
              summary = Summary.addResult(summary, result.value);
            } else {
              this.log.error(`Pipeline item failed for ${result.error.item}`, result.error.error);
              summary = Summary.add(summary, { skipped: 1, errors: 1 });
            }
            tick(); // Advance progress bar for each completed item
          }
        },
        { signal: options?.signal },
      );

      let summaryMessage = `KOReader Import finished\n${summary.created} new • ${summary.merged} merged • ${summary.automerged} auto-merged • ${summary.skipped} skipped`;

      if (summary.merged > 0 || summary.automerged > 0) {
        summaryMessage +=
          "\n\nBackups were saved for notes changed during import. Right-click a highlight note to restore one.";
      }

      if (timedOutTitles.length > 0) {
        const listForNotice =
          timedOutTitles.length > 3
            ? `${timedOutTitles.slice(0, 3).join(", ")}...`
            : timedOutTitles.join(", ");

        summaryMessage += `\n\nNote: Scan was slow for some books (e.g., ${listForNotice}). A partial match was used.`;
        this.log.warn("Full list of books with slow duplicate scans:", timedOutTitles);
      }

      new Notice(summaryMessage, 10_000);
      this.log.info("Import process finished", {
        ...summary,
        timedOutCount: timedOutTitles.length,
      });
    } catch (err: unknown) {
      if (isAbortError(err)) {
        new Notice("Import cancelled by user.");
      } else {
        this.log.error("Critical error during highlight import process:", err);
        new Notice("KOReader Importer: critical error. Check console.");
      }
    } finally {
      this.log.info("Flushing database index …");
      await this.localIndexService.flushIndex();
      try {
        await this.persistence.cleanupOldBackups(
          this.plugin.settings.backupRetentionDays,
          this.plugin.settings.maxBackupsPerNote,
        );
      } catch (cleanupError) {
        this.log.error("An error occurred during backup cleanup.", cleanupError);
      }

      // Rate-limited automatic snapshot GC (fire-and-forget)
      void (async () => {
        try {
          const now = Date.now();
          const data = await this.plugin.pluginDataStore.load();
          const lastRun = data.lastSnapshotGCRunAt ?? 0;
          const rateLimitMs = 6 * 60 * 60 * 1000; // 6 hours
          const deletionThreshold = 20; // Bypass rate limit if 20+ deletions
          const deletionsSinceLastGC = this.persistence.getDeletionsSinceLastGC();

          // Run GC if: 6 hours passed OR many deletions occurred
          const shouldRunGC =
            now - lastRun >= rateLimitMs || deletionsSinceLastGC >= deletionThreshold;

          if (shouldRunGC) {
            const reason =
              deletionsSinceLastGC >= deletionThreshold
                ? `${deletionsSinceLastGC} deletions threshold reached`
                : "6-hour interval elapsed";
            this.log.info(
              `Automatic snapshot garbage collection triggered (${reason}). Starting...`,
            );
            const gcResult = await this.persistence.collectOrphanedSnapshots(
              this.plugin.settings.highlightsFolder,
            );

            // Only update the timestamp if GC ran and did work or failed, to avoid resetting the timer on no-op runs.
            if (gcResult.scanned > 0) {
              const updatedData = { ...data, lastSnapshotGCRunAt: now };
              const saveResult = await this.plugin.pluginDataStore.save(updatedData);
              if (isErr(saveResult)) {
                this.log.warn(
                  `Automatic snapshot GC finished (${reason}) but failed to persist GC timestamp: ${saveResult.error}. Scanned: ${gcResult.scanned}, Deleted: ${gcResult.deleted}, Failed: ${gcResult.failed}`,
                );
              } else {
                this.log.info(
                  `Automatic snapshot GC finished (${reason}). Scanned: ${gcResult.scanned}, Deleted: ${gcResult.deleted}, Failed: ${gcResult.failed}`,
                );
              }
            }
          }
        } catch (gcError) {
          this.log.error(
            "An error occurred during automatic snapshot garbage collection.",
            gcError,
          );
        }
      })();
    }
  }

  public async runSingleFilePipeline(params: {
    metadataPath: string;
    existingNoteOverride?: TFile;
  }): Promise<{ changed: boolean; fileSummary: Summary }> {
    const initialCtx: ImportContext = {
      metadataPath: params.metadataPath,
      sdrPath: Pathing.systemDirname(params.metadataPath),
      forceNote: params.existingNoteOverride ?? null,
      forceReimport: true, // A single-file run implies we want to process it
      stats: null,
      latestTs: null,
      luaMetadata: null,
      warnings: [],
    };

    const execResult = await this._runPipelineForItem(initialCtx, null);

    const fileSummary = Summary.addResult(Summary.empty(), execResult);

    const changed = fileSummary.created + fileSummary.merged + fileSummary.automerged > 0;
    return { changed, fileSummary };
  }

  private async _runPipelineForItem(
    initialCtx: ImportContext,
    degradedScanCache: Map<string, TFile[]> | null,
    signal?: AbortSignal,
  ): Promise<ExecResult> {
    throwIfAborted(signal);

    const luaContent = await this.device.readMetadataFileContent(initialCtx.sdrPath);
    if (!luaContent) return { status: "skipped", file: null, warnings: [] };

    const parseResult = parseLuaMetadata(luaContent, initialCtx.sdrPath);
    if (isErr(parseResult)) {
      this.log.warn(
        `Parsing failed for ${initialCtx.metadataPath}: ${formatAppFailure(parseResult.error)}`,
      );
      return { status: "skipped", file: null, warnings: [] };
    }

    const { meta, diagnostics: parseDiagnostics } = parseResult.value;

    const stats = await this.device.findBookStatistics(
      meta.docProps.title,
      meta.docProps.authors,
      meta.md5,
      signal,
    );

    const enrichedMeta = enrichWithStatistics(meta, stats);
    const enrichedCtx: EnrichedImportContext = {
      ...initialCtx,
      luaMetadata: enrichedMeta,
      latestTs:
        meta.annotations?.reduce<string | null>(
          (acc: string | null, a: { datetime: string }) =>
            !acc || a.datetime > acc ? a.datetime : acc,
          null,
        ) ?? null,
    };

    const rawBookKey = buildBookKey(enrichedMeta.docProps);
    // `LockKeys.book("")` throws. `buildBookKey` can return "" for malformed
    // metadata (known issue A5); fall back to the metadata path so two
    // malformed books never share a key, and say so once per run.
    const bookKey = rawBookKey.trim() ? rawBookKey : initialCtx.metadataPath;
    if (!rawBookKey.trim() && !this.loggedEmptyBookKey) {
      this.loggedEmptyBookKey = true;
      this.log.warn(
        `Empty book key for ${initialCtx.metadataPath}; serialising on the metadata path instead.`,
      );
    }

    // Log diagnostics
    parseDiagnostics.forEach((d: Diagnostic) => {
      if (d.severity === "error") this.log.error(d.message);
      else if (d.severity === "warn") this.log.warn(d.message);
      else this.log.info(d.message);
    });

    return this.locks.withKey(
      LockKeys.book(bookKey),
      async (held) => {
        try {
          throwIfAborted(signal);

          const { plan, ctx, diagnostics } = await this.plan(
            enrichedCtx,
            degradedScanCache, // Pass it down to the planner
            { signal },
          );

          // Log all diagnostics from the planning phase
          diagnostics.forEach((d) => {
            if (d.severity === "error") this.log.error(d.message);
            else if (d.severity === "warn") this.log.warn(d.message);
            else this.log.info(d.message);
          });

          // --- Perform index cleanup as a shell side-effect ---
          if (ctx.indexCleanupPaths?.length) {
            await this._cleanupStaleIndexEntries(ctx.indexCleanupPaths, signal);
          }

          throwIfAborted(signal);

          let effectivePlan = plan;

          if (effectivePlan.kind === "AWAIT_STALE_LOCATION_CONFIRM") {
            const stalePlan = effectivePlan;
            // `ui:` (20) under `book:` (10) is the one blessed R8 exception:
            // the prompt must happen inside the per-book section, and the
            // apply-to-all decision is read and written under the same key.
            effectivePlan = await this.locks.withKey(
              LockKeys.ui(),
              async () => {
                if (this.staleLocationCache?.applyToAll && this.staleLocationCache.choice) {
                  return planFromStaleChoice(this.staleLocationCache.choice, stalePlan.match);
                }

                const staleResult = await this.interactionService.confirmStaleLocation(
                  {
                    title: "Existing Note Found in Different Folder",
                    message: `A note for "${stalePlan.match.luaMetadata.docProps.title}" exists at "${stalePlan.match.file.path}", outside your current highlights folder. Merge into the existing note?`,
                  },
                  signal,
                );

                if (staleResult.applyToAll) {
                  this.staleLocationCache = {
                    choice: staleResult.choice,
                    applyToAll: true,
                  };
                }

                return planFromStaleChoice(staleResult.choice, stalePlan.match);
              },
              held,
            );
          }

          if (effectivePlan.kind === "AWAIT_USER_CHOICE") {
            const { title, existingPath } = effectivePlan;
            const userConfirmed = await this.locks.withKey(
              LockKeys.ui(),
              () =>
                this.interactionService.confirm({
                  title: "Duplicate Scan Incomplete",
                  message: `The duplicate scan for "${title}" did not complete. A potential match was found at: ${existingPath ?? "—"}. Create a new note anyway?`,
                  ctaText: "Proceed",
                }),
              held,
            );

            effectivePlan = userConfirmed
              ? { kind: "CREATE", withTimeoutWarning: true }
              : { kind: "SKIP", reason: "USER_DECISION" };
          }

          throwIfAborted(signal);

          const execResult = await this.execute(effectivePlan, ctx, { signal, held });

          if (
            execResult.status === "created" ||
            execResult.status === "merged" ||
            execResult.status === "automerged"
          ) {
            await this.recordOutcome(ctx, execResult);
          } else if (ctx.stats) {
            await this.localIndexService.recordImportFailure(
              ctx.metadataPath,
              "Skipped or failed during execution",
            );
          }

          return execResult;
        } catch (err) {
          if (isAbortError(err)) {
            this.log.info(`Import for ${initialCtx.metadataPath} cancelled.`);
            return { status: "skipped", file: null, warnings: [] };
          }

          this.log.error(`Critical failure in import pipeline for ${initialCtx.metadataPath}`, err);
          await this.localIndexService.recordImportFailure(initialCtx.metadataPath, err);

          return { status: "skipped", file: null, warnings: [] };
        }
      },
      EMPTY_HELD,
    );
  }
}

function planFromStaleChoice(choice: StaleLocationDecision, match: DuplicateMatch): ImportPlan {
  if (choice === "merge-stale") return { kind: "MERGE", match };
  if (choice === "create-new") return { kind: "CREATE" };
  return { kind: "SKIP", reason: "USER_DECISION" };
}
