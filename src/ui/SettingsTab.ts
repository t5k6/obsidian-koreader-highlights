import { type App, Component, debounce, PluginSettingTab } from "obsidian";
import type KoreaderImporterPlugin from "src/main";

import type { DebouncedFn } from "src/types";
import type { SettingsSection } from "src/ui/settings/SettingsSection";
import { AdvancedSettingsSection } from "src/ui/settings/sections/AdvancedSettingsSection";
import { CoreSettingsSection } from "src/ui/settings/sections/CoreSettingsSection";
import { FormattingSettingsSection } from "src/ui/settings/sections/FormattingSettingsSection";
import { ImportActionsSection } from "src/ui/settings/sections/ImportActionsSection";
import { TemplateSettingsSection } from "src/ui/settings/sections/TemplateSettingsSection";

export class SettingsTab extends PluginSettingTab {
  public readonly koreaderPlugin: KoreaderImporterPlugin;
  private readonly debouncedSave: (() => void) & { cancel: () => void };
  private sections: SettingsSection[] = [];
  /**
   * Own Component lifecycle for section child management.
   * PluginSettingTab is NOT a Component, so we own one explicitly
   * to ensure section.onload() / onunload() actually run.
   */
  private readonly lifecycle = new Component();

  constructor(app: App, plugin: KoreaderImporterPlugin) {
    super(app, plugin);
    this.koreaderPlugin = plugin;

    this.debouncedSave = debounce(
      () => this.koreaderPlugin.saveSettings(),
      500,
      false,
    ) as DebouncedFn;

    // We will instantiate sections in `display()` to ensure a fresh state on each render.
    this.koreaderPlugin.settingTab = this;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.addClass("koreader-importer-settings");

    // Tear down previous lifecycle (unloads all previous sections, triggers onunload)
    this.lifecycle.unload();

    // Instantiate sections here
    this.sections = [
      new CoreSettingsSection(this.koreaderPlugin, this.debouncedSave, "Core Settings", true),
      new ImportActionsSection(this.koreaderPlugin, this.debouncedSave, "Import Actions", true),
      new FormattingSettingsSection(
        this.koreaderPlugin,
        this.debouncedSave,
        "Formatting & Duplicates",
      ),
      new TemplateSettingsSection(
        this.koreaderPlugin,
        this.debouncedSave,
        "Template Settings",
        this.koreaderPlugin.templateManager,
      ),
      new AdvancedSettingsSection(
        this.koreaderPlugin,
        this.debouncedSave,
        "Advanced & Troubleshooting",
      ),
    ];

    for (const section of this.sections) {
      this.lifecycle.addChild(section); // This triggers section.onload() via Component lifecycle
      section.display(containerEl);
    }

    this.lifecycle.load();
  }

  hide(): void {
    // Flush any pending save before sections unload and cancel the debouncer
    this.debouncedSave.cancel();
    void this.koreaderPlugin.saveSettings();

    super.hide();
    this.lifecycle.unload();
    this.sections = [];
  }
}
