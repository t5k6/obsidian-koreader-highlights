import type { App, TFile } from "obsidian";
import {
  EMPTY_HELD,
  type HeldLocks,
  isAbortError,
  LockKeys,
  type LockManager,
  throwIfAborted,
} from "src/lib/concurrency";
import { err, isErr, ok, type Result } from "src/lib/core/result";
import { extractUidFromFrontmatter } from "src/lib/core/uidRules";
import { toFailure } from "src/lib/errors/mapper";
import {
  type AppFailure,
  type AppResult,
  isAppFailure,
  type ParseFailure,
} from "src/lib/errors/types";
import * as noteCore from "src/lib/noteCore";
import { isTFile } from "src/lib/obsidian/typeguards";
import type { FileSystemService } from "src/services/FileSystemService";
import type { LoggingService } from "src/services/LoggingService";
import type {
  BookMetadata,
  EditFileOptions,
  EditFileResult,
  FileMetadataExtractor,
  NoteUpdater,
} from "src/types";

export class NoteEditorService implements FileMetadataExtractor {
  private readonly log;

  constructor(
    private readonly app: App,
    private readonly loggingService: LoggingService,
    private readonly fs: FileSystemService,
    private readonly locks: LockManager,
  ) {
    this.log = this.loggingService.scoped("NoteEditorService");
  }

  /**
   * Atomically edit a note by reading, applying a pure updater, and writing back.
   *
   * Holds `note:<path>` for the whole read-modify-write, so it excludes every
   * other writer of the same note (`NoteWriter`, `IdentityStore`, `MergeHandler`).
   */
  public async editFile(
    file: TFile,
    updater: NoteUpdater,
    options: EditFileOptions = {},
  ): Promise<AppResult<EditFileResult>> {
    return this.locks.withKey(
      LockKeys.note(file.path),
      (held) => this.editFileLocked(held, file, updater, options),
      EMPTY_HELD,
    );
  }

  /**
   * The body of {@link editFile}, for callers that already hold `note:<path>`.
   *
   * The caller must hold `note:` for the whole read-modify-write: the byte
   * write goes through `fs.modifyVaultFileWithRetry`, which serialises the byte
   * layer but cannot make the read and the write atomic by itself.
   */
  public async editFileLocked(
    held: HeldLocks,
    file: TFile,
    updater: NoteUpdater,
    options: EditFileOptions = {},
  ): Promise<AppResult<EditFileResult>> {
    held.assertHolds(LockKeys.note(file.path), "NoteEditorService.editFileLocked");
    throwIfAborted(options.signal);
    const initialMtime = file.stat.mtime ?? 0;

    // Use the service's own parseFile method, which handles I/O and cancellation
    const parseResult = await this.parseFile(file, options.signal);
    if (isErr(parseResult)) {
      this.log.error("editFile: failed to parse current content, aborting edit.", {
        file: file.path,
        error: parseResult.error,
      });
      return err({
        kind: "ReadFailed",
        path: file.path,
        cause: parseResult.error,
      });
    }
    const currentDoc = {
      frontmatter: parseResult.value.frontmatter,
      body: parseResult.value.body,
    };

    const maybeNext = await updater(currentDoc);
    const nextDoc = maybeNext ?? {
      frontmatter: currentDoc.frontmatter,
      body: currentDoc.body,
    };

    const fmEqual = noteCore.areFrontmattersEqual(currentDoc.frontmatter, nextDoc.frontmatter);
    const bodyEqual = currentDoc.body === nextDoc.body;
    if (options.skipIfNoChange && fmEqual && bodyEqual) {
      return ok({ changed: false, file });
    }

    const newContent = noteCore.reconstructNoteContent(nextDoc.frontmatter, nextDoc.body);

    if (options.beforeWrite) {
      const pre = await options.beforeWrite({
        file,
        newContent,
        currentDoc,
        nextDoc,
      });
      if (isErr(pre as Result<void, AppFailure>)) {
        return pre as unknown as AppResult<EditFileResult>;
      }
    }

    throwIfAborted(options.signal);
    if (options.detectConcurrentModification) {
      const currentFile = this.app.vault.getAbstractFileByPath(file.path);
      if (isTFile(currentFile)) {
        if (currentFile.stat.mtime > initialMtime) {
          this.log.warn("editFile: concurrent modification detected", {
            file: file.path,
          });
          return err({
            kind: "WriteFailed",
            path: file.path,
            cause: "ConcurrentModification",
          });
        }
      } else {
        return err({
          kind: "WriteFailed",
          path: file.path,
          cause: "ConcurrentModification",
        });
      }
    }

    const writeRes = await this.fs.modifyVaultFileWithRetry(file, newContent, held);
    if (isErr(writeRes)) {
      this.log.error("editFile: write failed", {
        file: file.path,
        error: writeRes.error,
      });
      return err(writeRes.error as AppFailure);
    }

    try {
      await options.afterWrite?.({ file, newContent, currentDoc, nextDoc });
    } catch (e) {
      this.log.warn("editFile: afterWrite hook threw", e);
    }

    return ok({ changed: true, file });
  }

  /**
   * Fast, in-place frontmatter edit using Obsidian's API.
   * Returns a structured Result instead of throwing, so callers stay on the
   * Result channel and don't need to catch/re-wrap AppFailures.
   */
  public async editFrontmatter(
    file: TFile,
    updater: (fm: Record<string, any>) => void,
    signal?: AbortSignal,
  ): Promise<Result<void, AppFailure>> {
    return this.locks.withKey(
      LockKeys.note(file.path),
      (held) => this.editFrontmatterLocked(held, file, updater, signal),
      EMPTY_HELD,
    );
  }

