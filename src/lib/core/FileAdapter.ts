/**
 * Minimal filesystem-adapter interface used by `lib/` utilities.
 *
 * This describes only the operations that retry-aware consumers need,
 * avoiding any dependency on Obsidian's `Vault` or `DataAdapter` types
 * from within the Functional Core.
 *
 * Obsidian's built-in `DataAdapter` satisfies this interface structurally,
 * so callers in `services/` can pass `vault.adapter` directly.
 */
export interface FileAdapter {
  rename(oldPath: string, newPath: string): Promise<void>;
  remove(path: string): Promise<void>;
  writeBinary(path: string, data: ArrayBuffer): Promise<void>;
  readBinary(path: string): Promise<ArrayBuffer>;
}
