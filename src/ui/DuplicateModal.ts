import type { App } from "obsidian";
import { setIcon } from "obsidian";
import {
  createApplyToAllToggle,
  createButtonRow,
  focusFirstIn,
  registerEnterActivatesCta,
  setupDialog,
} from "src/ui/utils/modalComponents";
import type {
  DuplicateChoice,
  DuplicateHandlingSession,
  DuplicateMatch,
  IDuplicateHandlingModal,
} from "../types";
import { PromiseModal } from "./PromiseModal";

export class DuplicateHandlingModal
  extends PromiseModal<{ choice: DuplicateChoice | null; applyToAll: boolean }>
  implements IDuplicateHandlingModal
{
  private applyToAll: boolean;

  constructor(
    app: App,
    private match: DuplicateMatch,
    private message: string,
    session: DuplicateHandlingSession,
    private title = "Duplicate Highlights Found",
  ) {
    super(app);
    // Copy initial value from session (session itself is immutable)
    this.applyToAll = session.applyToAll;
  }

  async openAndGetChoice(): Promise<{
    choice: DuplicateChoice | null;
    applyToAll: boolean;
  }> {
    const res = await this.openAndAwaitResult();
    // If user cancels (Escape), res is null. Map this to a 'skip' choice.
    if (res === null) {
      return {
        choice: "skip",
        applyToAll: this.applyToAll,
      };
    }
    return res;
  }

  private canMerge(): boolean {
    return this.match.matchType !== "exact" && this.match.canMergeSafely;
  }

  onOpen(): void {
    const { contentEl, titleEl } = this;
    titleEl.setText("");
    contentEl.empty();
    setupDialog(this);
    contentEl.addClass("duplicate-modal-container");
    contentEl.addClass("duplicate-modal");
    contentEl.setAttr("aria-labelledby", "modal-title");

    const sidebar = contentEl.createDiv({
      cls: "duplicate-modal-sidebar",
    });
    // Set data attribute separately to satisfy stricter createDiv typings
    sidebar.setAttr("data-type", this.match.matchType);

    const main = contentEl.createDiv();

    this.renderStatusHeader(main);

    const msg = main.createDiv("duplicate-message");
    msg.createEl("p", { text: this.message });
    this.renderFilePath(main, this.match.file.path, () =>
      this.app.workspace.openLinkText(this.match.file.path, "", false),
    );

    if (this.match.matchType !== "exact") {
      const items: Array<{ text: string; type?: "add" | "modify" | "info" }> = [];
      if (this.match.newHighlights > 0)
        items.push({
          text: `This import will add ${this.match.newHighlights} new highlight(s).`,
          type: "add",
        });
      if (this.match.modifiedHighlights > 0)
        items.push({
          text: `This import will update ${this.match.modifiedHighlights} existing highlight(s).`,
          type: "modify",
        });
      if ((this.match.removedHighlights ?? 0) > 0)
        items.push({
          text: `This import will keep ${this.match.removedHighlights} highlight(s) that are no longer in KOReader, under a "Removed in KOReader" section.`,
          type: "info",
        });
      this.renderStatsList(main, "Summary of Changes", items);
    }

    const settingsEl = main.createDiv("duplicate-settings");
    createApplyToAllToggle(settingsEl, this.applyToAll, (value) => {
      this.applyToAll = value;
    });

    const isExactMatch = this.match.matchType === "exact";
    const isMergeDisabled = !this.canMerge();
    let mergeTooltip = "Performs a 3-way merge, combining your local edits with new highlights.";
    if (isExactMatch) mergeTooltip = "Merge is disabled because the content is identical.";
    else if (!this.match.canMergeSafely)
      mergeTooltip =
        "Merge is disabled. A snapshot of the previously imported version was not found.";

    createButtonRow(main, [
      {
        text: "Merge",
        icon: "git-merge",
        cta: !isMergeDisabled, // This is the primary action
        disabled: isMergeDisabled,
        tooltip: mergeTooltip,
        onClick: () => this.handleChoice("merge"),
      },
      {
        text: "Replace",
        icon: "replace-all",
        warning: true,
        tooltip: "Overwrites the existing note. Any local edits will be lost.",
        onClick: () => this.handleChoice("replace"),
      },
      {
        text: "Keep Both",
        icon: "copy",
        tooltip: "Creates a new, separate note for the incoming highlights.",
        onClick: () => this.handleChoice("keep-both"),
      },
      {
        text: "Skip",
        icon: "x",
        cta: isMergeDisabled,
        tooltip: "Skips importing this book for now.",
        onClick: () => this.handleChoice("skip"),
      },
    ]);

    const shortcuts = main.createDiv("duplicate-shortcuts");
    shortcuts.appendText("Shortcuts: ");
    shortcuts.createEl("kbd", { text: "Enter" });
    shortcuts.appendText(` to ${isMergeDisabled ? "Skip" : "Merge"}, `);
    shortcuts.createEl("kbd", { text: "Esc" });
    shortcuts.appendText(" to Skip");

    // Register keyboard shortcuts — handlers must return false to stop propagation
    this.scope.register([], "Escape", () => {
      this.handleChoice("skip");
      return false;
    });
    registerEnterActivatesCta(this);
    if (this.canMerge()) {
      this.scope.register(["Mod"], "m", () => {
        this.handleChoice("merge");
        return false;
      });
    }
    this.scope.register(["Mod"], "r", () => {
      this.handleChoice("replace");
      return false;
    });
    this.scope.register(["Mod"], "k", () => {
      this.handleChoice("keep-both");
      return false;
    });
    this.scope.register(["Mod"], "s", () => {
      this.handleChoice("skip");
      return false;
    });

    // Set initial focus
    focusFirstIn(
      this.contentEl,
      this.contentEl.querySelector<HTMLElement>(".mod-cta:not([disabled])"),
    );
  }

  private renderStatusHeader(container: HTMLElement): void {
    const header = container.createDiv("modal-status-header");
    const h2 = header.createEl("h2", { text: this.title });
    h2.id = "modal-title";
    const badge = header.createEl("span", {
      cls: "badge",
      text: this.getMatchTypeLabel(),
    });
    badge.dataset.type = this.match.matchType;
  }

  private renderFilePath(container: HTMLElement, path: string, onClick: () => void): void {
    const pathLine = container.createDiv("modal-file-path");
    setIcon(pathLine.createSpan(), "file-text");
    const pathEl = pathLine.createSpan({ text: path });
    pathEl.addClass("mod-clickable");
    pathEl.onclick = onClick;
  }

  private renderStatsList(
    container: HTMLElement,
    title: string,
    items: Array<{ text: string; type?: "add" | "modify" | "info" }>,
  ): void {
    const section = container.createDiv("modal-stats");
    section.createEl("h4", { text: title });
    const list = section.createEl("ul");
    for (const item of items) {
      const li = list.createEl("li", { text: item.text });
      if (item.type) li.dataset.changeType = item.type;
    }
  }

  private handleChoice(choice: DuplicateChoice) {
    // Guard: merge can only be triggered when it's safe
    if (choice === "merge" && !this.canMerge()) {
      return;
    }
    this.finish({
      choice,
      applyToAll: this.applyToAll,
    });
  }

  private getMatchTypeLabel(): string {
    return {
      exact: "Exact Match",
      updated: "Updated Content",
      divergent: "Content Differs",
    }[this.match.matchType];
  }
}
