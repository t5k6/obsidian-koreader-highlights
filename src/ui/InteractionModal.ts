import { type App, Setting, type TextComponent } from "obsidian";
import { PromiseModal } from "./PromiseModal";
import { createApplyToAllToggle, createButtonRow } from "./utils/modalComponents";

// --- Type-Safe Configuration (Discriminated Union) ---

type InteractionModalConfig =
  | {
      mode: "confirm";
      title: string;
      message: string;
      ctaText?: string;
      cancelText?: string;
      placeholder?: string;
      session?: { applyToAll: boolean };
    }
  | {
      mode: "prompt";
      title: string;
      message?: string;
      placeholder?: string;
      defaultValue?: string;
      session?: { applyToAll: boolean };
    }
  | {
      mode: "choice";
      title: string;
      message: string;
      placeholder?: string;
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
      /** @deprecated Use `applyToAll` instead */
      session?: { applyToAll: boolean };
    };

// --- Type-Safe Result ---

type InteractionModalResult<C extends InteractionModalConfig> = C["mode"] extends "confirm"
  ? boolean
  : C["mode"] extends "prompt"
    ? string | null
    : C["mode"] extends "choice"
      ? { choice: string | null; applyToAll: boolean }
      : never;

/**
 * A consolidated, type-safe modal for common user interactions like prompts and confirmations.
 */
export class InteractionModal<C extends InteractionModalConfig> extends PromiseModal<
  InteractionModalResult<C>
> {
  private value: string;
  private inputComponent?: TextComponent;

  private constructor(
    app: App,
    private options: C,
  ) {
    super(app);
    this.value = this.options.mode === "prompt" ? (this.options.defaultValue ?? "") : "";
  }

  // --- Static Factory Methods ---

  public static async prompt(
    app: App,
    options: {
      title: string;
      message?: string;
      placeholder?: string;
      defaultValue?: string;
    },
  ): Promise<string | null> {
    const modal = new InteractionModal(app, { mode: "prompt", ...options });
    return modal.openAndAwaitResult();
  }

  public static async confirm(
    app: App,
    options: {
      title: string;
      message: string;
      ctaText?: string;
      cancelText?: string;
    },
  ): Promise<boolean> {
    const modal = new InteractionModal(app, { mode: "confirm", ...options });
    const result = await modal.openAndAwaitResult();
    return result ?? false;
  }

  public static async choice<T extends string>(
    app: App,
    options: Omit<Extract<InteractionModalConfig, { mode: "choice" }>, "mode">,
  ): Promise<{ choice: T | null; applyToAll: boolean }> {
    const modal = new InteractionModal(app, { mode: "choice", ...options });
    const res = (await modal.openAndAwaitResult()) as {
      choice: string | null;
      applyToAll: boolean;
    } | null;
    return {
      choice: (res?.choice as T | null) ?? null,
      applyToAll:
        res?.applyToAll ?? options.applyToAll?.initial ?? options.session?.applyToAll ?? false,
    };
  }

  // --- Internal Rendering and Logic ---

  onOpen(): void {
    const { contentEl, titleEl } = this;

    contentEl.empty();
    titleEl.setText(this.options.title);

    if (this.options.message) {
      contentEl.createEl("p", { text: this.options.message });
    }

    switch (this.options.mode) {
      case "confirm":
        createButtonRow(contentEl, [
          {
            text: this.options.cancelText ?? "Cancel",
            onClick: () => this.resolveAndClose(false as any),
          },
          {
            text: this.options.ctaText ?? "Proceed",
            cta: true,
            onClick: () => this.resolveAndClose(true as any),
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
          { text: "Cancel", onClick: () => this.resolveAndClose(null as any) },
          { text: "Submit", cta: true, onClick: () => this.submitPrompt() },
        ]);
        break;
      }

      case "choice": {
        let applyToAll =
          this.options.applyToAll?.initial ?? this.options.session?.applyToAll ?? false;
        const buttons = this.options.choices.map((c) => ({
          text: c.label,
          cta: c.cta,
          warning: c.warning,
          onClick: () =>
            this.resolveAndClose({
              choice: c.value,
              applyToAll,
            } as any),
        }));
        createButtonRow(contentEl, buttons);

        if (this.options.applyToAll || this.options.session) {
          createApplyToAllToggle(contentEl, applyToAll, (value) => {
            applyToAll = value;
          });
        }
        break;
      }
    }

    // Setup Enter key
    this.scope.register([], "Enter", () => {
      if (this.options.mode === "prompt") {
        this.submitPrompt();
      } else {
        const primaryButton =
          this.contentEl.querySelector<HTMLButtonElement>(".cta:not([disabled])");
        if (primaryButton) {
          primaryButton.click();
        } else {
          this.cancel();
        }
      }
    });

    // Set initial focus
    requestAnimationFrame(() => {
      const focusable =
        this.inputComponent?.inputEl ??
        this.contentEl.querySelector<HTMLElement>(
          'input:not([disabled]), textarea:not([disabled]), button:not([disabled]), [tabindex="0"]',
        );
      if (focusable) {
        focusable.focus();
      } else {
        this.contentEl.focus();
      }
    });
  }

  private submitPrompt(): void {
    const trimmed = this.value.trim();
    this.resolveAndClose((trimmed ? trimmed : null) as InteractionModalResult<C>);
  }
}
