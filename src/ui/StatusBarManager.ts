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
 * Uses IndexCoordinator's synchronous in-memory path mirror for fast checks,
 * and re-evaluates visibility when that mirror changes.
 */

export class StatusBarManager extends Component {
  private statusBarItem!: HTMLElement;
  private refreshing = false;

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

    // Keyboard operability (the item is a plain div otherwise)
    this.statusBarItem.setAttribute("role", "button");
    this.statusBarItem.tabIndex = 0;
    this.registerDomEvent(this.statusBarItem, "keydown", (evt: KeyboardEvent) => {
      if (evt.key === "Enter" || evt.key === " ") {
        evt.preventDefault();
        void this.handleStatusBarClick();
      }
    });

    this.registerDomEvent(this.statusBarItem, "click", () => this.handleStatusBarClick());
    this.registerEvent(this.app.workspace.on("active-leaf-change", () => this.updateVisibility()));

    // Re-evaluate visibility when the tracked-paths mirror changes
    // (imports, deletions, renames can add/remove the active file).
    const unsubscribe = this.localIndex.onTrackedPathsChanged(() => this.updateVisibility());
    this.register(() => unsubscribe());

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
    if (this.refreshing) return; // reentrancy guard
    const file = this.app.workspace.getActiveFile();
    if (!file) return;

    this.refreshing = true;
    let resultMessage = "";
    try {
      await runAsyncOnElement(
        this.statusBarItem,
        async () => {
          try {
            const res = await notifyOnError(this.commandManager.executeRefreshCurrentNote(file), {
              message: () => "Refresh failed. See console for details.",
            });
            if (isErr(res)) return;
            const changed = !!res.value?.changed;
            resultMessage = changed
              ? "KOReader highlights refreshed for this book."
              : "No new highlights found for this book.";
          } catch (err) {
            // notifyOnError only handles rejected Result promises, not throws
            console.error("Refresh failed:", err);
            new Notice("Refresh failed unexpectedly.", 5000);
          }
        },
        {
          inProgress: "Refreshing…",
          original: "Refresh KOReader highlights for this note",
        },
      );

      if (resultMessage) new Notice(resultMessage, 5000);
    } finally {
      this.refreshing = false;
    }
  }
}
