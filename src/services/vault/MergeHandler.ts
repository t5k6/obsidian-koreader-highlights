import { type App, Notice, type TFile } from "obsidian";
import { KeyedQueue, throwIfAborted } from "src/lib/concurrency";
import { err, isErr, ok, type Result } from "src/lib/core/result";
import type { AppFailure } from "src/lib/errors/types";
import {
  buildPromptMessage,
  createMergeContext,
  determineMergeStrategy,
} from "src/lib/merge/mergeCore";
import * as noteCore from "src/lib/noteCore";
import type KoreaderImporterPlugin from "src/main";
import type { LoggingService } from "src/services/LoggingService";
import type {
  DuplicateChoice,
  DuplicateHandlingSession,
  DuplicateMatch,
  IDuplicateHandlingModal,
  LuaMetadata,
} from "src/types";
import type { TemplateManager } from "../parsing/TemplateManager";
import type { NotePersistenceService } from "./NotePersistenceService";

type MergeMode = "replace" | "merge";

// Define a clear result type for the successful result of handleDuplicate.
type MergeActionResult = {
  status: "created" | "merged" | "automerged" | "skipped" | "keep-both";
  file: TFile | null;
};

// Define a clear result type for a successful merge operation.
type MergeSuccessResult = {
  file: TFile;
  hasConflicts?: boolean;
};

export class MergeHandler {
  private readonly log;
  private readonly modalQueue = new KeyedQueue();
  private readonly mergeQueue = new KeyedQueue();
  private applyToAllCache: {
    choice: DuplicateChoice;
    applyToAll: boolean;
  } | null = null;

  constructor(
    private app: App,
    private plugin: KoreaderImporterPlugin,
    private modalFactory: (
      app: App,
      match: DuplicateMatch,
      message: string,
      session: DuplicateHandlingSession,
    ) => IDuplicateHandlingModal,
    private templateManager: TemplateManager,
    private persistence: NotePersistenceService,
    private loggingService: LoggingService,
  ) {
    this.log = this.loggingService.scoped("MergeHandler");
  }

  /**
   * Reset the internal apply-to-all cache (called between import runs).
   */
  public resetApplyToAllCache(): void {
    this.applyToAllCache = null;
  }

  async handleDuplicate(
    analysis: DuplicateMatch,
    bodyProvider: () => Promise<string>,
    message?: string,
    opts?: { signal?: AbortSignal },
  ): Promise<Result<MergeActionResult, AppFailure>> {
    throwIfAborted(opts?.signal);

    // Pure strategy determination
    const context = createMergeContext(analysis, {
      autoMergeOnAddition: this.plugin.settings.autoMergeOnAddition,
    });
    const strategy = determineMergeStrategy(context);

    switch (strategy) {
      case "auto-merge":
        return this.executeAutoMerge(analysis, bodyProvider, opts);
      case "prompt-user":
        return this.executeWithUserPrompt(analysis, bodyProvider, message, opts);
      // ... other cases for future extensibility
      default:
        return this.executeWithUserPrompt(analysis, bodyProvider, message, opts);
    }
  }

  private async executeAutoMerge(
    analysis: DuplicateMatch,
    bodyProvider: () => Promise<string>,
    opts?: { signal?: AbortSignal },
  ): Promise<Result<MergeActionResult, AppFailure>> {
    this.log.info(`Auto-merging additions into ${analysis.file.path}`);
    throwIfAborted(opts?.signal);
    const newBody = await bodyProvider();
    const res = await this._performMerge(
      analysis.file,
      newBody,
      analysis.luaMetadata,
      "merge",
      opts,
    );
    if (isErr(res)) {
      this.log.error(`Auto-merge failed for ${analysis.file.path}`, res.error);
      return err(res.error);
    }
    return ok({ status: "automerged", file: res.value.file });
  }

  private async executeWithUserPrompt(
    analysis: DuplicateMatch,
    bodyProvider: () => Promise<string>,
    message?: string,
    opts?: { signal?: AbortSignal },
  ): Promise<Result<MergeActionResult, AppFailure>> {
    const promptResult = buildPromptMessage(analysis, this.plugin.settings.highlightsFolder);
    const promptMessage = promptResult.ok
      ? promptResult.value
      : message || "Duplicate detected – choose an action";

    const choice = await this.promptUser(analysis, promptMessage);

    switch (choice) {
      case "replace": {
        throwIfAborted(opts?.signal);
        const newBody = await bodyProvider();
        const result = await this._performMerge(
          analysis.file,
          newBody,
          analysis.luaMetadata,
          "replace",
          opts,
        );
        if (isErr(result)) {
          this.log.error(`Replace failed for ${analysis.file.path}`, result.error);
          return err(result.error);
        }
        return ok({ status: "merged", file: result.value.file });
      }
      case "merge": {
        throwIfAborted(opts?.signal);
        const newBody = await bodyProvider();
        const res = await this._performMerge(
          analysis.file,
          newBody,
          analysis.luaMetadata,
          "merge",
          opts,
        );
        if (isErr(res)) {
          this.log.error(`Merge failed for ${analysis.file.path}`, res.error);
          return err(res.error);
        }
        return ok({ status: "merged", file: res.value.file });
      }
      case "keep-both":
        return ok({ status: "keep-both", file: null });
      default:
        return ok({ status: "skipped", file: null });
    }
  }

