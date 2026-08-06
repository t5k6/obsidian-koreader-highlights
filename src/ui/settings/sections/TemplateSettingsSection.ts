import { Notice, Setting } from "obsidian";
import { DEFAULT_TEMPLATES_FOLDER } from "src/constants";
import { isErr } from "src/lib/core/result";
import { Pathing } from "src/lib/pathing";
import type KoreaderImporterPlugin from "src/main";
import type { TemplateManager } from "src/services/parsing/TemplateManager";
import type { DebouncedFn, TemplateDefinition } from "src/types";
import { InteractionModal } from "src/ui/InteractionModal";
import { TemplatePreviewModal } from "src/ui/TemplatePreviewModal";
import { runAsyncOnButton } from "src/ui/utils/actionUtils";
import { SettingsSection } from "../SettingsSection";
import { FolderSuggest } from "../suggesters/FolderSuggester";

export class TemplateSettingsSection extends SettingsSection {
  constructor(
    plugin: KoreaderImporterPlugin,
    debouncedSave: DebouncedFn,
    title: string,
    private templateManager: TemplateManager,
    startOpen = false,
  ) {
    super(plugin, debouncedSave, title, startOpen);
  }

  override onload(): void {
    // Register vault event listeners once in the component lifecycle
    this.registerEvent(
      this.app.vault.on("create", (file) => {
        this.invalidateOnMatch(file.path);
      }),
    );
    this.registerEvent(
      this.app.vault.on("delete", (file) => {
        this.invalidateOnMatch(file.path);
      }),
    );
    this.registerEvent(
      this.app.vault.on("rename", (file, oldPath) => {
        this.invalidateOnMatch(oldPath);
        this.invalidateOnMatch(file.path);
      }),
    );
  }

