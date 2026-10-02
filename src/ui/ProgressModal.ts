import type { App } from "obsidian";
import { Pathing } from "src/lib/pathing";
import { createButtonRow, setupDialog } from "src/ui/utils/modalComponents";
import { PromiseModal } from "./PromiseModal";

/**
 * Modal that displays import progress with optional cancellation.
 */
export class ProgressModal extends PromiseModal<void> {
  private statusEl!: HTMLElement;
  private progressEl: HTMLProgressElement | null = null;
  private spinnerEl: HTMLElement | null = null;
  private total: number | null = null;
  private controller: AbortController;
  private baseTitle: string;

  constructor(app: App, title?: string) {
    super(app);
    this.controller = new AbortController();
    this.baseTitle = title ?? "Importing Highlights and Notes";
  }

  /**
   * Sets the status text displayed in the progress modal.
   */
  public setStatus(text: string): void {
    if (this.statusEl) {
      this.statusEl.setText(text);
    }
  }

  public get abortSignal(): AbortSignal {
    return this.controller.signal;
  }

  onOpen(): void {
    const { contentEl, titleEl } = this;

    contentEl.empty();
    titleEl.setText(this.baseTitle);
    setupDialog(this);

    this.statusEl = contentEl.createEl("p", {
      text: "Collecting files...",
    });
    this.statusEl.setAttr("role", "status");
    this.statusEl.setAttr("aria-live", "polite");

    // Build the full DOM up front; elements are toggled via display.
    this.progressEl = contentEl.createEl("progress");
    this.progressEl.style.display = "none"; // hidden until setTotal()

    this.spinnerEl = contentEl.createDiv({ cls: "koreader-spinner" });
    this.spinnerEl.style.display = "none"; // hidden until setIndeterminate(true)

    createButtonRow(contentEl, [
      { text: "Cancel", warning: true, onClick: () => this.cancelAndAbort() },
    ]);
  }

  onClose(): void {
    if (!this.controller.signal.aborted) {
      this.controller.abort();
    }
    super.onClose();
  }

  private cancelAndAbort(): void {
    if (!this.controller.signal.aborted) {
      this.controller.abort();
    }
    this.cancel();
  }

  /**
   * Toggles the indeterminate (spinner) state.
   * In this state, the progress bar is hidden, and an animated spinner is shown.
   */
  public setIndeterminate(on: boolean): void {
    if (!this.progressEl || !this.spinnerEl) return;

    if (on) {
      // Show spinner, hide progress bar. Title resets to base since a
      // percentage is meaningless in the indeterminate state.
      this.spinnerEl.style.display = "";
      this.progressEl.style.display = "none";
      this.titleEl.setText(this.baseTitle);
    } else {
      this.spinnerEl.style.display = "none";
      if (this.total !== null) {
        this.progressEl.style.display = "";
      }
    }
  }

  public setTotal(total: number): void {
    // Guard against zero/negative totals: treat them as "unknown total"
    // rather than producing NaN percentages.
    this.total = total > 0 ? total : null;

    // Setting a total always implies the state is now determinate.
    // Must run AFTER `this.total` is assigned: setIndeterminate(false) only
    // un-hides the progress bar when a total is already known.
    this.setIndeterminate(false);

    if (total <= 0) {
      console.warn(`ProgressModal.setTotal called with non-positive total: ${total}`);
    }
    this.setStatus("Processing files...");

    if (this.progressEl) {
      this.progressEl.max = Math.max(total, 0);
      this.progressEl.value = 0;
    }
  }

  updateProgress(completed: number, currentFileOrMessage?: string): void {
    if (this.progressEl && this.total !== null && this.total > 0) {
      this.progressEl.value = completed;
      const percentage = Math.min(100, Math.max(0, Math.round((completed / this.total) * 100)));
      this.titleEl.setText(`${this.baseTitle} (${percentage}%)`);
    } else if (this.progressEl) {
      // Unknown total: keep the bar indeterminate and the title percentage-free.
      this.progressEl.removeAttribute("value");
      this.titleEl.setText(this.baseTitle);
    }
    if (currentFileOrMessage) {
      // If it's a path, show basename; otherwise show the message as-is
      const maybeBasename = /[\\/]/.test(currentFileOrMessage)
        ? Pathing.systemBasename(currentFileOrMessage)
        : currentFileOrMessage;
      this.setStatus(`Processing: ${maybeBasename}`);
    }
  }
}
