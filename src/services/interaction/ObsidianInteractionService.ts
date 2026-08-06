import { type App, Notice, type TFile } from "obsidian";
import type { StaleLocationChoice } from "src/types";
import { InteractionModal } from "src/ui/InteractionModal";
import { RestoreBackupModal } from "src/ui/RestoreBackupModal";
import type { NotePersistenceService } from "../vault/NotePersistenceService";
import type { InteractionService, StaleLocationDecision } from "./InteractionService";

/**
 * Obsidian-based implementation of `InteractionService`.
 * Wraps `InteractionModal`, `RestoreBackupModal`, and stale-location prompting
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
      initialApplyToAll?: boolean;
    },
    signal?: AbortSignal,
  ): Promise<{ choice: StaleLocationDecision; applyToAll: boolean }> {
    const result = await InteractionModal.choice<StaleLocationChoice>(this.app, {
      title: params.title,
      message: params.message,
      choices: [
        {
          value: "merge-stale",
          label: "Merge into existing note",
          cta: true,
        },
        { value: "create-new", label: "Create new note" },
      ],
      applyToAll: { initial: params.initialApplyToAll ?? false },
    });
    if (signal?.aborted) {
      return { choice: "skip-stale", applyToAll: false };
    }

    const finalChoice: StaleLocationDecision = result.choice ?? "skip-stale";
    return { choice: finalChoice, applyToAll: result.applyToAll };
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
