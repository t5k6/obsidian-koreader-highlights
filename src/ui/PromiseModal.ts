import { Modal } from "obsidian";

/**
 * Minimal promise-based modal base class.
 * Provides only the promise resolution infrastructure.
 * Subclasses handle their own rendering, shortcuts, and focus in `onOpen()`.
 */
export class PromiseModal<T> extends Modal {
  private resolvePromise: ((value: T | null) => void) | null = null;
  private hasResolved = false;

  /**
   * Opens the modal and returns a promise that resolves with the result.
   */
  async openAndAwaitResult(): Promise<T | null> {
    return new Promise((resolve) => {
      this.resolvePromise = resolve;
      this.hasResolved = false;
      this.open();
    });
  }

  onClose(): void {
    if (this.resolvePromise && !this.hasResolved) {
      this.resolvePromise(null);
      this.resolvePromise = null;
      this.hasResolved = true;
    }
  }

  /**
   * Resolves the modal with a result and closes it.
   */
  resolveAndClose(result: T): void {
    if (this.hasResolved) return;
    this.hasResolved = true;
    if (this.resolvePromise) {
      this.resolvePromise(result);
      this.resolvePromise = null;
    }
    this.close();
  }

  /**
   * Cancels the modal (resolves with null) and closes it.
   */
  cancel(): void {
    this.resolveAndClose(null as unknown as T);
  }
}
