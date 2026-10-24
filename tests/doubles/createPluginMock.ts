import type { KoreaderHighlightImporterSettings } from "src/types";
import { vi } from "vitest";

export type MockPlugin = ReturnType<typeof createPluginMock>;

interface PluginMockDeps {
  app: any;
  settings: KoreaderHighlightImporterSettings;
}

export function createPluginMock(deps: PluginMockDeps) {
  const { app, settings } = deps;

  return {
    app,
    manifest: { id: "obsidian-koreader-highlights" },
    settings,
    registerEvent: vi.fn(),
    addSettingTab: vi.fn(),
    addCommand: vi.fn(),
    loadData: vi.fn(),
    saveData: vi.fn(),
    saveSettings: vi.fn(),
  };
}