  protected renderContent(containerEl: HTMLElement): void {
    const { template } = this.plugin.settings;

    new Setting(containerEl)
      .setName("Use custom template")
      .setDesc("Override default formatting for highlight notes.")
      .addToggle((toggle) => {
        toggle.setValue(template.useCustomTemplate).onChange(async (value) => {
          template.useCustomTemplate = value;
          if (value) {
            this.ensureTemplateCache();
            template.selectedTemplate =
              this.templateManager.customTemplateFilesCache?.[0]?.path ?? "";
          } else {
            template.selectedTemplate = "default";
          }
          // Re-render this section to show/hide subsequent fields
          await this.plugin.saveSettings();
          this.rerenderContent();
        });
      });

    if (template.useCustomTemplate) {
      new Setting(containerEl)
        .setName("Template folder")
        .setDesc("Vault folder where your custom templates are stored.")
        .addSearch((search) => {
          search
            .setPlaceholder(`Default: ${DEFAULT_TEMPLATES_FOLDER}`)
            .setValue(template.templateDir);

          this.own(new FolderSuggest(this.app, search.inputEl));

          search.inputEl.addEventListener("blur", async () => {
            const normalized = Pathing.toVaultPath(search.getValue());
            template.templateDir = normalized;
            this.templateManager.customTemplateFilesCache = null;
            // Re-render this section to update the dropdown
            await this.plugin.saveSettings();
            this.rerenderContent();
          });
        });

      // Ensure cache is ready for dropdown
      this.ensureTemplateCache();
      const folder = Pathing.toVaultPath(template.templateDir);
      const templates: { path: string; name: string }[] =
        this.templateManager.customTemplateFilesCache || [];
      const desc = this.templateManager.customTemplateFilesLoading
        ? "Loading templates…"
        : templates.length > 0
          ? `Choose a template file from "${folder}".`
          : `No custom templates found in "${folder}".`;

      const dropdownSetting = new Setting(containerEl)
        .setName("Select custom template")
        .setDesc(desc)
        .addDropdown((dd) => {
          for (const t of templates) {
            dd.addOption(t.path, t.name);
          }
          dd.setValue(template.selectedTemplate);
          dd.onChange(async (v) => {
            template.selectedTemplate = v;
            this.debouncedSave();
            // Update button state
            previewBtn.setDisabled(!v);
          });
        });

      dropdownSetting.settingEl.addClass("koreader-template-selector");

      let previewBtn: any; // Will capture button reference
      dropdownSetting.addButton((btn) => {
        previewBtn = btn; // Capture reference safely
        btn
          .setButtonText("Preview")
          .setDisabled(!template.selectedTemplate)
          .onClick(() =>
            runAsyncOnButton(btn, () => this.showPreviewModal(template.selectedTemplate, true), {
              inProgress: "Opening...",
            }),
          );
      });
    } else {
      // Built-in templates
      const dropdownSetting = new Setting(containerEl)
        .setName("Select built-in template")
        .setDesc("Choose a built-in style for your notes.")
        .addDropdown((dd) => {
          for (const t of this.templateManager.builtInTemplates.values()) {
            dd.addOption(t.id, `${t.name} - ${t.description}`);
          }
          dd.setValue(template.selectedTemplate).onChange(async (v) => {
            template.selectedTemplate = v;
            this.debouncedSave();
          });
        });

      dropdownSetting.settingEl.addClass("koreader-template-selector");
      dropdownSetting
        .addButton((btn) =>
          btn.setButtonText("Preview").onClick(() =>
            runAsyncOnButton(btn, () => this.showPreviewModal(template.selectedTemplate, false), {
              inProgress: "Opening...",
            }),
          ),
        )
        .addButton((btn) =>
          btn.setButtonText("Create from Built-in...").onClick(() =>
            runAsyncOnButton(btn, () => this.handleCreateFromBuiltIn(), {
              inProgress: "Creating...",
            }),
          ),
        );
    }

    // Note quoting mode setting (applies to both built-in and custom templates)
    new Setting(containerEl)
      .setName("Note quoting mode")
      .setDesc(
        "Control how notes are formatted in templates. " +
          '"Auto" adds blockquotes if the template doesn\'t. ' +
          '"Manual" respects template formatting only. ' +
          '"Never" never adds blockquotes to notes.',
      )
      .addDropdown((dd) => {
        dd.addOption("auto", "Auto (smart detection)")
          .addOption("manual", "Manual (respect template)")
          .addOption("never", "Never add blockquotes")
          .setValue(template.noteQuotingMode || "auto")
          .onChange(async (value) => {
            template.noteQuotingMode = value as "auto" | "manual" | "never";
            this.debouncedSave();
          });
      });
  }

  private ensureTemplateCache(): void {
    if (this.templateManager.customTemplateFilesCache !== null) return;
    this.templateManager.customTemplateFilesCache = [];
    this.templateManager.customTemplateFilesLoading = true;
    void this.loadTemplateCache();
  }

  private async loadTemplateCache(): Promise<void> {
    const folder = Pathing.toVaultPath(this.plugin.settings.template.templateDir);
    try {
      const scan = await this.templateManager.fs.getFilesInFolder(folder, {
        extensions: ["md", "txt"],
        recursive: true,
      });
      this.templateManager.customTemplateFilesCache = scan.files.map((f) => ({
        path: f.path,
        name: f.path.slice(folder.length + 1).replace(/\.md$/, ""),
      }));
    } catch (error) {
      console.error("Failed to list templates", error);
      this.templateManager.customTemplateFilesCache = [];
    } finally {
      this.templateManager.customTemplateFilesLoading = false;
    }
    this.rerenderContent();
  }