  private async promptUser(analysis: DuplicateMatch, message: string): Promise<DuplicateChoice> {
    return this.modalQueue.run("duplicate-modal", async () => {
      // Check internal apply-to-all cache first
      if (this.applyToAllCache?.applyToAll && this.applyToAllCache?.choice) {
        return this.applyToAllCache.choice;
      }

      // Check global silent import setting
      if (this.plugin.settings.silentImport) {
        const strategy = this.plugin.settings.defaultMergeStrategy;
        this.log.info(
          `Silent import mode: applying '${strategy}' strategy to ${analysis.file.path}`,
        );
        return strategy;
      }

      // Fallback to modal
      const session: DuplicateHandlingSession = {
        applyToAll: false,
        choice: null,
      };
      const modal = this.modalFactory(this.app, analysis, message, session);
      const res = await modal.openAndGetChoice();
      const choice = res.choice ?? "skip";

      if (res.applyToAll) {
        this.applyToAllCache = { choice, applyToAll: true };
      }
      return choice;
    });
  }

  // --- Inlined Merge Logic  ---
  private async _performMerge(
    file: TFile,
    incomingBody: string,
    luaMetadata: LuaMetadata,
    mode: MergeMode,
    opts?: { signal?: AbortSignal },
  ): Promise<Result<MergeSuccessResult, AppFailure>> {
    return this.mergeQueue.run(`merge:${file.path}`, async () => {
      const idResult = await this.persistence.ensureId(file);
      if (isErr(idResult)) {
        return err({
          kind: "WriteFailed",
          path: file.path,
          cause: idResult.error,
        });
      }
      const uid = idResult.value;

      const baseContentResult = await this.persistence.readSnapshotById(uid);
      const baseContent = isErr(baseContentResult) ? null : baseContentResult.value;

      const compiledResult = await this.templateManager.getCompiledTemplateResult();
      if (isErr(compiledResult)) return err(compiledResult.error);

      let prepResult: noteCore.MergePreparation;
      if (mode === "replace") {
        prepResult = noteCore.prepareForReplace(
          luaMetadata,
          incomingBody,
          this.plugin.settings.frontmatter,
        );
      } else {
        const mergePrepResult = noteCore.prepareForMerge({
          baseSnapshotBody: baseContent,
          incomingBody,
          lua: luaMetadata,
          settings: this.plugin.settings,
          compiledTemplate: compiledResult.value,
        });
        if (isErr(mergePrepResult)) {
          return err({
            kind: "ReadFailed",
            path: file.path,
            cause: mergePrepResult.error,
          });
        }
        prepResult = mergePrepResult.value;
      }

      if (!prepResult.snapshotUsed && prepResult.kind === "conflicted") {
        this.log.info(
          `Merge for ${file.path} used fallback strategy: ${prepResult.diagnostics.reason}`,
        );
        if (prepResult.diagnostics.userMessage) {
          new Notice(prepResult.diagnostics.userMessage);
        }
      }

      // Wrap the updater to detect whether actual content conflicts were produced.
      // prepResult.kind === "conflicted" only indicates a missing snapshot, not
      // real content conflicts. The real hasConflict from mergeNoteBodies is
      // captured inside the updater closure, so we intercept it here.
      let detectedContentConflict = false;
      const wrappedUpdater: import("src/types").NoteUpdater = async (doc) => {
        const result = await prepResult.updater(doc);
        if (result && !detectedContentConflict && result.frontmatter?.conflicts === "unresolved") {
          detectedContentConflict = true;
        }
        return result;
      };

      const atomicRes = await this.persistence.updateNoteAtomically({
        file,
        updater: wrappedUpdater,
        uid,
        signal: opts?.signal,
      });

      if (isErr(atomicRes)) return atomicRes;

      // Determine if conflicts were present:
      // - prepResult.kind === "conflicted" when snapshot was missing (all changes shown as conflicts)
      // - detectedContentConflict when the annotation merge actually produced conflicts
      const conflictsExist = prepResult.kind === "conflicted" || detectedContentConflict;

      return ok({ file: atomicRes.value.file, hasConflicts: conflictsExist });
    });
  }
}
