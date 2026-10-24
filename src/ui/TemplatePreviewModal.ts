import {
  type App,
  Component,
  debounce,
  MarkdownRenderer,
  Notice,
  Setting,
  type TextAreaComponent,
} from "obsidian";
import { isTFile } from "src/lib/obsidian/typeguards";
import { compile, renderGroup, validateTemplate } from "src/lib/templateCore";
import type { TemplateManager } from "src/services/parsing/TemplateManager";
import { createButtonRow, focusFirstIn, setupDialog } from "src/ui/utils/modalComponents";
import type { Annotation, TemplateDefinition } from "../types";
import { PromiseModal } from "./PromiseModal";

// --- Static Example Data (Unchanged) ---
const EXAMPLE_ANNOTATION_GROUP: Annotation[] = [
  {
    chapter: "The Beginning",
    datetime: new Date().toISOString(),
    pageno: 42,
    text: "This is a sample highlight text. It demonstrates how the main content of a highlight will look.",
    note: "This is a note attached to the highlight. It can contain extra thoughts or references.",
    pos0: "0",
    pos1: "1",
  },
];
const EXAMPLE_RENDER_CONTEXT = {
  isFirstInChapter: true,
  separators: [],
};

export class TemplatePreviewModal extends PromiseModal<boolean> {
  private editableContent: string;
  private readonly originalContent: string;
  private readonly isCustomTemplate: boolean;
  private readonly templatePath: string | null;
  private readonly noteQuotingMode: "auto" | "manual" | "never";

  private editorComponent!: TextAreaComponent;
  private previewEl!: HTMLElement;
  private validationEl!: HTMLElement;
  private debouncedRefresh: (() => void) & { cancel: () => void };
  private renderGeneration = 0;
  /**
   * Standalone Component for scoping MarkdownRenderer renders to this modal's lifecycle.
   * Modal does not extend Component in all Obsidian type definitions, so we own one explicitly.
   */
  private renderComponent = new Component();

  // Cache compiled template to avoid recompilation on every preview refresh
  private lastCompiledContent: string = "";
  private compiledTemplateFn?: (data: any) => string;

  constructor(
    app: App,
    templateManager: TemplateManager,
    private template: Omit<TemplateDefinition, "id"> & { path?: string },
  ) {
    super(app);

    this.isCustomTemplate = !!template.path;
    this.templatePath = template.path ?? null;
    this.originalContent = template.content;
    this.editableContent = template.content;
    this.noteQuotingMode = templateManager.plugin.settings.template.noteQuotingMode;

    this.debouncedRefresh = debounce(() => this.refreshPreview(), 300, true) as (() => void) & {
      cancel: () => void;
    };
  }

  onClose(): void {
    this.debouncedRefresh.cancel();
    this.renderGeneration++;
    this.renderComponent.unload();
    super.onClose();
  }

  onOpen(): void {
    const { contentEl, titleEl } = this;
    contentEl.empty();
    contentEl.addClass("koreader-template-editor-modal");
    titleEl.setText(
      this.isCustomTemplate ? `Edit: ${this.template.name}` : `Preview: ${this.template.name}`,
    );
    setupDialog(this);
    contentEl.createEl("p", { text: this.template.description });

    const mainContainer = contentEl.createDiv({
      cls: "koreader-editor-container",
    });

    // Left Pane: Editor
    const editorPane = mainContainer.createDiv({ cls: "koreader-editor-pane" });
    editorPane.createEl("h3", { text: "Template Code" });

    const editorSetting = new Setting(editorPane).addTextArea((text) => {
      this.editorComponent = text;
      text.setValue(this.editableContent).onChange((value) => {
        this.editableContent = value;
        this.debouncedRefresh();
      });

      text.inputEl.addClass("koreader-template-editor-textarea");

      if (!this.isCustomTemplate) {
        text.setDisabled(true);
        text.inputEl.title =
          "Built-in templates cannot be edited directly. Use 'Create from Built-in...' to make an editable copy.";
      }
    });

    editorSetting.settingEl.addClass("koreader-template-editor-setting");

    // Validation feedback (unknown variables, missing required vars) so a
    // template never fails silently. Warnings do not block saving/importing.
    this.validationEl = editorPane.createDiv({ cls: "koreader-template-validation" });

    // Right Pane: Preview
    const previewPane = mainContainer.createDiv({
      cls: "koreader-preview-pane",
    });
    previewPane.createEl("h3", { text: "Live Preview" });
    this.previewEl = previewPane.createDiv({
      cls: "template-preview-rendered",
    });

    // Action Buttons
    createButtonRow(contentEl, [
      {
        text: "Save & Close",
        cta: true,
        disabled: !this.isCustomTemplate,
        onClick: () => this.handleSave(),
      },
      {
        text: "Revert",
        disabled: !this.isCustomTemplate,
        onClick: () => this.handleRevert(),
      },
      {
        text: "Close",
        onClick: () => this.cancel(),
      },
    ]);

    // Register Escape key
    this.scope.register([], "Escape", () => this.cancel());

    // Set initial focus
    focusFirstIn(contentEl);

    // Load the render component
    this.renderComponent.load();

    // Initial render
    this.refreshPreview();
  }

