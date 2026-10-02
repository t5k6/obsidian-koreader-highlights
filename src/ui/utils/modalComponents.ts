import { ButtonComponent, type Modal, Setting } from "obsidian";

export interface ButtonSpec {
  text: string;
  onClick: () => void;
  icon?: string;
  cta?: boolean;
  warning?: boolean;
  disabled?: boolean;
  tooltip?: string;
}

export function createApplyToAllToggle(
  container: HTMLElement,
  initialValue: boolean,
  onChange: (value: boolean) => void,
): Setting {
  return new Setting(container)
    .setName("Apply to all remaining files in this import")
    .setDesc("Use the same action for all subsequent items during this run.")
    .addToggle((toggle) =>
      toggle.setValue(initialValue).onChange((value) => {
        onChange(value);
      }),
    );
}

/**
 * Creates a standardized button row inside a modal.
 * Returns the created components so callers can update them later
 * (e.g. enable/disable) without DOM queries.
 */
export function createButtonRow(parentEl: HTMLElement, buttons: ButtonSpec[]): ButtonComponent[] {
  const container = parentEl.createDiv({ cls: "modal-button-container" });
  return buttons.map((spec) => {
    const btn = new ButtonComponent(container).setButtonText(spec.text).onClick(spec.onClick);

    if (spec.icon) {
      btn.setIcon(spec.icon);
      btn.buttonEl.addClass("mod-both");
    }
    if (spec.cta) btn.setCta();
    if (spec.warning) btn.setWarning();
    if (spec.disabled) btn.setDisabled(true);
    if (spec.tooltip) btn.setTooltip(spec.tooltip);
    return btn;
  });
}

export function renderValidationError(
  container: HTMLElement,
  messages: string | string[],
): HTMLElement {
  container.empty(); // Clear previous errors
  const el = container.createDiv({
    cls: "koreader-inline-error",
  });
  // Set ARIA role separately to satisfy stricter typings on createDiv options
  el.setAttr("role", "alert");

  if (Array.isArray(messages)) {
    if (messages.length > 0) {
      const listEl = el.createEl("ul");
      for (const msg of messages) {
        listEl.createEl("li", { text: msg });
      }
    }
  } else if (messages) {
    el.setText(messages);
  }

  return el;
}

let dialogTitleCounter = 0;

/**
 * Applies shared dialog ARIA plumbing to a modal:
 * - `role="dialog"` + `aria-modal="true"` on the modal container
 * - `aria-labelledby` pointing at the title element (auto-id'd if needed)
 * - `tabindex="-1"` on `contentEl` so the `contentEl.focus()` fallback works
 *
 * Call from `onOpen()` after setting the title text.
 */
export function setupDialog(modal: Modal): void {
  modal.modalEl.setAttr("role", "dialog");
  modal.modalEl.setAttr("aria-modal", "true");
  if (!modal.titleEl.id) {
    modal.titleEl.id = `koreader-modal-title-${++dialogTitleCounter}`;
  }
  modal.modalEl.setAttr("aria-labelledby", modal.titleEl.id);
  modal.contentEl.setAttr("tabindex", "-1");
}

/**
 * Focuses the first focusable element inside `contentEl`, or `contentEl`
 * itself when nothing is focusable (requires `setupDialog` for the tabindex).
 * Runs inside `requestAnimationFrame` so the DOM is laid out first.
 */
export function focusFirstIn(contentEl: HTMLElement, preferred?: HTMLElement | null): void {
  requestAnimationFrame(() => {
    const target =
      preferred ??
      contentEl.querySelector<HTMLElement>(
        'input:not([disabled]), textarea:not([disabled]), button:not([disabled]), [tabindex="0"]',
      );
    if (target) {
      target.focus();
    } else {
      contentEl.focus();
    }
  });
}

/**
 * Registers Enter as a shortcut for the enabled CTA when focus is not on
 * an interactive control. Focused controls retain their native behavior;
 * an unavailable CTA is a no-op, never an implicit cancellation.
 */
export function registerEnterActivatesCta(modal: Modal): void {
  modal.scope.register([], "Enter", (evt) => {
    if (evt.isComposing || evt.defaultPrevented) return;
    const active = modal.contentEl.ownerDocument.activeElement;
    if (
      active &&
      modal.contentEl.contains(active) &&
      active.closest(
        'button, input, textarea, select, a[href], [contenteditable="true"], [role="button"], [role="checkbox"]',
      )
    ) {
      return;
    }
    if (!evt.repeat) {
      modal.contentEl.querySelector<HTMLButtonElement>("button.mod-cta:not([disabled])")?.click();
    }
    return false;
  });
}
