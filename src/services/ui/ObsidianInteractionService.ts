import { type App, Notice, type TFile } from "obsidian";
import type { StaleLocationSession } from "src/types";
import { InteractionModal } from "src/ui/InteractionModal";
import { RestoreBackupModal } from "src/ui/RestoreBackupModal";
import { confirmStaleLocation } from "src/ui/utils/promptUtils";
import type { NotePersistenceService } from "../vault/NotePersistenceService";
import type { InteractionService, StaleLocationDecision } from "./InteractionService";

/**
 * Obsidian-based implementation of `InteractionService`.
 * Wraps `InteractionModal`, `RestoreBackupModal`, and `confirmStaleLocation`
 * so that service code never needs to import UI components directly.
 */
export class ObsidianInteractionService implements InteractionService {
  constructor(private readonly app: App) {}

  async confirm(options: {
    title: string;
    message: string;
    ctaText?: string;
    cancelText?: string;
  }): Promise<boolean> {
    return InteractionModal.confirm(this.app, options);
  }

  async confirmStaleLocation(
    params: {
      title: string;
      message: string;
      session: StaleLocationSession;
    },
    signal?: AbortSignal,
  ): Promise<StaleLocationDecision> {
    return confirmStaleLocation(this.app, params, signal);
  }

  async showRestoreBackup(persistence: NotePersistenceService, file: TFile): Promise<void> {
    try {
      const modal = new RestoreBackupModal(this.app, persistence, file);
      await modal.openAndAwaitResult();
    } catch (error) {
      console.error("Restore failed:", error);
      new Notice("Restore failed. Check console for details.", 5000);
    }
  }
}
