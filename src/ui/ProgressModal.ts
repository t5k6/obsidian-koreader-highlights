import type { App } from "obsidian";
import { Pathing } from "src/lib/pathing";
import { createButtonRow } from "src/ui/utils/modalComponents";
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

    this.statusEl = contentEl.createEl("p", {
      text: "Collecting files...",
    });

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
    if (on) {
      // If the spinner doesn't exist, create it.
      if (!this.spinnerEl) {
        this.spinnerEl = this.contentEl.createDiv({ cls: "koreader-spinner" });
      }
      this.spinnerEl.style.display = "";

      // Hide the progress bar if it exists.
      if (this.progressEl) {
        this.progressEl.style.display = "none";
      }

      // Reset title to base, as percentage is meaningless here.
      this.titleEl.setText(this.baseTitle);
    } else {
      // Hide the spinner if it exists.
      if (this.spinnerEl) {
        this.spinnerEl.style.display = "none";
      }
      // Show the progress bar if it exists.
      if (this.progressEl) {
        this.progressEl.style.display = "";
      }
    }
  }

  public setTotal(total: number) {
    // Setting a total always implies the state is now determinate.
    this.setIndeterminate(false);

    this.total = total;
    this.setStatus("Processing files...");

    // Create progress element if it doesn't exist yet.
    if (!this.progressEl) {
      const el = document.createElement("progress");
      this.progressEl = el;
      const buttonContainer = this.contentEl.querySelector(".modal-button-container");
      if (buttonContainer && buttonContainer.parentElement) {
        buttonContainer.parentElement.insertBefore(el, buttonContainer);
      } else {
        this.contentEl.appendChild(el);
      }
    }
    this.progressEl.max = total;
    this.progressEl.value = 0;
  }

  updateProgress(completed: number, currentFileOrMessage?: string) {
    if (this.progressEl && this.total !== null) {
      this.progressEl.value = completed;
      const percentage = Math.round((completed / this.total) * 100);
      this.titleEl.setText(`${this.baseTitle} (${percentage}%)`);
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
