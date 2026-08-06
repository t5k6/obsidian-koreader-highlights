import { type App, Notice, Setting } from "obsidian";
import type { FrontmatterSettings } from "../types";
import { PromiseModal } from "./PromiseModal";

/**
 * Modal for managing which frontmatter fields are enabled/disabled.
 */
export class FrontmatterFieldModal extends PromiseModal<FrontmatterSettings> {
  private currentSettings!: FrontmatterSettings;
  private fieldStates: Record<string, boolean> = {};
  private readonly fieldOptions = [
    { id: "description", name: "Description" },
    { id: "keywords", name: "Keywords" },
    { id: "series", name: "Series" },
    { id: "language", name: "Language" },
    { id: "pages", name: "Page Count" },
    { id: "rating", name: "Rating (Stars)" },
    { id: "lastRead", name: "Last Read Date" },
    { id: "firstRead", name: "First Read Date" },
    { id: "readTime", name: "Read Time" },
    { id: "progress", name: "Reading Progress (%)" },
    { id: "readingStatus", name: "Reading Status" },
    { id: "readingStreak", name: "Reading Streak" },
    { id: "averageTimePerPage", name: "Avg. Time Per Page" },
    { id: "avgSessionDuration", name: "Avg. Session Duration" },
    { id: "highlightCount", name: "Highlight Count" },
    { id: "noteCount", name: "Note Count" },
  ];

  constructor(
    app: App,
    private initialSettings: FrontmatterSettings,
  ) {
    super(app);
  }

  onOpen(): void {
    const { contentEl, titleEl } = this;
    titleEl.setText("Manage Frontmatter Fields");

    // Deep copy to avoid mutating settings until save.
    this.currentSettings = JSON.parse(JSON.stringify(this.initialSettings));

    // Initialize field states from the current settings
    for (const field of this.fieldOptions) {
      this.fieldStates[field.id] = this.currentSettings.disabledFields.includes(field.id);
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

    for (const field of this.fieldOptions) {
      new Setting(contentEl).setName(field.name).addToggle((toggle) =>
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

    const suggestedFields = ["rating", "genre", "publisher"];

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

          // Check for duplicates
          if (this.currentSettings.customFields.includes(newFieldValue)) {
            new Notice("Field already exists");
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
    requestAnimationFrame(() => {
      const firstToggle = contentEl.querySelector('input[type="checkbox"]') as HTMLElement;
      if (firstToggle) firstToggle.focus();
    });
  }

  private handleSave() {
    this.currentSettings.disabledFields = Object.entries(this.fieldStates)
      .filter(([, isDisabled]) => isDisabled)
      .map(([id]) => id);
    this.resolveAndClose(this.currentSettings);
  }
}