  private async showPreviewModal(templateId: string, isCustom: boolean) {
    const templateManager = this.templateManager;
    let definition: Omit<TemplateDefinition, "id"> & { path?: string };

    if (isCustom) {
      const res = await templateManager.loadTemplateResult();
      if (isErr(res)) {
        new Notice(`Could not load custom template: ${templateId}`);
        return;
      }
      definition = {
        name: templateId.split("/").pop()?.replace(/\.md$/, "") || templateId,
        description: "A custom template from your vault.",
        content: res.value,
        path: templateId,
      };
    } else {
      const id = templateId || "default";
      const builtIn = templateManager.builtInTemplates.get(id);
      if (!builtIn) {
        new Notice(`Could not find built-in template: ${templateId}`);
        return;
      }
      definition = builtIn;
    }
    const modal = new TemplatePreviewModal(this.app, templateManager, definition);
    const saved = await modal.openAndAwaitResult();
    if (saved) {
      this.rerenderContent();
    }
  }

  private isInsideFolder(path: string, folder: string): boolean {
    if (!folder) return false;
    // The `path` argument is already a vault path from the vault event.
    // Only normalize the folder to handle relative/absolute differences.
    const normalizedFolder = Pathing.toVaultPath(folder);
    if (!normalizedFolder) return false;
    return path === normalizedFolder || path.startsWith(`${normalizedFolder}/`);
  }

  private invalidateOnMatch(changedPath: string): void {
    const folder = Pathing.toVaultPath(this.plugin.settings.template.templateDir);
    if (this.isInsideFolder(changedPath, folder)) {
      this.templateManager.customTemplateFilesCache = null;
      // Debounce rerender to avoid storms during batch operations
      this.deferredRerender();
    }
  }

  // Debounce vault event storms: batch create/delete/rename events
  private readonly deferredRerender: (() => void) & { cancel: () => void } = (() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const fn = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        this.rerenderContent();
      }, 100);
    };
    fn.cancel = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    };
    return fn as typeof fn & { cancel: () => void };
  })();

  private async handleCreateFromBuiltIn(): Promise<void> {
    const selectedBuiltInId = this.plugin.settings.template.selectedTemplate || "default";
    const builtInTemplate = this.templateManager.builtInTemplates.get(selectedBuiltInId);
    if (!builtInTemplate) return;

    let newTemplateName: string | null;
    try {
      newTemplateName = await InteractionModal.prompt(this.app, {
        title: "Create New Template",
        placeholder: "Enter name...",
        defaultValue: `${builtInTemplate.name} Custom`,
      });
    } catch {
      new Notice("Template creation cancelled.");
      return;
    }

    if (!newTemplateName?.trim()) return;

    const sanitizedName = newTemplateName.replace(/[\\/:*?"<>|]+/g, "").trim();
    if (!sanitizedName) {
      new Notice("Enter a valid template name.");
      return;
    }
    const finalFileName = sanitizedName.endsWith(".md") ? sanitizedName : `${sanitizedName}.md`;
    const templateDir = Pathing.toVaultPath(this.plugin.settings.template.templateDir);
    const newTemplatePath = Pathing.joinVaultPath(templateDir, finalFileName);

    // Check if file already exists before attempting creation
    const existsResult = await this.templateManager.fs.vaultExists(newTemplatePath);
    if (isErr(existsResult)) {
      new Notice("Error checking if template exists. See console for details.");
      console.error("Failed to check template existence:", existsResult.error);
      return;
    }

    if (existsResult.value) {
      new Notice(`Error: A template named "${finalFileName}" already exists in ${templateDir}.`);
      return;
    }

    const contentToCopy = `---\ndescription: 'Custom template based on: ${builtInTemplate.name} - ${builtInTemplate.description}'\n---\n\n${builtInTemplate.content}`;
    try {
      await this.app.vault.create(newTemplatePath, contentToCopy);
      new Notice(`Template created: ${newTemplatePath}`);
      this.plugin.settings.template.useCustomTemplate = true;
      this.plugin.settings.template.selectedTemplate = newTemplatePath;
      await this.plugin.saveSettings();
      this.rerenderContent();
    } catch (e) {
      console.error(e);
      new Notice("Error creating template file. Check the console for details.");
    }
  }
}
