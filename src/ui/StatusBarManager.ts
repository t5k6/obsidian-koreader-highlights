import { type App, Component, Notice, setIcon, type TFile } from "obsidian";

import { isErr } from "src/lib/core/result";
import type KoreaderImporterPlugin from "src/main";
import type { CommandManager } from "src/services/command/CommandManager";
import { notifyOnError } from "src/services/interaction/notificationUtils";
import type { IndexCoordinator } from "src/services/vault/index/IndexCoordinator";
import { runAsyncOnElement } from "src/ui/utils/actionUtils";

/**
 * Manages the status bar item to refresh the current KOReader note.
 * The item is only visible when the active file is a tracked KOReader note.
 * Uses IndexCoordinator's synchronous in-memory path mirror for fast checks.
 */

export class StatusBarManager extends Component {
  private statusBarItem!: HTMLElement;

  constructor(
    private readonly app: App,
    private readonly plugin: KoreaderImporterPlugin,
    private readonly localIndex: IndexCoordinator,
    private readonly commandManager: CommandManager,
  ) {
    super();
  }

  override onload(): void {
    // Create status bar item via plugin API (correct surface for Obsidian)
    this.statusBarItem = this.plugin.addStatusBarItem();
    this.statusBarItem.addClass("koreader-statusbar-item", "mod-clickable");
    setIcon(this.statusBarItem, "refresh-cw");
    this.statusBarItem.ariaLabel = "Refresh KOReader highlights for this note";
    this.statusBarItem.style.display = "none"; // hidden by default

    this.registerDomEvent(this.statusBarItem, "click", () => this.handleStatusBarClick());
    this.registerEvent(this.app.workspace.on("active-leaf-change", () => this.updateVisibility()));

    // Initial state
    this.updateVisibility();
  }

  override onunload(): void {
    this.statusBarItem?.remove();
  }

  private updateVisibility(): void {
    const file = this.app.workspace.getActiveFile();
    if (file && this.isRefreshable(file)) {
      this.statusBarItem.style.display = "";
    } else {
      this.statusBarItem.style.display = "none";
    }
  }

  private isRefreshable(file: TFile): boolean {
    if (file.extension !== "md") return false;
    // Synchronous check via IndexCoordinator's in-memory path mirror
    return this.localIndex.hasFile(file.path);
  }

  private async handleStatusBarClick(): Promise<void> {
    const file = this.app.workspace.getActiveFile();
    if (!file) return;

    let resultMessage = "";
    await runAsyncOnElement(
      this.statusBarItem,
      async () => {
        const res = await notifyOnError(this.commandManager.executeRefreshCurrentNote(file), {
          message: () => "Refresh failed. See console for details.",
        });
        if (isErr(res)) return;
        const changed = !!res.value?.changed;
        resultMessage = changed
          ? "KOReader highlights refreshed for this book."
          : "No new highlights found for this book.";
      },
      {
        inProgress: "Refreshing…",
        original: "Refresh KOReader highlights for this note",
      },
    );

    if (resultMessage) new Notice(resultMessage, 5000);
  }
}
