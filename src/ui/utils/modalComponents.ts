import { ButtonComponent, Setting, setIcon } from "obsidian";

/**
 * ModalContentBuilder: helper for building rich modal content with consistent semantics/styles.
 * Stateless; operates on a provided container element.
 */
export class ModalContentBuilder {
  constructor(private container: HTMLElement) {}

  /**
   * Adds a status header with optional icon and badge.
   */
  addStatusHeader(config: {
    title: string;
    badge?: { type: string; label: string };
    icon?: string;
    headingLevel?: 1 | 2 | 3 | 4 | 5 | 6;
    containerClass?: string;
  }): this {
    const header = this.container.createDiv("modal-status-header");
    if (config.containerClass) header.addClass(config.containerClass);
    if (config.icon) setIcon(header.createSpan("modal-icon"), config.icon);
    const level = config.headingLevel ?? 2;
    header.createEl(`h${level}` as any, { text: config.title });
    if (config.badge) {
      const badge = header.createEl("span", {
        cls: "badge",
        text: config.badge.label,
      });
      (badge as HTMLElement).dataset.type = config.badge.type;
    }
    return this;
  }

  /**
   * Adds a file path row with file icon and optional click handler.
   */
  addFilePath(path: string, onClick?: () => void, containerClass?: string): this {
    const pathLine = this.container.createDiv("modal-file-path");
    if (containerClass) pathLine.addClass(containerClass);
    setIcon(pathLine.createSpan(), "file-text");
    const pathEl = pathLine.createSpan({ text: path });
    if (onClick) {
      pathEl.addClass("mod-clickable");
      (pathEl as HTMLElement).onclick = onClick;
    }
    return this;
  }

  /**
   * Adds a titled list of stats, where items may be typed (data-change-type).
   */
  addStatsList(
    title: string,
    items: Array<{ text: string; type?: "add" | "modify" | "info" }>,
    containerClass?: string,
  ): this {
    const section = this.container.createDiv("modal-stats");
    if (containerClass) section.addClass(containerClass);
    section.createEl("h4", { text: title });
    const list = section.createEl("ul");
    for (const item of items) {
      const li = list.createEl("li", { text: item.text });
      if (item.type) (li as HTMLElement).dataset.changeType = item.type;
    }
    return this;
  }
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
 */
export function createButtonRow(
  parentEl: HTMLElement,
  buttons: Array<{
    text: string;
    onClick: () => void;
    icon?: string;
    cta?: boolean;
    warning?: boolean;
    disabled?: boolean;
    tooltip?: string;
  }>,
): void {
  const container = parentEl.createDiv({ cls: "modal-button-container" });
  buttons.forEach((spec) => {
    const btn = new ButtonComponent(container).setButtonText(spec.text).onClick(spec.onClick);

    if (spec.icon) {
      btn.setIcon(spec.icon);
      btn.buttonEl.addClass("mod-both");
    }
    if (spec.cta) btn.setCta();
    if (spec.warning) btn.setWarning();
    if (spec.disabled) btn.setDisabled(true);
    if (spec.tooltip) btn.setTooltip(spec.tooltip);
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