  private async handleSave(): Promise<void> {
    if (!this.isCustomTemplate || !this.templatePath) return;

    const file = this.app.vault.getAbstractFileByPath(this.templatePath);
    if (!isTFile(file)) {
      new Notice(`Error: Template file not found at ${this.templatePath}`);
      return;
    }

    try {
      await this.app.vault.modify(file, this.editableContent);
      new Notice(`Template '${file.basename}' saved.`);
      this.finish(true); // Signal that a save occurred
    } catch (error) {
      new Notice("Error saving template. See console for details.");
      console.error("Failed to save template:", error);
    }
  }

  private handleRevert(): void {
    if (!this.isCustomTemplate) return;
    this.editableContent = this.originalContent;
    this.editorComponent.setValue(this.originalContent);
    // Clear cache to force recompilation on revert
    this.lastCompiledContent = "";
    this.compiledTemplateFn = undefined;
    this.refreshPreview();
    new Notice("Changes have been reverted.");
  }

  private renderValidation(): void {
    if (!this.validationEl) return;

    const { errors, warnings } = validateTemplate(this.editableContent);
    const sections: string[] = [];

    if (errors.length > 0) {
      sections.push("This template will be rejected at import:", ...errors.map((e) => `• ${e}`));
    }
    if (warnings.length > 0) {
      sections.push("Warnings (the template still imports):", ...warnings.map((w) => `• ${w}`));
    }

    this.validationEl.empty();
    this.validationEl.removeClass("mod-error");
    this.validationEl.removeClass("mod-warning");
    if (sections.length === 0) return;

    this.validationEl.addClass(errors.length > 0 ? "mod-error" : "mod-warning");
    this.validationEl.setText(sections.join("\n"));
  }

  private async refreshPreview(): Promise<void> {
    // If onOpen hasn't run correctly, avoid throwing from preview updates.
    if (!this.previewEl) return;

    this.renderValidation();

    const generation = ++this.renderGeneration;

    this.previewEl.setText("Rendering…");

    // Only recompile if template content has changed
    if (this.editableContent !== this.lastCompiledContent) {
      try {
        this.compiledTemplateFn = compile(this.editableContent, {
          noteQuotingMode: this.noteQuotingMode,
        });
        this.lastCompiledContent = this.editableContent;
      } catch (e) {
        // Show compilation errors immediately
        this.previewEl.empty();
        this.previewEl.addClass("template-error");
        this.previewEl.setText(`Template Error:\n\n${(e as Error).message}`);
        return;
      }
    }

    // Fast path: render with cached compiled template
    if (!this.compiledTemplateFn) {
      this.previewEl.setText("Error: Template not compiled");
      return;
    }

    try {
      const renderedOutput = renderGroup(
        this.compiledTemplateFn,
        EXAMPLE_ANNOTATION_GROUP,
        EXAMPLE_RENDER_CONTEXT,
      );

      // Stale render guard: if a newer generation already started, discard this result
      if (generation !== this.renderGeneration) return;

      this.previewEl.empty();
      this.previewEl.removeClass("template-error");
      await MarkdownRenderer.render(
        this.app,
        renderedOutput,
        this.previewEl,
        this.template.name,
        this.renderComponent,
      );
    } catch (e) {
      if (generation !== this.renderGeneration) return;
      this.previewEl.setText(`Render Error:\n\n${(e as Error).message}`);
      this.previewEl.addClass("template-error");
    }
  }
}
