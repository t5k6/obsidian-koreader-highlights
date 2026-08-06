import type { TFile } from "obsidian";
import type { NotePersistenceService } from "src/services/vault/NotePersistenceService";

export type StaleLocationDecision = "merge-stale" | "create-new" | "skip-stale";

/**
 * Abstraction layer between `services/` logic and `ui/` modal implementations.
 *
 * By injecting this interface instead of importing `InteractionModal`,
 * `RestoreBackupModal`, or other UI components directly, service code remains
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
   * Returns the user's choice and whether "apply to all" was selected.
   */
  confirmStaleLocation(
    params: {
      title: string;
      message: string;
      initialApplyToAll?: boolean;
    },
    signal?: AbortSignal,
  ): Promise<{ choice: StaleLocationDecision; applyToAll: boolean }>;

  /**
   * Open the restore-backup modal for a given note file.
   */
  showRestoreBackup(persistence: NotePersistenceService, file: TFile): Promise<void>;
}