  /**
   * The body of {@link editFrontmatter}, for callers that already hold
   * `note:<path>`.
   *
   * `processFrontMatter` is an Obsidian-side read-modify-write that never goes
   * through `FileSystemService`, so it takes `vault:<path>` itself. That is the
   * only way to exclude byte writes (`writeVaultTextAtomic`, `writeVaultFile`)
   * on the same note. `note:` (40) < `vault:` (60), so the nesting is legal.
   */
  public async editFrontmatterLocked(
    held: HeldLocks,
    file: TFile,
    updater: (fm: Record<string, any>) => void,
    signal?: AbortSignal,
  ): Promise<Result<void, AppFailure>> {
    held.assertHolds(LockKeys.note(file.path), "NoteEditorService.editFrontmatterLocked");
    try {
      throwIfAborted(signal);
      const vaultKey = LockKeys.vault(file.path);
      await this.locks.withKey(
        vaultKey,
        async (vaultHeld) => {
          vaultHeld.assertHolds(vaultKey, "NoteEditorService.editFrontmatterLocked");
          await this.app.fileManager.processFrontMatter(file, (fm: any) => {
            updater(fm as unknown as Record<string, any>);
          });
        },
        held,
      );
      return ok(undefined);
    } catch (e) {
      this.log.error("editFrontmatter failed", { file: file.path, error: e });
      return err(isAppFailure(e) ? e : toFailure(e, file.path, "WriteFailed"));
    }
  }

  /**
   * [STATEFUL SHELL] Asynchronously parses a TFile into a structured result.
   *
   * Lock-free by design: this is an advisory read. Correctness for a
   * read-modify-write comes from re-reading inside {@link editFileLocked}, not
   * from the caller's read. Locking readers would only add contention.
   */
  public async parseFile(
    file: TFile,
    signal?: AbortSignal,
  ): Promise<Result<{ frontmatter: Record<string, unknown>; body: string }, ParseFailure>> {
    throwIfAborted(signal);
    const readResult = await this.fs.readVaultText(file.path);

    if (isErr(readResult)) {
      this.log.warn(`Failed to read file during parseFile: ${file.path}`, readResult.error);
      return err({
        kind: "YamlParseError",
        message: "Failed to read file",
      });
    }

    return noteCore.parseNoteContent(readResult.value);
  }

  /**
   * [STATEFUL SHELL] Extracts minimal book metadata for indexing.
   *
   * Lock-free read (advisory; see {@link parseFile}).
   */
  public async extractMetadata(file: TFile, signal?: AbortSignal): Promise<BookMetadata | null> {
    try {
      throwIfAborted(signal);
      const fm = await this.getFrontmatterFromFile(file, signal);
      return fm ? noteCore.extractBookMetadata(fm, file.path) : null;
    } catch (e) {
      if (!isAbortError(e)) {
        this.log.warn(`extractMetadata failed for ${file.path}`, e);
      }
      return null;
    }
  }

  /**
   * [STATEFUL SHELL] Extracts a validated note UID, prioritizing the metadata cache.
   *
   * Lock-free read (advisory; see {@link parseFile}).
   */
  public async extractUid(file: TFile, signal?: AbortSignal): Promise<string | undefined> {
    try {
      throwIfAborted(signal);
      const fm = await this.getFrontmatterFromFile(file, signal);
      return extractUidFromFrontmatter(fm);
    } catch (e) {
      if (!isAbortError(e)) {
        this.log.warn(`extractUid failed for ${file.path}`, e);
      }
      return;
    }
  }

  /**
   * [STATEFUL HELPER] Gets frontmatter from a file, prioritizing the metadata cache.
   *
   * Lock-free read (advisory; see {@link parseFile}).
   */
  private async getFrontmatterFromFile(
    file: TFile,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown> | null> {
    throwIfAborted(signal);
    const cache = this.app.metadataCache.getFileCache(file);
    if (cache?.frontmatter) {
      return cache.frontmatter;
    }
    // Read partial content for performance if not cached
    const content = await this.readPartial(file, 4096);
    const parsed = noteCore.parseNoteContent(content);

    return !isErr(parsed) ? parsed.value.frontmatter : null;
  }

  /**
   * Reads the first N bytes of a file as text, without decoding the entire file.
   * Used to extract frontmatter from files that miss the metadata cache.
   *
   * Note: Obsidian's DataAdapter does not support true partial reads from disk.
   * Using readBinary avoids the full UTF-8 decode that readVaultText would perform,
   * reducing memory pressure for large files.
   */
  private async readPartial(file: TFile, bytes: number): Promise<string> {
    try {
      const buffer = await this.app.vault.adapter.readBinary(file.path);
      const partial = buffer.slice(0, bytes);
      return new TextDecoder().decode(partial);
    } catch (e) {
      this.log.warn(`readPartial failed for ${file.path}`, e);
      return "";
    }
  }

  public async setFrontmatterFields(
    file: TFile,
    patch: Record<string, unknown>,
  ): Promise<Result<void, AppFailure>> {
    return this.editFrontmatter(file, (fm) => {
      for (const [k, v] of Object.entries(patch)) {
        if (v === undefined) delete fm[k];
        else fm[k] = v;
      }
    });
  }
}
