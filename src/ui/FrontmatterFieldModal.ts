import { type App, Notice, Setting } from "obsidian";
import { canonicalFieldKey, toFriendlyFieldKey } from "../lib/metadata/fieldMapping";
import { FIELD_OPTIONS } from "../lib/metadata/fieldOptions";
import type { FrontmatterSettings } from "../types";
import { PromiseModal } from "./PromiseModal";
import { focusFirstIn, setupDialog } from "./utils/modalComponents";

/**
 * Modal for managing which frontmatter fields are enabled/disabled.
 * Checked fields are EXCLUDED from generated frontmatter.
 */
export class FrontmatterFieldModal extends PromiseModal<FrontmatterSettings> {
  private currentSettings!: FrontmatterSettings;
  private fieldStates: Record<string, boolean> = {};

  constructor(
    app: App,
    private initialSettings: FrontmatterSettings,
  ) {
    super(app);
  }

  onOpen(): void {
    const { contentEl, titleEl } = this;
    titleEl.setText("Manage Frontmatter Fields");
    setupDialog(this);

    // Deep copy to avoid mutating settings until save.
    this.currentSettings = JSON.parse(JSON.stringify(this.initialSettings));

    // Initialize field states from the current settings. Both sides are
    // canonicalised so hand-edited spellings ("Status", "readingstatus", …)
    // match the canonical toggle ids and show the correct state.
    const disabled = new Set(this.currentSettings.disabledFields.map(canonicalFieldKey));
    for (const field of FIELD_OPTIONS) {
      this.fieldStates[field.id] = disabled.has(canonicalFieldKey(field.id));
    }

    contentEl.setAttribute("aria-labelledby", "frontmatter-title");

    const titleEl2 = contentEl.createEl("h3", {
      text: "Manage Frontmatter Fields",
      cls: "frontmatter-title",
    });
    titleEl2.id = "frontmatter-title";

    contentEl.createEl("p", {
      text: "These settings control which metadata fields appear in your highlight notes. Check a field to EXCLUDE it from generated frontmatter.",
      cls: "frontmatter-description",
    });

    for (const field of FIELD_OPTIONS) {
      new Setting(contentEl)
        .setName(field.name)
        .setDesc(`Frontmatter key: ${toFriendlyFieldKey(field.id)}`)
        .addToggle((toggle) =>
          toggle.setValue(this.fieldStates[field.id]).onChange((isDisabled) => {
            this.fieldStates[field.id] = isDisabled;
          }),
        );
    }

    contentEl.createEl("h3", { text: "Custom Fields" });
    contentEl.createEl("p", {
      text: "Add extra fields from KOReader metadata:",
    });

    // List container for custom fields
    const fieldsContainer = contentEl.createDiv("custom-fields-container");

    // Function to render custom fields list
    const renderCustomFields = () => {
      fieldsContainer.empty();

      for (const field of this.currentSettings.customFields) {
        new Setting(fieldsContainer).setName(field).addButton((button) =>
          button
            .setIcon("trash")
            .setTooltip(`Remove ${field}`)
            .onClick(() => {
              this.currentSettings.customFields = this.currentSettings.customFields.filter(
                (f) => f !== field,
              );
              renderCustomFields();
            }),
        );
      }
    };

    renderCustomFields();

    const addFieldContainer = contentEl.createDiv("add-field-container");
    const addFieldSetting = new Setting(addFieldContainer);

    let newFieldValue = "";
    const input = addFieldSetting.addText((text) => {
      text.setPlaceholder("New field name").onChange((value) => {
        newFieldValue = value.trim();
      });
    }).controlEl;

    const suggestedFields = ["genre", "publisher"];

    input.setAttribute("list", "field-suggestions");
    const datalist = contentEl.createEl("datalist");
    datalist.id = "field-suggestions";
    suggestedFields.forEach((field) => {
      const option = datalist.createEl("option");
      // Set via property to avoid relying on createEl option typing for <option>
      option.value = field;
    });

    addFieldSetting.addButton((button) =>
      button
        .setButtonText("Add")
        .setCta()
        .onClick(() => {
          if (!newFieldValue) return;

          // Validate field name format
          if (!/^[a-zA-Z0-9_-]+$/.test(newFieldValue)) {
            new Notice("Field names can only contain letters, numbers, hyphens and underscores");
            return;
          }

          // Check for duplicates (case-insensitive) and collisions with
          // built-in canonical/friendly keys so a custom "Rating" cannot
          // shadow the built-in field in YAML.
          const lower = newFieldValue.toLowerCase();
          if (this.currentSettings.customFields.some((f) => f.toLowerCase() === lower)) {
            new Notice("Field already exists");
            return;
          }
          if (canonicalFieldKey(newFieldValue) !== newFieldValue) {
            new Notice(`"${newFieldValue}" collides with a built-in frontmatter field`);
            return;
          }

          this.currentSettings.customFields.push(newFieldValue);
          renderCustomFields();
          input.querySelector("input")!.value = "";
          newFieldValue = "";
        }),
    );

    new Setting(contentEl)
      .addButton((btn) =>
        btn
          .setButtonText("Save")
          .setCta()
          .onClick(() => this.handleSave()),
      )
      .addButton((btn) => btn.setButtonText("Cancel").onClick(() => this.cancel()));

    // Set focus to first control
    focusFirstIn(
      contentEl,
      (contentEl.querySelector('input[type="checkbox"]') as HTMLElement) ?? null,
    );
  }

  private handleSave() {
    // Preserve entries the modal doesn't manage (custom fields, any key a user
    // hand-edited that isn't a built-in toggle) so they are not silently dropped.
    const managed = new Set(FIELD_OPTIONS.map((f) => canonicalFieldKey(f.id)));
    const passthrough = this.currentSettings.disabledFields.filter(
      (f) => !managed.has(canonicalFieldKey(f)),
    );

    const toggled = Object.entries(this.fieldStates)
      .filter(([, isDisabled]) => isDisabled)
      .map(([id]) => id);

    this.currentSettings.disabledFields = [...new Set([...passthrough, ...toggled])];
    this.finish(this.currentSettings);
  }
}
