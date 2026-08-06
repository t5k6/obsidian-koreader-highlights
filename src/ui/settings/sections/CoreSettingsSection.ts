import { Component, Setting } from "obsidian";
import { DEFAULT_HIGHLIGHTS_FOLDER } from "src/constants";
import { Pathing } from "src/lib/pathing";
import { DeviceService } from "src/services/device/DeviceService";
import { renderValidationError } from "src/ui/utils/modalComponents";
import { SettingsSection } from "../SettingsSection";
import { FolderSuggest } from "../suggesters/FolderSuggester";
import { attachBrowseIconButton, pickPath } from "../utils";

export class CoreSettingsSection extends SettingsSection {
  protected renderContent(container: HTMLElement): void {
    // Always access plugin.settings directly to avoid stale references
    // when plugin.settings is reassigned after saves

    // --- Scan Path ---
    const scanPathSetting = new Setting(container)
      .setName("KOReader scan path")
      .setDesc("Root folder to scan for KOReader .sdr directories (usually your device mount).")
      .addText((text) => {
        text
          .setPlaceholder("Example: /mnt/KOReader")
          .setValue(this.plugin.settings.koreaderScanPath)
          .onChange(async (v) => {
            this.plugin.settings.koreaderScanPath = v;
            // DeviceService already falls back to the walk-up heuristic when
            // the override path doesn't exist, so we don't clear it here.
            this.debouncedSave();
            // Debounced validation to avoid excessive async calls during typing
            debouncedValidatePath(v);
          });
      });

    // Live Validation Logic (Inlined)
    const validationEl = scanPathSetting.descEl.createDiv({
      cls: "setting-item-description koreader-setting-validation",
    });
    let validationTimeout: ReturnType<typeof setTimeout> | undefined;
    let validationGeneration = 0;

    const setValidationMessage = (
      message: string,
      kind: "pending" | "success" | "error" | "none",
    ) => {
      if (kind === "error") {
        renderValidationError(validationEl, message);
        validationEl.style.color = "var(--text-error)";
        return;
      }
      validationEl.empty();
      validationEl.setText(message);
      validationEl.style.color =
        kind === "success" ? "var(--text-success)" : kind === "pending" ? "var(--text-muted)" : "";
    };

    const validatePath = async (path: string) => {
      const generation = ++validationGeneration;

      if (!path) {
        setValidationMessage("", "none");
        return;
      }
      setValidationMessage("Checking path…", "pending");

      const deviceService = (this.plugin as any).diContainer?.resolve(DeviceService);
      if (!deviceService) {
        setValidationMessage("Unable to validate path.", "error");
        console.error("DeviceService not available for path validation");
        return;
      }

      try {
        const result = await deviceService.validateScanPath(path);
        if (generation !== validationGeneration) return; // Stale result
        if (result.valid) {
          const statsMsg = result.statsDbPath ? "Stats DB found. " : "";
          const sdrMsg = result.hasSdrFolders ? ".sdr folders found." : "";
          setValidationMessage(`Valid: ${statsMsg}${sdrMsg}`, "success");
        } else {
          setValidationMessage("Path not found or does not contain KOReader data.", "error");
        }
      } catch (error) {
        if (generation !== validationGeneration) return; // Stale result
        setValidationMessage("Error validating path.", "error");
        console.error("Path validation error:", error);
      }
    };

    // Debounced version for typing, immediate for browse actions
    const debouncedValidatePath = (path: string) => {
      clearTimeout(validationTimeout);
      validationTimeout = setTimeout(() => validatePath(path), 500);
    };

    // Register cleanup on the render scope: clear timer + bump generation on rerender/unload
    this.own(
      new (class extends Component {
        onunload(): void {
          clearTimeout(validationTimeout);
          validationGeneration++;
        }
      })(),
    );

    // Add browse button (using existing utility)
    attachBrowseIconButton({
      setting: scanPathSetting,
      inputEl: scanPathSetting.controlEl.querySelector("input") as HTMLInputElement,
      icon: "folder-open",
      tooltip: "Browse…",
      onPick: async () => pickPath("Select KOReader root folder", { kind: "directory" }),
      onSave: async (v) => {
        this.plugin.settings.koreaderScanPath = v;
        // DeviceService already falls back to the walk-up heuristic when
        // the override path doesn't exist, so we don't clear it here.
        this.debouncedSave();
        // Immediate validation for browse actions
        validatePath(v);
      },
    });

    // Initial validation
    validatePath(this.plugin.settings.koreaderScanPath);

    // --- Statistics Database Override ---
    const statsSetting = new Setting(container)
      .setName("Statistics database path override")
      .setDesc(
        "Optional: Directly specify the path to statistics.sqlite3 file. Leave empty for automatic detection.",
      )
      .addText((text) => {
        text
          .setPlaceholder("Example: /mnt/KOReader/.../statistics.sqlite3")
          .setValue(this.plugin.settings.statsDbPathOverride)
          .onChange(async (v) => {
            this.plugin.settings.statsDbPathOverride = v;
            this.debouncedSave();
          });
      });

    attachBrowseIconButton({
      setting: statsSetting,
      inputEl: statsSetting.controlEl.querySelector("input") as HTMLInputElement,
      icon: "folder-open",
      tooltip: "Browse…",
      onPick: () =>
        pickPath("Select KOReader statistics database", {
          kind: "file",
          filters: [{ name: "SQLite DB", extensions: ["sqlite3", "sqlite", "db"] }],
        }),
      onSave: async (v) => {
        this.plugin.settings.statsDbPathOverride = v;
        this.debouncedSave();
      },
    });

    // --- Highlights Folder ---
    // Note: Using addSearch + FolderSuggest instead of folder type
    new Setting(container)
      .setName("Highlights folder")
      .setDesc("Vault folder to save highlight notes.")
      .addSearch((search) => {
        search
          .setPlaceholder(`Default: ${DEFAULT_HIGHLIGHTS_FOLDER}`)
          .setValue(this.plugin.settings.highlightsFolder);

        this.own(new FolderSuggest(this.app, search.inputEl, { maxVisibleItems: 20 }));

        search.inputEl.addEventListener("blur", async () => {
          // Normalize on blur
          // Get value directly from the input element to ensure we have the latest
          const rawValue = search.inputEl.value || search.getValue();
          const normalized = Pathing.toVaultPath(rawValue);
          search.setValue(normalized);
          this.plugin.settings.highlightsFolder = normalized;
          this.debouncedSave();
        });
      });

    // --- Scan Timeout ---
    new Setting(container)
      .setName("Duplicate scan timeout (seconds)")
      .setDesc(
        "Applies when the local index is not persistent. Longer time scans more files but may slow the import.",
      )
      .addText((text) => {
        text.inputEl.type = "number";
        text.setValue(String(this.plugin.settings.scanTimeoutSeconds ?? 8)).onChange(async (v) => {
          const val = parseInt(v, 10);
          if (!Number.isNaN(val) && val > 0) {
            this.plugin.settings.scanTimeoutSeconds = val;
            this.debouncedSave();
          }
        });
      });
  }
}
