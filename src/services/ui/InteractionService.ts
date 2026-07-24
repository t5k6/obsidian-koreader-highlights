import type { TFile } from "obsidian";
import type { NotePersistenceService } from "src/services/vault/NotePersistenceService";
import type { StaleLocationSession } from "src/types";

export type StaleLocationDecision = "merge-stale" | "create-new" | "skip-stale";

/**
 * Abstraction layer between `services/` logic and `ui/` modal implementations.
 *
 * By injecting this interface instead of importing `InteractionModal`,
 * `RestoreBackupModal`, or `promptUtils` directly, service code remains
 * decoupled from the UI layer and testable without a full Obsidian environment.
 */
export interface InteractionService {
  /**
   * Show a confirm/cancel dialog.
   * Returns `true` if the user confirmed, `false` otherwise.
   */
  confirm(options: {
    title: string;
    message: string;
    ctaText?: string;
    cancelText?: string;
  }): Promise<boolean>;

  /**
   * Show a stale-location choice dialog.
   * Supports an "apply to all" session.
   */
  confirmStaleLocation(
    params: {
      title: string;
      message: string;
      session: StaleLocationSession;
    },
    signal?: AbortSignal,
  ): Promise<StaleLocationDecision>;

  /**
   * Open the restore-backup modal for a given note file.
   */
  showRestoreBackup(persistence: NotePersistenceService, file: TFile): Promise<void>;
}
