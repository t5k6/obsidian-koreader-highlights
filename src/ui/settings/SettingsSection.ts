import { type App, Component } from "obsidian";
import type KoreaderImporterPlugin from "src/main";
import type { DebouncedFn } from "src/types";

export abstract class SettingsSection extends Component {
  protected app: App;
  private contentContainer: HTMLElement | null = null;
  private renderScope: Component | null = null;

  constructor(
    protected plugin: KoreaderImporterPlugin,
    protected debouncedSave: DebouncedFn,
    public title: string,
    private startOpen = false,
  ) {
    super();
    this.app = plugin.app;
  }

  public display(containerEl: HTMLElement): void {
    const details = containerEl.createEl("details", {
      cls: "koreader-settings-section",
    });
    // Set attributes separately to satisfy stricter createEl typings
    details.setAttr("data-title", this.title);
    if (this.startOpen) {
      details.setAttr("open", "true");
      details.open = true;
    } else {
      details.open = false;
    }

    details.createEl("summary", { text: this.title });
    this.contentContainer = details.createDiv();
    this.beginRender();
    this.renderContent(this.contentContainer);
  }

  onunload() {
    this.renderScope?.unload();
    this.renderScope = null;
    this.contentContainer = null;
  }

  protected abstract renderContent(containerEl: HTMLElement): void;

  /**
   * Initialize a new render scope, disposing any previous one.
   * All components created during a render should be registered via `own()`
   * so they are automatically cleaned up on rerender or section unload.
   */
  private beginRender(): void {
    this.renderScope?.unload();
    this.renderScope = new Component();
    this.addChild(this.renderScope);
  }

  /**
   * Re-render only this section's content, preserving the <details> shell
   * and its open/close state. Avoids a full settings tab rebuild.
   */
  protected rerenderContent(): void {
    if (this.contentContainer) {
      this.beginRender();
      this.contentContainer.empty();
      this.renderContent(this.contentContainer);
    }
  }

  /**
   * Register a child component owned by the current render.
   * The component is automatically unloaded when the section rerenders or unloads.
   */
  protected own<C extends Component>(child: C): C {
    if (!this.renderScope) {
      throw new Error("SettingsSection.own() called outside of a render");
    }
    this.renderScope.addChild(child);
    return child;
  }
}
