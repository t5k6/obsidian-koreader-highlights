import { type App, Setting, type TextComponent } from "obsidian";
import { PromiseModal } from "./PromiseModal";
import {
  createApplyToAllToggle,
  createButtonRow,
  focusFirstIn,
  registerEnterActivatesCta,
  setupDialog,
} from "./utils/modalComponents";

// --- Type-Safe Configuration (Discriminated Union) ---

type InteractionModalConfig = {
  mode: "confirm";
  title: string;
  message?: string | string[];
  ctaText?: string;
  cancelText?: string;
};

type InteractionModalConfigMap = {
  confirm: InteractionModalConfig;
  prompt: {
    mode: "prompt";
    title: string;
    message?: string | string[];
    placeholder?: string;
    defaultValue?: string;
  };
  choice: {
    mode: "choice";
    title: string;
    message?: string | string[];
    choices: Array<{
      value: string;
      label: string;
      cta?: boolean;
      warning?: boolean;
    }>;
    /**
     * Show an "Apply to all" toggle. The `initial` value seeds the toggle state.
     * Presence of this field renders the toggle; absence hides it.
     */
    applyToAll?: { initial: boolean };
  };
};

// --- Internal result type (non-generic; factories cast at the boundary) ---

type ResolvedResult =
  | { mode: "confirm"; value: boolean }
  | { mode: "prompt"; value: string | null }
  | { mode: "choice"; value: { choice: string | null; applyToAll: boolean } };

/**
 * A consolidated, type-safe modal for common user interactions like prompts and confirmations.
 */
export class InteractionModal extends PromiseModal<ResolvedResult> {
  private value: string;
  private inputComponent?: TextComponent;

  private constructor(
    app: App,
    private options: InteractionModalConfigMap[keyof InteractionModalConfigMap],
  ) {
    super(app);
    this.value = this.options.mode === "prompt" ? (this.options.defaultValue ?? "") : "";
  }

  // --- Static Factory Methods ---

  public static async prompt(
    app: App,
    options: {
      title: string;
      message?: string | string[];
      placeholder?: string;
      defaultValue?: string;
    },
  ): Promise<string | null> {
    const modal = new InteractionModal(app, { mode: "prompt", ...options });
    const res = await modal.openAndAwaitResult();
    return res !== null && res.mode === "prompt" ? res.value : null;
  }

  public static async confirm(
    app: App,
    options: {
      title: string;
      message?: string | string[];
      ctaText?: string;
      cancelText?: string;
    },
  ): Promise<boolean> {
    const modal = new InteractionModal(app, { mode: "confirm", ...options });
    const res = await modal.openAndAwaitResult();
    return res !== null && res.mode === "confirm" ? res.value : false;
  }

  public static async choice<T extends string>(
    app: App,
    options: Omit<InteractionModalConfigMap["choice"], "mode">,
  ): Promise<{ choice: T | null; applyToAll: boolean }> {
    const modal = new InteractionModal(app, { mode: "choice", ...options });
    const res = await modal.openAndAwaitResult();
    if (res === null || res.mode !== "choice") {
      return { choice: null, applyToAll: options.applyToAll?.initial ?? false };
    }
    // The generic T is a caller-side convenience and is not runtime-checked.
    return {
      choice: res.value.choice as T | null,
      applyToAll: res.value.applyToAll,
    };
  }

  // --- Internal Rendering and Logic ---

  onOpen(): void {
    const { contentEl, titleEl } = this;

    contentEl.empty();
    titleEl.setText(this.options.title);
    setupDialog(this);

    this.renderMessage(contentEl, this.options.message);

    switch (this.options.mode) {
      case "confirm":
        createButtonRow(contentEl, [
          {
            text: this.options.cancelText ?? "Cancel",
            onClick: () => this.finish({ mode: "confirm", value: false }),
          },
          {
            text: this.options.ctaText ?? "Proceed",
            cta: true,
            onClick: () => this.finish({ mode: "confirm", value: true }),
          },
        ]);
        break;

      case "prompt": {
        const options = this.options;
        new Setting(contentEl).addText((text: TextComponent) => {
          this.inputComponent = text;
          text
            .setPlaceholder(options.placeholder ?? "")
            .setValue(this.value)
            .onChange((v) => {
              this.value = v;
            });
          text.inputEl.addEventListener("focus", () => text.inputEl.select());
        });
        createButtonRow(contentEl, [
          { text: "Cancel", onClick: () => this.cancel() },
          { text: "Submit", cta: true, onClick: () => this.submitPrompt() },
        ]);
        break;
      }

      case "choice": {
        let applyToAll = this.options.applyToAll?.initial ?? false;
        const buttons = this.options.choices.map((c) => ({
          text: c.label,
          cta: c.cta,
          warning: c.warning,
          onClick: () =>
            this.finish({
              mode: "choice",
              value: { choice: c.value, applyToAll },
            }),
        }));
        createButtonRow(contentEl, buttons);

        if (this.options.applyToAll) {
          createApplyToAllToggle(contentEl, applyToAll, (value) => {
            applyToAll = value;
          });
        }
        break;
      }
    }

    if (this.options.mode === "prompt") {
      this.scope.register([], "Enter", (evt) => {
        if (evt.isComposing || evt.defaultPrevented) return;
        const active = contentEl.ownerDocument.activeElement;
        if (active !== this.inputComponent?.inputEl && active !== contentEl) return;
        if (!evt.repeat) this.submitPrompt();
        return false;
      });
    } else {
      registerEnterActivatesCta(this);
    }

    // Set initial focus
    focusFirstIn(contentEl, this.inputComponent?.inputEl);
  }

  /**
   * Renders a message as one or more paragraphs. An array renders each entry
   * as its own paragraph, so multi-line messages keep their line structure.
   */
  private renderMessage(container: HTMLElement, message: string | string[] | undefined): void {
    if (!message) return;
    for (const line of Array.isArray(message) ? message : [message]) {
      container.createEl("p", { text: line });
    }
  }

  private submitPrompt(): void {
    const trimmed = this.value.trim();
    this.finish({ mode: "prompt", value: trimmed ? trimmed : null });
  }
}
