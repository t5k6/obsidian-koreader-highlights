import type { TFile } from "obsidian";
import { err, ok } from "src/lib/core/result";
import { Pathing, type VaultPath } from "src/lib/pathing";
import type { FileSystemService } from "src/services/FileSystemService";
import { type MockProxy, mock } from "vitest-mock-extended";

export type MockFileSystemService = MockProxy<FileSystemService>;

export interface FsMockStores {
  vaultFiles: Map<string, string>;
  pluginDataFiles: Map<string, string>;
  fileObjects: Map<string, TFile>;
  createFileObject: (path: string) => TFile;
  /** Keeps vault stat bookkeeping (mtime/size) consistent when the fs double writes. */
  addFile: (path: string, content: string, stats?: { mtime: number; size: number }) => void;
}

/**
 * Create a FileSystemService mock backed by in-memory domain-aware stores.
 *
 * - vaultFiles: represents user vault files.
 * - pluginDataFiles: represents plugin-scoped data under getPluginDataDir().
 *
 * The mock routes reads/writes/exists based on the path:
 * - If under pluginDataDir => pluginDataFiles
 * - Otherwise => vaultFiles
 *
 * This centralizes the behavior so TestHarness does not need to wrap methods.
 */
export function createFsMock(stores: FsMockStores): MockFileSystemService {
  const { vaultFiles, pluginDataFiles, fileObjects } = stores;
  const fsMock = mock<FileSystemService>();

  const pluginDataDir = ".obsidian/plugins/test-plugin";

  fsMock.getPluginDataDir.mockReturnValue(pluginDataDir as any);

  fsMock.joinPluginDataPath.mockImplementation((...segments: string[]) => {
    return Pathing.joinVaultPath(pluginDataDir, ...segments);
  });

  fsMock.ensureVaultFolder.mockResolvedValue(ok(undefined));
  fsMock.writeProbe.mockResolvedValue(true);
  fsMock.ensureParentDirectory.mockResolvedValue(ok(undefined));

  fsMock.readVaultText.mockImplementation(async (path: string) => {
    const norm = Pathing.toVaultPath(path);
    const pluginRoot = Pathing.toVaultPath(pluginDataDir);

    if (norm.startsWith(pluginRoot)) {
      const content = pluginDataFiles.get(norm);
      if (content !== undefined) {
        return ok(content) as any;
      }
      return err({ kind: "NotFound", path }) as any;
    }

    const content = vaultFiles.get(norm);
    if (content !== undefined) {
      return ok(content) as any;
    }

    return err({ kind: "NotFound", path }) as any;
  });

  // Align with production API: retry wrapper returning Result<string, AppFailure>
  fsMock.readVaultTextWithRetry.mockImplementation(async (fileOrPath: string | TFile) => {
    const path = typeof fileOrPath === "string" ? fileOrPath : (fileOrPath as TFile).path;
    return fsMock.readVaultText(path) as any;
  });

  fsMock.writeVaultTextAtomic.mockImplementation(async (path: string, content: string) => {
    const norm = Pathing.toVaultPath(path);
    const pluginRoot = Pathing.toVaultPath(pluginDataDir);

    if (norm.startsWith(pluginRoot)) {
      pluginDataFiles.set(norm, content);
    } else {
      vaultFiles.set(norm, content);
    }

    return ok(undefined) as any;
  });

  // Mirror FileSystemService.createVaultFileUnique(): sanitize the stem, pick a
  // non-colliding name via the same pure helper production uses, then create the
  // file and report truncation warnings. Real note creation (NoteWriter) depends
  // on this, so the double must not be a stub.
  fsMock.createVaultFileUnique.mockImplementation(
    async (baseDir: string, desiredStem: string, content: string, ext: string = "md") => {
      const dir = Pathing.toVaultPath(baseDir);
      const safeStem = Pathing.toFileSafe(desiredStem, { fallback: "Untitled" });
      const extClean = ext.replace(/^\./, "");

      const existsCheck = async (candidatePath: VaultPath) =>
        vaultFiles.has(Pathing.toVaultPath(candidatePath));

      // The vault double exposes no adapter.getBasePath/getFullPath, which is
      // exactly the production "unavailable" case (getVaultAbsoluteBasePath -> null).
      const { stem, wasTruncated } = await Pathing.generateUniqueStem(safeStem, existsCheck, {
        baseDir: dir,
        ext: extClean,
        absVaultBase: null,
        targetMaxPathLen: 255,
        suffixReserve: 10,
      });

      const finalPath = Pathing.joinVaultPath(dir, `${stem}.${extClean}`);
      if (vaultFiles.has(Pathing.toVaultPath(finalPath))) {
        return err({
          kind: "WriteFailed",
          path: finalPath,
          cause: "File already exists",
        }) as any;
      }

      stores.addFile(finalPath, content);
      const file = stores.createFileObject(finalPath);
      const warnings = wasTruncated
        ? [
            {
              code: "FILENAME_TRUNCATED" as const,
              message: "A filename was too long and has been automatically shortened.",
            },
          ]
        : [];

      return ok({ file, warnings }) as any;
    },
  );

  fsMock.removeVaultPath.mockImplementation(async (path: string) => {
    const norm = Pathing.toVaultPath(path);
    const pluginRoot = Pathing.toVaultPath(pluginDataDir);

    if (norm.startsWith(pluginRoot)) {
      pluginDataFiles.delete(norm);
    } else {
      vaultFiles.delete(norm);
    }

    return ok(undefined) as any;
  });

  // Used by NoteEditorService: emulate modifyVaultFileWithRetry(file, content)
  // signature and return a Result so isOk/isErr work properly.
  fsMock.modifyVaultFileWithRetry.mockImplementation(async (file: TFile, content: string) => {
    const norm = Pathing.toVaultPath(file.path);
    vaultFiles.set(norm, content);
    return ok(file) as any;
  });

  fsMock.vaultExists.mockImplementation(async (path: string) => {
    const norm = Pathing.toVaultPath(path);
    const pluginRoot = Pathing.toVaultPath(pluginDataDir);

    if (norm.startsWith(pluginRoot)) {
      return ok(pluginDataFiles.has(norm)) as any;
    }

    return ok(vaultFiles.has(norm)) as any;
  });

  fsMock.iterateMarkdownFiles.mockImplementation(
    // Mirror FileSystemService contract:
    //  - iterateMarkdownFiles(folder: string | TFolder, opts?)
    //  - iterateMarkdownFiles(opts) => root-level scan ("")
    async function* (folderOrOptions: any, maybeOptions?: any) {
      let folderPath: string;
      let opts: any;

      if (
        typeof folderOrOptions === "string" ||
        (folderOrOptions && typeof folderOrOptions.path === "string")
      ) {
        folderPath = typeof folderOrOptions === "string" ? folderOrOptions : folderOrOptions.path;
        opts = maybeOptions ?? {};
      } else {
        // Options-only overload -> vault root
        folderPath = "";
        opts = folderOrOptions ?? {};
      }

      const recursive = opts?.recursive !== false;

      const { files } = await fsMock.getFilesInFolder(folderPath, {
        extensions: ["md"],
        recursive,
      });

      for (const file of files) {
        if (file) {
          yield file;
        }
      }
    },
  );

  fsMock.getFilesInFolder.mockImplementation(async (folderVaultPathOrFolder, options?: any) => {
    const folder =
      typeof folderVaultPathOrFolder === "string"
        ? folderVaultPathOrFolder
        : ((folderVaultPathOrFolder as any).path ?? "");
    const normFolder = Pathing.toVaultPath(folder);
    const files: TFile[] = [];

    const recursive = options?.recursive !== false;
    // Align with real FileSystemService: default to markdown files if no extensions provided.
    const exts: string[] | undefined = options?.extensions ?? ["md"];

    for (const rawPath of vaultFiles.keys()) {
      const normPath = Pathing.toVaultPath(rawPath);

      // Optional extension filter
      if (exts && exts.length > 0) {
        const lower = normPath.toLowerCase();
        if (!exts.some((ext) => lower.endsWith("." + ext.toLowerCase()))) {
          continue;
        }
      }

      // Folder scoping: if no folder specified, treat as vault-root scan.
      if (normFolder) {
        if (recursive) {
          const prefix = normFolder.endsWith("/") ? normFolder : normFolder + "/";
          if (normPath !== normFolder && !normPath.startsWith(prefix)) {
            continue;
          }
        } else {
          const parent = normPath.includes("/") ? normPath.slice(0, normPath.lastIndexOf("/")) : "";
          if (parent !== normFolder) continue;
        }
      }

      const file = stores.createFileObject(normPath);
      if (file) {
        files.push(file);
      }
    }

    return { files, aborted: false };
  });

  // Mock walkVaultDirPaths to return array of file paths (not Result type - direct return)
  fsMock.walkVaultDirPaths.mockImplementation(
    async (root: string, opts?: { recursive?: boolean; extensions?: string[] }) => {
      const rec = opts?.recursive ?? true;
      const exts = (opts?.extensions ?? []).map((e) => e.replace(/^\./, "").toLowerCase());
      const normRoot = Pathing.toVaultPath(root);
      const pluginRoot = Pathing.toVaultPath(pluginDataDir);
      const out: string[] = [];

      // Determine which store to walk based on path
      const isPluginData = normRoot === pluginRoot || normRoot.startsWith(pluginRoot + "/");
      const sourceFiles = isPluginData ? pluginDataFiles : vaultFiles;

      for (const rawPath of sourceFiles.keys()) {
        const normPath = Pathing.toVaultPath(rawPath);

        // Check if path is under root
        if (normRoot) {
          if (rec) {
            const prefix = normRoot.endsWith("/") ? normRoot : normRoot + "/";
            if (normPath !== normRoot && !normPath.startsWith(prefix)) {
              continue;
            }
          } else {
            // Non-recursive: only include files directly in root
            const parent = normPath.includes("/")
              ? normPath.slice(0, normPath.lastIndexOf("/"))
              : "";
            const targetParent = normRoot.endsWith("/") ? normRoot.slice(0, -1) : normRoot;
            if (parent !== targetParent) continue;
          }
        }

        // Apply extension filter
        if (exts.length > 0) {
          const lower = normPath.toLowerCase();
          if (!exts.some((ext) => lower.endsWith("." + ext))) {
            continue;
          }
        }

        out.push(normPath);
      }

      return out;
    },
  );

  return fsMock;
}
