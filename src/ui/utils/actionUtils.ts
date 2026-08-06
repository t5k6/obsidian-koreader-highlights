import type { ButtonComponent } from "obsidian";

export type LabelSet = { inProgress: string; original?: string };

/**
 * Runs an async action on an Obsidian ButtonComponent.
 * Disables the button and updates its label while the action runs,
 * then restores the original state (even on errors).
 */
export async function runAsyncOnButton<T>(
  btn: ButtonComponent,
  action: () => Promise<T>,
  labels: LabelSet,
): Promise<T> {
  const originalText = btn.buttonEl?.innerText ?? "";
  btn.setDisabled(true);
  btn.setButtonText(labels.inProgress);
  try {
    return await action();
  } finally {
    btn.setDisabled(false);
    btn.setButtonText(labels.original ?? originalText);
  }
}

/**
 * Runs an async action on a plain HTMLElement (e.g. status bar item).
 * Disables the element, updates its accessible label, and removes it from
 * the tab order while the action runs, then restores the original state.
 */
export async function runAsyncOnElement<T>(
  el: HTMLElement,
  action: () => Promise<T>,
  labels: LabelSet,
): Promise<T> {
  const originalAria = el.ariaLabel ?? "";
  const originalTabIndex = el.getAttribute("tabindex");
  el.classList.add("is-disabled");
  el.style.pointerEvents = "none";
  el.tabIndex = -1;
  el.ariaLabel = labels.inProgress;
  try {
    return await action();
  } finally {
    el.classList.remove("is-disabled");
    el.style.pointerEvents = "";
    if (originalTabIndex !== null) {
      el.tabIndex = Number(originalTabIndex);
    } else {
      el.removeAttribute("tabindex");
    }
    el.ariaLabel = labels.original ?? originalAria;
  }
}
