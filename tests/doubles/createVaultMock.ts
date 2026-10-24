import { posix as posixPath } from "node:path";
import { Pathing } from "src/lib/pathing";
import { vi } from "vitest";
import { type TAbstractFile, TFile, TFolder, type Vault } from "../setup/obsidian.mock";

export type MockVault = {
  mock: Vault;
  addFile: (
    path: string,
    content: string,
    stats?: Partial<{ mtime: number; size: number }>,
  ) => void;
  getFileContent: (path: string) => string | undefined;
  createFileObject: (path: string) => TFile;
  files: Map<string, string>;
  fileStats: Map<string, { mtime: number; ctime: number; size: number }>;
  fileObjects: Map<string, TFile>;
  trigger: (event: string, ...args: any[]) => void;

  // Failure and behavior toggles for more realistic tests:
  failNextRead?: boolean;
  failNextWrite?: boolean;
};

export function createVaultMock(): MockVault {
  const files = new Map<string, string>();
  const fileStats = new Map<string, { mtime: number; ctime: number; size: number }>();
  const fileObjects = new Map<string, TFile>();
  const eventListeners = new Map<string, Set<(...args: any[]) => void>>();

  const state = {
    failNextRead: false,
    failNextWrite: false,
  };

  const trigger = (event: string, ...args: any[]) => {
    const listeners = eventListeners.get(event);
    if (listeners) {
      listeners.forEach((listener) => {
        listener(...args);
      });
    }
  };

  const addFile = (
    path: string,
    content: string,
    stats?: Partial<{ mtime: number; size: number }>,
  ) => {
    const normPath = Pathing.toVaultPath(path);
    files.set(normPath, content);

    const defaultStats = {
      mtime: Date.now(),
      ctime: Date.now(),
      size: content.length,
    };

    // Live TFile semantics (matches real Obsidian): stat objects are mutated
    // in place and cached TFile objects stay valid, because a vault write does
    // not orphan TFile references a caller is still holding. Recreating the
    // object here would make held references go stale while
    // getAbstractFileByPath returns a fresh one with a newer mtime, firing
    // false ConcurrentModification errors in NoteEditorService's guard.
    const cached = fileObjects.get(normPath);
    if (cached) {
      Object.assign(cached.stat, { ...defaultStats, ...stats });
    } else {
      fileStats.set(normPath, { ...defaultStats, ...stats });
    }
  };

  const createFileObject = (path: string): TFile => {
    const normPath = Pathing.toVaultPath(path);
    if (fileObjects.has(normPath)) {
      return fileObjects.get(normPath)!;
    }
    if (!files.has(normPath)) {
      addFile(normPath, ""); // Ensure file exists
    }

    const stat = fileStats.get(normPath)!;
    const name = posixPath.basename(normPath);
    const ext = posixPath.extname(normPath).slice(1);
    const basename = posixPath.basename(normPath, `.${ext}`);

    const file = new TFile();
    (file as any).path = normPath;
    (file as any).name = name;
    (file as any).basename = basename;
    (file as any).extension = ext;
    file.stat = stat;
    file.vault = mockVault;

    fileObjects.set(normPath, file);
    return file;
  };

  const mockVault = {
    read: vi.fn(async (file: TFile) => {
      if (state.failNextRead) {
        state.failNextRead = false;
        throw new Error("MockVault: configured read failure");
      }
      return files.get(file.path) ?? "";
    }),
    modify: vi.fn(async (file: TFile, content: string) => {
      if (state.failNextWrite) {
        state.failNextWrite = false;
        throw new Error("MockVault: configured write failure");
      }
      addFile(file.path, content, { mtime: Date.now() });
    }),
    create: vi.fn(async (path: string, content: string) => {
      const normPath = Pathing.toVaultPath(path);
      if (files.has(normPath)) {
        throw new Error(`File already exists: ${normPath}`);
      }
      addFile(normPath, content);
      return createFileObject(normPath);
    }),
    getAbstractFileByPath: vi.fn((p: string): TAbstractFile | null => {
      const path = Pathing.toVaultPath(p);
      if (files.has(path)) return createFileObject(path);

      const isFolder = Array.from(files.keys()).some((key) => key.startsWith(`${path}/`));
      if (isFolder || path === "") {
        // Treat empty path as root folder
        const folder = new TFolder();
        (folder as any).path = path;
        (folder as any).name = posixPath.basename(path);
        (folder as any).children = Array.from(files.keys())
          .filter((f) => posixPath.dirname(f) === path)
          .map((f) => createFileObject(f));
        return folder;
      }
      return null;
    }),
    getRoot: vi.fn(() => {
      const root = new TFolder();
      root.path = "";
      root.name = "";
      return root;
    }),
    on: vi.fn((event: string, callback: (...args: any[]) => void) => {
      if (!eventListeners.has(event)) {
        eventListeners.set(event, new Set());
      }
      eventListeners.get(event)!.add(callback);
      return { off: () => eventListeners.get(event)?.delete(callback) };
    }),
    configDir: ".obsidian",
    adapter: {
      // This minimal adapter surface is used by createAppMock.fileManager.processFrontMatter.
      read: vi.fn(async (p: string) => {
        const normPath = Pathing.toVaultPath(p);
        return files.get(normPath) ?? "";
      }),
      write: vi.fn(async (p: string, content: string) => {
        if (state.failNextWrite) {
          state.failNextWrite = false;
          throw new Error("MockVault: configured write failure");
        }
        addFile(p, content);
      }),
      exists: vi.fn(async (p: string) => {
        const normPath = Pathing.toVaultPath(p);
        return files.has(normPath);
      }),
      remove: vi.fn(async (p: string) => {
        const normPath = Pathing.toVaultPath(p);
        files.delete(normPath);
        fileStats.delete(normPath);
        fileObjects.delete(normPath);
      }),
      rename: vi.fn(async (from: string, to: string) => {
        const fromPath = Pathing.toVaultPath(from);
        const toPath = Pathing.toVaultPath(to);
        if (files.has(fromPath)) {
          addFile(toPath, files.get(fromPath)!, fileStats.get(fromPath));
          files.delete(fromPath);
          fileStats.delete(fromPath);
          fileObjects.delete(fromPath);
        }
      }),
    },
  } as unknown as Vault;

  return {
    mock: mockVault,
    addFile,
    getFileContent: (path: string) => files.get(Pathing.toVaultPath(path)),
    createFileObject,
    files,
    fileStats,
    fileObjects,
    trigger,
    get failNextRead() {
      return state.failNextRead;
    },
    set failNextRead(v: boolean) {
      state.failNextRead = v;
    },
    get failNextWrite() {
      return state.failNextWrite;
    },
    set failNextWrite(v: boolean) {
      state.failNextWrite = v;
    },
  };
}
