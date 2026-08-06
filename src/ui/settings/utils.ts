import { Notice, type Setting } from "obsidian";
import { Pathing } from "src/lib/pathing";

type PickPathOptions = {
  kind?: "directory" | "file";
  filters?: { name: string; extensions: string[] }[];
};

// Sentinel value: a provider returns this when the API is unavailable
// (as opposed to the dialog being shown but cancelled/failed).
const UNAVAILABLE = Symbol("picker-unavailable");

/**
 * Opens a native OS dialog to pick a directory or file path.
 * Returns the normalized path, or undefined if the user cancelled.
 */
export async function pickPath(
  title: string,
  options?: PickPathOptions,
): Promise<string | undefined> {
  const properties =
    options?.kind === "file"
      ? ["openFile", "dontAddToRecent"]
      : ["openDirectory", "dontAddToRecent"];

  const normalizePicked = (p: string): string => {
    const normalized = Pathing.normalizeSystemPath(p ?? "");
    if (!normalized) return "";
    // For directories, ensure trailing slash
    return options?.kind === "file" ? normalized : `${normalized}/`;
  };

  const handleResult = (
    res: { canceled?: boolean; filePaths?: string[] } | undefined,
  ): string | undefined => {
    if (!res || res.canceled || !res.filePaths || res.filePaths.length === 0) return;
    const picked = normalizePicked(res.filePaths[0]);
    return picked || undefined;
  };

  type ProviderResult =
    | typeof UNAVAILABLE
    | { canceled?: boolean; filePaths?: string[] }
    | undefined;

  const dialogOptions = {
    properties: properties as Array<string>,
    title,
    filters: options?.kind === "file" ? options?.filters : undefined,
  };

  // Provider pattern: try multiple Electron APIs in order.
  // Each provider returns UNAVAILABLE if the API doesn't exist,
  // so we can distinguish "provider didn't run" from "dialog was cancelled."
  const providers: Array<() => Promise<ProviderResult>> = [
    // Provider 1: window.electron (modern Electron API)
    async () => {
      const anyWindow = window as unknown as {
        electron?: {
          showOpenDialog: (
            opts: Record<string, unknown>,
          ) => Promise<{ canceled?: boolean; filePaths?: string[] } | undefined>;
        };
      };
      if (anyWindow?.electron?.showOpenDialog) {
        return await anyWindow.electron.showOpenDialog(dialogOptions);
      }
      return UNAVAILABLE;
    },
    // Provider 2: electron.remote.dialog (fallback for some Obsidian configurations)
    async () => {
      try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const electron = require("electron");
        const dlg = electron?.remote?.dialog;
        if (dlg?.showOpenDialog) {
          return await dlg.showOpenDialog(dialogOptions);
        }
      } catch {
        // require unavailable in sandbox — ignore
      }
      return UNAVAILABLE;
    },
  ];

  for (const provider of providers) {
    try {
      const res = await provider();
      if (res === UNAVAILABLE) continue; // API not available, try next
      const picked = handleResult(res);
      if (picked) return picked;
      // Dialog was shown but user cancelled — stop here, don't fall through
      return;
    } catch {
      // provider threw unexpectedly — try next
    }
  }

  console.debug(
    "KOReader Importer: No folder picker API available (window.electron/showOpenDialog or electron.remote.dialog)",
  );
  new Notice("File picker is unavailable. Enter the path manually.");
  return;
}

/**
 * Attach a standardized browse icon button next to a text input.
 * Used by both folder and file pickers for consistent UI.
 */
export function attachBrowseIconButton(options: {
  setting: Setting;
  inputEl: HTMLInputElement;
  icon: string;
  tooltip: string;
  onPick: () => Promise<string | undefined>;
  onSave: (value: string) => void | Promise<void>;
}): void {
  const { setting, inputEl, icon, tooltip, onPick, onSave } = options;

  setting.addButton((button) =>
    button
      .setIcon(icon)
      .setTooltip(tooltip)
      .onClick(async () => {
        const picked = await onPick();
        if (!picked) return;
        inputEl.value = picked;
        await onSave(picked);
      }),
  );
}
