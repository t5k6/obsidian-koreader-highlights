import { Notice } from "obsidian";
import type { LoggingService } from "src/services/LoggingService";
import type { IndexDatabase, RebuildStatus } from "src/services/vault/index/IndexDatabase";

export class IndexRebuildStatusService {
  private readonly log;
  private unsubscribe?: () => void;

  constructor(
    private readonly indexDb: IndexDatabase,
    logging: LoggingService,
  ) {
    this.log = logging.scoped("IndexRebuildStatusService");
  }

  public initialize(): void {
    this.unsubscribe = this.indexDb.onRebuildStatus((status) => {
      this.handleRebuildStatus(status);
    });
  }

  private handleRebuildStatus(status: RebuildStatus): void {
    switch (status.phase) {
      case "rebuilding":
        // No user-visible action needed during rebuild — only surface completion/failure
        break;
      case "complete":
        new Notice("Index rebuild completed successfully", 3000);
        this.log.info("Index rebuild completed");
        break;
      case "failed":
        new Notice(
          `Index rebuild failed: ${status.error instanceof Error ? status.error.message : status.error}`,
          8000,
        );
        this.log.error("Index rebuild failed", status.error);
        break;
      case "cancelled":
        new Notice("Index rebuild was cancelled", 3000);
        this.log.info("Index rebuild cancelled");
        break;
      case "idle":
        // No action needed
        break;
    }
  }

  public dispose(): void {
    this.unsubscribe?.();
  }
}
