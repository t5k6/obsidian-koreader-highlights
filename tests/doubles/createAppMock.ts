import { type App, parseYaml, stringifyYaml } from "obsidian";
import { vi } from "vitest";

export type MockApp = App;

interface AppMockDeps {
  vault: any; // Accept the vault mock shape from createVaultMock
  vaultFiles: Map<string, string>;
}

export function createAppMock(deps: AppMockDeps): App {
  const { vault, vaultFiles } = deps;

  return {
    vault,
    metadataCache: {
      getFileCache: vi.fn((file) => {
        const content = vaultFiles.get(file.path);
        if (!content) return null;
        const match = content.match(/^---\n([\s\S]+?)\n---/);
        if (!match) return null;
        return { frontmatter: parseYaml(match[1]) ?? {} };
      }),
      on: vi.fn(() => ({ off: vi.fn() })),
    },
    workspace: { on: vi.fn(() => ({ off: vi.fn() })), getActiveFile: vi.fn() },
    fileManager: {
      // Approximate Obsidian's processFrontMatter behavior without depending on plugin internals.
      // - Reads the file.
      // - Parses existing YAML frontmatter (if present).
      // - Passes a mutable frontmatter object to the callback.
      // - Rewrites the file with updated frontmatter + original body.
      processFrontMatter: vi.fn(async (file, cb) => {
        const path = file.path;
        const content = await (vault as any).adapter.read(path);

        const fmMatch = content.match(/^---\n([\s\S]*?)\n---\n?/);
        let frontmatter: Record<string, any> = {};
        let body = content;

        if (fmMatch) {
          const yamlSrc = fmMatch[1];
          const parsed = parseYaml(yamlSrc);
          if (parsed && typeof parsed === "object") {
            frontmatter = { ...(parsed as Record<string, any>) };
          }
          body = content.slice(fmMatch[0].length);
        }

        cb(frontmatter);

        const hasKeys = Object.keys(frontmatter).length > 0;
        const next = hasKeys ? `---\n${stringifyYaml(frontmatter)}\n---\n${body}` : body;

        await (vault as any).adapter.write(path, next);
      }),
    },
  } as unknown as App;
}
