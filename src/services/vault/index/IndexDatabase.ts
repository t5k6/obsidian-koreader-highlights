import type { Database } from "sql.js";
import { ConcurrentDatabase } from "src/lib/concurrency/ConcurrentDatabase";
import { isErr, ok } from "src/lib/core/result";
import type { AppResult } from "src/lib/errors/types";
import type { FileSystemService } from "src/services/FileSystemService";
import type { LoggingService } from "src/services/LoggingService";
import type { SqlJsManager } from "src/services/SqlJsManager";
import { CURRENT_DB_VERSION, DDL, migrateDb } from "./schema";

export type IndexState = "persistent" | "in_memory" | "unavailable";

export type RebuildPhase = "idle" | "rebuilding" | "complete" | "failed" | "cancelled";
export type RebuildStatus = {
  phase: RebuildPhase;
  progress?: { current: number; total: number };
  error?: unknown;
};

export class IndexDatabase {
  private readonly log;
  private idxDb: Database | null = null;
  private concurrent: ConcurrentDatabase | null = null;
  private state: IndexState = "unavailable";
  private readyResolve!: () => void;
  private readonly readyP: Promise<void>;
  private initializing: Promise<void> | null = null;
  private readonly dbPath: string;
  private rebuildStatus: RebuildStatus = { phase: "idle" };
  private rebuildAbortController: AbortController | null = null;
  private rebuildP: Promise<void> | null = null;
  private rebuildListeners = new Set<(s: RebuildStatus) => void>();

  constructor(
    private readonly sql: SqlJsManager,
    private readonly fs: FileSystemService,
    logging: LoggingService,
  ) {
    this.log = logging.scoped("IndexDatabase");
    this.dbPath = this.fs.joinPluginDataPath("index.db");
    this.readyP = new Promise<void>((r) => {
      this.readyResolve = r;
    });
  }

  public getState(): IndexState {
    return this.state;
  }

  public isReady(): boolean {
    return !!this.idxDb;
  }

  public async whenReady(): Promise<void> {
    await this.ensureReady();
    return this.readyP;
  }

  public getConcurrent(): ConcurrentDatabase {
    if (!this.concurrent) throw new Error("IndexDatabase not ready");
    return this.concurrent;
  }

  public onRebuildStatus(listener: (status: RebuildStatus) => void): () => void {
    this.rebuildListeners.add(listener);
    listener(this.rebuildStatus); // push current status immediately
    return () => this.rebuildListeners.delete(listener);
  }

  public getRebuildStatus(): RebuildStatus {
    return this.rebuildStatus;
  }

  public isRebuilding(): boolean {
    return this.rebuildStatus.phase === "rebuilding";
  }

  /**
   * Register a rebuild promise and its abort controller with IndexDatabase.
   * This wires the coordination primitives so that whenRebuildComplete() and
   * cancelRebuild() actually work.
   */
  public trackRebuild(promise: Promise<void>, controller: AbortController): void {
    this.rebuildP = promise;
    this.rebuildAbortController = controller;
  }

  public async whenRebuildComplete(): Promise<void> {
    if (this.state !== "in_memory") return;
    await this.rebuildP?.catch(() => {});
  }

  public cancelRebuild(): void {
    this.rebuildAbortController?.abort();
  }

  public setRebuildStatus(status: RebuildStatus): void {
    this.rebuildStatus = status;
    for (const l of this.rebuildListeners) {
      try {
        l(status);
      } catch (e) {
        this.log.warn("Rebuild listener threw", e);
      }
    }
  }

  public async whenFullyReady(): Promise<void> {
    await this.whenReady();
    if (this.getState() === "in_memory") {
      await this.whenRebuildComplete();
    }
  }

  public async flush(): Promise<AppResult<void>> {
    if (this.state !== "persistent") return ok(void 0);
    const result = await this.sql.persistDatabase(this.dbPath);
    if (isErr(result)) {
      this.log.error("Persisting index failed", result.error);
    }
    return result;
  }

  public async dispose(): Promise<void> {
    const flushResult = await this.flush();
    if (isErr(flushResult)) {
      this.log.error(
        "IndexDatabase disposal: persistence failed. Database will NOT be closed to preserve in-memory state.",
        flushResult.error,
      );
      return;
    }
    this.sql.closeDatabase(this.dbPath);
  }

  public async forceFallbackToInMemory(): Promise<void> {
    if (this.state !== "persistent") return;

    this.log.warn("Forcing fallback to in-memory mode");

    try {
      const mem = await this.sql.createInMemoryDatabase();
      this.idxDb = mem;
      this.sql.applySchema(mem, DDL);
      mem.run(`PRAGMA user_version = ${CURRENT_DB_VERSION};`);
      migrateDb(mem, this.log);
      this.state = "in_memory";
      this.concurrent = new ConcurrentDatabase(async () => this.idxDb!);
      // NOTE: Caller must start a rebuild explicitly (via startBackgroundRebuild).
      // Setting phase to "idle" rather than "rebuilding" prevents permanent
      // stranding if no rebuild is started.
      this.setRebuildStatus({ phase: "idle" });
    } catch (e) {
      this.log.error("Fallback failed", e);
      this.state = "unavailable";
      this.idxDb = null;
      this.concurrent = null;
    }
  }

  private async ensureReady(): Promise<void> {
    if (this.idxDb || this.initializing) return this.initializing ?? Promise.resolve();

    this.initializing = (async () => {
      try {
        const dbRes = await this.sql.openDatabase(this.dbPath, {
          schemaSql: DDL,
          validate: true,
        });
        if (isErr(dbRes)) throw dbRes.error;
        this.idxDb = dbRes.value;
        migrateDb(this.idxDb, this.log);
        this.state = "persistent";
        this.concurrent = new ConcurrentDatabase(
          async () => this.idxDb!,
          (dirty) => this.sql.setDirty(this.dbPath, dirty),
        );
        this.readyResolve();
        return;
      } catch (e) {
        this.log.warn("IndexDatabase persistent open failed; falling back to in-memory", e);
      }

      try {
        const mem = await this.sql.createInMemoryDatabase();
        this.idxDb = mem;
        this.sql.applySchema(mem, DDL);
        mem.run(`PRAGMA user_version = ${CURRENT_DB_VERSION};`);
        migrateDb(mem, this.log);
        this.state = "in_memory";
        this.concurrent = new ConcurrentDatabase(async () => this.idxDb!);
        this.readyResolve();
      } catch (e) {
        this.log.error("IndexDatabase in-memory init failed", e);
        this.state = "unavailable";
        this.idxDb = null;
        this.concurrent = null;
        this.readyResolve();
      }
    })();

    return this.initializing;
  }
}
