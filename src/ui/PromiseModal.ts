import { Modal } from "obsidian";

/**
 * Minimal promise-based modal base class.
 * Provides only the promise resolution infrastructure.
 * Subclasses handle their own rendering, shortcuts, and focus in `onOpen()`.
 *
 * Semantics: subclasses store their result via `finish()`; the caller's
 * promise settles in `onClose()`, i.e. AFTER subclass cleanup has run.
 */
export class PromiseModal<T> extends Modal {
  private result: T | null = null;
  private settled = false;
  private opened = false;
  private resolvePromise: ((value: T | null) => void) | null = null;

  /**
   * Opens the modal and returns a promise that resolves with the result.
   * Throws if the modal is already open (prevents stranding the first caller).
   */
  openAndAwaitResult(): Promise<T | null> {
    if (this.opened) {
      throw new Error("PromiseModal is already open");
    }
    return new Promise((resolve) => {
      this.resolvePromise = resolve;
      this.result = null;
      this.settled = false;
      this.opened = true;
      this.open();
    });
  }

  /** Stores the result. Ignored if the modal has already settled. */
  protected setResult(result: T): void {
    if (!this.settled) this.result = result;
  }

  /** Stores the result and closes the modal; `onClose()` then settles the promise. */
  protected finish(result: T): void {
    this.setResult(result);
    this.close();
  }

  /**
   * Cancels the modal (resolves with null via `onClose`).
   */
  cancel(): void {
    this.close();
  }

  onClose(): void {
    if (!this.settled) {
      this.settled = true;
      const resolve = this.resolvePromise;
      this.resolvePromise = null;
      this.opened = false;
      resolve?.(this.result);
    }
    super.onClose();
  }
}
