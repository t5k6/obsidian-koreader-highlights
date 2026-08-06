import type { App } from "obsidian";
import {
  createApplyToAllToggle,
  createButtonRow,
  ModalContentBuilder,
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
    contentEl.addClass("duplicate-modal-container");
    contentEl.addClass("duplicate-modal");
    contentEl.setAttr("aria-labelledby", "modal-title");

    const sidebar = contentEl.createDiv({
      cls: "duplicate-modal-sidebar",
    });
    // Set data attribute separately to satisfy stricter createDiv typings
    sidebar.setAttr("data-type", this.match.matchType);

    const main = contentEl.createDiv();

    const builder = new ModalContentBuilder(main);
    builder.addStatusHeader({
      title: this.title,
      badge: { type: this.match.matchType, label: this.getMatchTypeLabel() },
      headingLevel: 2,
    });
    const h2 = main.querySelector("h2");
    if (h2) h2.setAttr("id", "modal-title");

    const msg = main.createDiv("duplicate-message");
    msg.createEl("p", { text: this.message });
    builder.addFilePath(this.match.file.path, () =>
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
      builder.addStatsList("Summary of Changes", items);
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
    this.scope.register([], "Enter", () => {
      const primaryButton = this.contentEl.querySelector<HTMLButtonElement>(".cta:not([disabled])");
      if (primaryButton) {
        primaryButton.click();
      } else {
        this.handleChoice("skip");
      }
      return false;
    });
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
    requestAnimationFrame(() => {
      const primaryBtn = this.contentEl.querySelector<HTMLElement>(".cta:not([disabled])");
      if (primaryBtn) {
        primaryBtn.focus();
      } else {
        this.contentEl.focus();
      }
    });
  }

  private handleChoice(choice: DuplicateChoice) {
    // Guard: merge can only be triggered when it's safe
    if (choice === "merge" && !this.canMerge()) {
      return;
    }
    this.resolveAndClose({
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
