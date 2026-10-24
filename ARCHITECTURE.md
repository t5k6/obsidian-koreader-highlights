# KOReader Highlights Importer — Architecture (v1.4.6)

This document explains how the plugin is structured, why it is structured that way, and how to work within this architecture safely.
- [1. Mission & Guiding Principles](#1-mission--guiding-principles)
- [2. Architectural Paradigm: Stateful Shell, Functional Core](#2-architectural-paradigm-stateful-shell-functional-core)
- [3. Code Structure & Dependency Rules](#3-code-structure--dependency-rules)
- [4. Working in This Architecture](#4-working-in-this-architecture)
- [5. Error Handling: Result Types & AppFailure](#5-error-handling-result-types--appfailure)
- [6. Concurrency Strategy](#6-concurrency-strategy)
- [7. The Chain of Trust: Core Data Flow](#7-the-chain-of-trust-core-data-flow)
- [8. Deep Dives into Core Components](#8-deep-dives-into-core-components)
  - [8.1 NotePersistenceService & the UID–Snapshot Bond](#81-notepersistenceservice--the-uid-snapshot-bond)
  - [8.2 Lua Parser & Performance Optimization](#82-lua-parser--performance-optimization)
  - [8.3 MergeHandler: The 3-Way Merge Engine](#83-mergehandler-the-3-way-merge-engine)
  - [8.4 IndexCoordinator & the Resilient Index](#84-indexcoordinator--the-resilient-index)
  - [8.5 ImportService: The Import Facade](#85-importservice-the-import-facade)
  - [8.6 DuplicateFinder: Resolving Book Identity](#86-duplicatefinder-resolving-book-identity)
  - [8.7 CommandManager: User Command Orchestration](#87-commandmanager-user-command-orchestration)
  - [8.8 TemplateManager & the Template System](#88-templatemanager--the-template-system)
  - [8.9 NoteEditorService: Atomic Note Editing](#89-noteeditorservice-atomic-note-editing)
  - [8.10 VaultBookScanner: Streaming Vault Traversal](#810-vaultbookscanner-streaming-vault-traversal)
  - [8.11 Metadata Subsystem (lib/metadata/)](#811-metadata-subsystem-libmetadata)
  - [8.12 DeviceService & Heuristic Discovery](#812-deviceservice--heuristic-discovery)
- [9. Cache Subsystem](#9-cache-subsystem)
- [10. Evolution: Stable Contracts vs Evolving Details](#10-evolution-stable-contracts-vs-evolving-details)

---

## 1. Mission & Guiding Principles

The primary mission of the KOReader Highlights Importer plugin is to provide a powerful and, above all, **safe** tool for synchronizing reading highlights into Obsidian.

Every architectural decision is weighed against these non‑negotiable principles:
1. **Data Integrity is Paramount**
   The plugin must **never** silently lose or corrupt user data. This drives:
   - The `kohl-uid` system
   - Atomic snapshotting
   - 3‑way merge logic
   - **Strict Schema Validation**: Using `Zod` to enforce data invariants at the boundaries of Core and Shell.
     When unsure, we surface a clear conflict instead of guessing.

2. **Graceful Degradation & Resilience**
   The plugin must function in restrictive environments (sandboxed vaults, read‑only file systems, unusual platforms). When I/O fails, we:
   - Handle the error explicitly
   - Inform the user
   - Keep the rest of the plugin functional
     This favors reactive error handling over complex proactive capability probing.

3. **Performance at Scale**
   Large libraries must remain fast and responsive. This justifies:
   - A dedicated SQLite index
   - Parallel processing with bounded concurrency
   - Centralized, careful caching
   - Fast pre-parsing checks to avoid expensive operations
   - Strategic optimization at performance bottlenecks

4. **Clarity Over Cleverness**
   Maintainability is a first‑class goal.
   - Clear responsibilities
   - Explicit, boring logic
   - Minimal "magic"

5. **Champion Simplicity**
   We actively reduce complexity and line count.
   - Abstractions must justify themselves
   - Code that is easy to **delete** is valued

---

## 2. Architectural Paradigm: Stateful Shell, Functional Core

We use a strict **Stateful Shell, Functional Core** design. This separation is critical for testability, predictability, and safety.

### 2.1 Stateful Shell

The **Shell** is the outer layer. It owns all side effects and integration points.

**Responsibilities**
- Handling user commands and plugin lifecycle (`main.ts`, `CommandManager`)
- Rendering UI (modals, settings tab, status bar)
- All file I/O (`FileSystemService`, Obsidian `app.vault`)
- Accessing `app.metadataCache`
- Interacting with external devices (`DeviceService`)
- Logging, notices, and user‑visible failures
- Coordination/orchestration of pure logic

**Examples**
- `ImportService`
- `CommandManager`
- `FileSystemService`
- `MergeHandler`
- `NotePersistenceService`
- `IndexCoordinator`
- All components in `src/ui/`

### 2.2 Functional Core

The **Core** is the inner layer. It consists of **pure**, deterministic functions and data structures — plus reusable **infrastructure utilities** that are stateful but framework‑agnostic.

**Pure Responsibilities**
- Parsing KOReader / Lua data
- Transforming annotations into Markdown
- Generating and merging frontmatter
- 3‑way diff/merge and conflict formatting
- Path normalization and slug generation
- Validation, formatting, general utilities

**Infrastructure Utilities**

The `lib/` directory also contains reusable infrastructure that is stateful (not purely functional) but framework‑agnostic. These are acceptable in `lib/` because they have no dependency on Obsidian or the Shell:
- `lib/concurrency/` — Concurrency primitives (`Mutex`, `KeyedQueue`, `runPool`) that manage internal state for safe parallelism
- `lib/cache/CacheManager` — Centralized cache registry with create/clear/invalidation operations

**Properties**
- No direct Obsidian APIs (boundaries enforced via minimal interfaces like `Logger` and `FileAdapter`)
- No direct file I/O, UI, or global plugin state
- Pure functions cause no side effects; infrastructure utilities encapsulate their state internally

**Examples — Pure**
- `src/lib/templateCore.ts`
- `src/lib/frontmatter.ts`
- `src/lib/merge/mergeCore.ts`
- `src/lib/pathing.ts`
- `src/lib/core/result.ts`
- `src/lib/errors/*`

**Examples — Infrastructure**
- `src/lib/concurrency/concurrency.ts` (`Mutex`, `KeyedQueue`)
- `src/lib/cache/CacheManager.ts`

A Core function may transform annotation data into Markdown, but **never** writes files or shows a `Notice`. The Shell calls it and performs side effects.

---

## 3. Code Structure & Dependency Rules

The repository layout encodes the architecture.

### 3.1 Directory Overview

- `main.ts`
  Plugin entrypoint. Initializes DI container, registers services, and wires Shell components.

- `core/`
  Pure DI and wiring infrastructure. No plugin‑specific business logic.
  - `DIContainer.ts` — Dependency injection container
  - `tokens.ts` — DI token definitions
  - `registerServices.ts` — Service registration (wires all layers)

- `services/` (**Stateful Shell**)
  Domain‑oriented services that orchestrate I/O, Core logic, and state.
  - `services/vault/` — Vault integration: index, persistence, duplicate detection, merge, scanning
  - `services/import/` — Import orchestration (flat, no subdirectories)
  - `services/device/` — KOReader device discovery and validation
  - `services/parsing/` — Hybrid services combining `lib` logic with file access (templates, note editing)
  - `services/command/` — Command registration and execution
  - `services/interaction/` — UI bridge and user-interaction shell services
  - `services/MigrationManager.ts` — Multi‑phase data migration engine
  - `services/PluginDataStore.ts` — Persisted settings I/O

- `lib/` (**Functional Core**)
  Framework‑agnostic, reusable logic, organized into semantic sub-packages. Also includes top-level modules for frequently-used pure functions:
  - `lib/parsing/` — Lua AST processing and metadata extraction
  - `lib/formatting/` — Date formatting, highlight styling, Markdown escaping, annotation grouping
  - `lib/merge/` — 3-way merge implementation
  - `lib/metadata/` — Book metadata normalization, field mapping, identity, formatting, text utilities
  - `lib/strings/` — Domain-agnostic string manipulation primitives
  - `lib/core/` — Result types, object/timing utilities, crypto, deep merge, UID rules, settings schema, plus cross-cutting minimal interfaces (`Logger`, `FileAdapter`) that decouple `lib/` from Obsidian
  - `lib/errors/` — Discriminated union of application failure types
  - `lib/concurrency/` — Low-level concurrency primitives (`runPool`, `KeyedQueue`, `withTimeout`, `retry`, `ConcurrentDatabase`)
  - `lib/cache/` — Centralized caching subsystem
  - `lib/database/` — Pure SQLite utilities and shared types
  - `lib/obsidian/` — Narrow adapters and type guards for Obsidian types
  - Top-level `lib/*.ts` files — Standalone pure modules (see each module's docstring)

- `ui/` (**Stateful Shell**)
  Obsidian-specific UI components:
  - Settings tab (refactored into composable sections in `ui/settings/`)
  - Modals (`PromiseModal` (shared base), `DuplicateModal`, `InteractionModal`, `ProgressModal`, `RestoreBackupModal`, `FrontmatterFieldModal`, `TemplatePreviewModal`)
  - Status bar manager
  - Suggestion components
  - Progress and action utilities (`ui/utils/`)

- `tests/`
  Mirrors the structure above, plus doubles/mocks to enforce boundaries.

### 3.2 Allowed Dependencies (Layering Rules)

To keep the architecture enforceable and reviewable:
- `lib/*`
  - **May depend on:** other `lib/*` modules.
  - **Must not depend on:** `services/*`, `ui/*`, `core/`, or concrete Obsidian plugin objects.
- `core/*`
  - **May depend on:** `lib/*`.
  - **Provides:** DI and wiring; no plugin‑specific business logic.
- `services/*`
  - **May depend on:** `lib/*`, `core/*`, other `services/*` where it does not create cycles.
  - **Must not depend on:** `ui/*` components directly; the only sanctioned exception is `services/interaction/*`, which is the UI bridge.
- `ui/*`
  - **May depend on:** `services/*`, `lib/*`.
  - **Must not be depended on by:** `services/*` or `lib/*`.

These rules are enforced by `dependency-cruiser` (see `.dependency-cruiser.cjs`, run via `pnpm depcruise` and CI). If a change violates them, the design should be reconsidered.

---

## 4. Working in This Architecture

This section gives concrete guidance for contributors.

### 4.1 Adding New Behavior

When implementing a new feature:
1. **Put pure logic in `lib/`**
   - Parsing, transformations, decisions: implement as pure functions.
   - Use existing `Result` and `AppFailure` patterns if failures are predictable.

2. **Use `services/` for orchestration and side effects**
   - Wire `lib` functions, read/write files, call Obsidian APIs.
   - Show notices, handle logging, and coordinate UI.

3. **Return `Result<T, AppFailure>` for predictable failures**
   - Do not `throw` for missing files, invalid formats, etc.
   - Design explicit error cases; let the Shell respond.

4. **Handle errors at Shell boundaries**
   - Check `Result` using helpers (`isOk`, `isErr`).
   - Log via `LoggingService`.
   - Show user feedback via formatted messages.

5. **Respect the Chain of Trust**
   - Never bypass `NotePersistenceService` for UID/snapshot operations.
   - Never bypass `IndexCoordinator` for index reads/writes.

6. **Use the shared concurrency primitives**
   - Use `LockManager` (`locks.withKey` / `locks.withKeys`) for per‑resource mutations.
   - Use `runPool` for scalable parallelism.
   - Avoid ad‑hoc concurrency patterns unless justified.

7. **Optimize strategically, not prematurely**
   - Profile before optimizing.
   - Add fast-path checks for expensive operations (e.g., `hasAnnotations()` before full Lua parse).
   - Document performance-critical code paths.

### 4.2 Changing Existing Behavior

Before changing behavior:
- Identify whether you are in Shell or Core.
- Preserve the separation: if pure logic is leaking Obsidian specifics, refactor.
- If a change impacts UIDs, snapshots, or the index, treat it as high risk, and:
  - Update relevant tests.
  - Validate `AppFailure` coverage.
  - Consider migration and backward compatibility.

---

## 5. Error Handling: Result Types & AppFailure

We distinguish **predictable failures** from **bugs** and treat them differently.

### 5.1 Predictable Failures

Examples:
- File not found
- Malformed or partial data
- Unavailable network drive
- Permission issues in known locations

These are **not** bugs. They are valid states that must be represented and handled.

### 5.2 Unexpected Exceptions (Bugs)

Examples:
- Programming errors (null dereference, impossible branch)
- Corrupt internal invariants
- Catastrophic environment issues where continuation is unsafe

These indicate defects and may legitimately `throw`.

### 5.3 The Result Type

Defined in `src/lib/core/result.ts`:
- `Result<T, E>` is either:
  - `Ok<T>` — success with value
  - `Err<E>` — failure with structured error

Usage rules:
1. Functions in **Core** and **Services** that can fail predictably **must** return `Result<T, AppFailure>`.
2. They **must not `throw`** for predictable conditions (missing file, invalid user input, etc.).
3. Utility helpers (`isOk`, `isErr`, `unwrapOr`, etc.) are preferred over ad‑hoc patterns.

### 5.4 AppFailure

Defined under `src/lib/errors/` as a discriminated union:
- Each failure has:
  - A `kind` string (e.g. `"NotFound"`, `"ParseError"`, `"DeviceUnavailable"`)
  - Context fields (e.g. `path`, `bookKey`, `reason`) for logging and debugging.

Guidelines:
- Add new `kind`s thoughtfully and document them.
- Avoid generic catch‑all errors with no context.
- Do not log in `lib/*`; the Shell is responsible for consuming `AppFailure`:
  - Logging via `LoggingService`
  - User messaging via `formatError`/notices

### 5.5 Throwing as a Last Resort

- `throw` is reserved for:
  - Invariants that should never break
  - Situations where recovery is not defined
- Any such `throw` should be rare, deliberate, and well‑documented.

---

## 6. Concurrency Strategy

The concurrency model is designed for **predictability**, **safety**, and **performance at scale**.

### 6.1 Serialization for Safety — `LockManager`

Operations that mutate a single logical resource must be serialized:
- Note file content
- Snapshots for a specific `kohl-uid`
- Index entries for a given book/note
- `data.json` / plugin settings
- Raw vault paths and directory creation

All of it goes through **one injected `LockManager`** (`src/lib/concurrency/LockManager.ts`) built on a single `KeyedQueue`:
- All tasks for the same key run sequentially, across every service.
- Keys are namespaced (`book:`, `ui:`, `plugin-data:`, `note:`, `snapshot:`, `vault:`, `create:`, `probe:`, `dir:`) and acquired in one documented order (outer → inner). `ui:` and `dir:` are leaves.
- `withKeys` reserves every key synchronously before awaiting, so a multi-key section cannot interleave with a single-key waiter.
- A `HeldLocks` token records what the current section holds. Public methods acquire; `*Locked(held, …)` methods assume the caller already did and assert ownership.

**Rules:**
1. **Never create a `KeyedQueue`.** Use `LockManager` (`locks.withKey` / `locks.withKeys`). The architecture test `tests/architecture/lockDiscipline.test.ts` enforces this.
2. **Never call a locking method from inside a lock.** Call the `*Locked` variant instead; re-acquiring a held key throws `LockOrderError`.
3. **Every acquisition passes a `parent`.** Top-level callers pass `EMPTY_HELD`; nested callers pass the token they hold, so a missed forwarding is a type error (and a runtime order/ownership assertion in dev builds).
4. Do not bypass the manager when multiple paths can touch the same resource.

**Stall detection is the production safety net.** The order/leaf/ownership assertions are compiled out when the bundle is built with `NODE_ENV=production`, so a re-entrant acquisition would hang with no error. `LockManager` therefore arms a per-waiter timer in production builds (default `5000 ms`), and `registerServices` injects a `LoggingService`-scoped `Logger` so the report — waiting key, the keys the waiting task already holds (a waiting key that appears in that list is a re-entrant hang), wait time, call-site — lands in the debug log. Tests and dev builds leave the detector off by default (assertions already report the same bug loudly); pass `stallWarnMs` explicitly to arm it, and `onStall` to collect reports.

### 6.2 Parallelism for Performance — runPool

I/O‑bound work that can be safely parallelized uses `runPool`:
- Scanning vault files during index rebuild
- Evaluating duplicate candidates
- Other fan‑out tasks over large sets

`runPool` provides:
- Bounded concurrency
- Streaming results (`Result` objects)
- Shared, battle‑tested semantics

**Rule:**
Use `runPool` instead of ad‑hoc `Promise.all` with hand‑rolled limits.

### 6.3 Concurrency Invariants

- Do not bypass `LockManager` when multiple paths can touch the same resource.
- Do not introduce new concurrency primitives without:
  - Clear justification
  - Documentation in this section (or a reference)
- `Mutex` is allowed only inside `ConcurrentDatabase` (non-keyed sql.js access). Its callbacks must never acquire a `LockManager` key; DB initialization happens before the mutex, so the two domains cannot invert.

---

## 7. The Chain of Trust: Core Data Flow

The "Chain of Trust" ensures a durable link between:

**KOReader Book → Obsidian Note → UID → Snapshot History → Index**

High‑level flow for a merge with local edits:
1. KOReader data is parsed into structured annotations.
2. An existing note is resolved using:
   - `IndexCoordinator` queries
   - Duplicate analysis
3. `NotePersistenceService`:
   - Ensures a stable `kohl-uid` in frontmatter
   - Manages snapshots keyed by UID
4. `MergeHandler`:
   - Performs a 3‑way merge:
     - Base: last snapshot
     - Local: current note content
     - Remote: new highlights
   - A highlight deleted in KOReader is a _clean_ deletion for diff3, so it is not dropped: it is carried in a delimited `Removed in KOReader` section (`lib/merge/removedSection.ts`). That section is excluded from the diff3 input and from annotation classification, so repeated imports stay idempotent; deleting the section is the user's opt-out (issue #24).
5. `FileSystemService`:
   - Applies the merged content atomically
6. `NotePersistenceService`:
   - Writes a new snapshot of the merged result
7. `IndexCoordinator`:
   - Updates index to reflect the new state

If any step fails predictably, it returns `Result<_, AppFailure>`; the Shell logs and surfaces it without breaking the chain.

### 7.1 Detailed Sequence Diagram

(Existing diagram preserved for reference.)

```mermaid
sequenceDiagram
    actor User
    participant IS as ImportService (Orchestrator)
    participant IDX as IndexCoordinator (The Index)
    participant DUP as DuplicateFinder
    participant MH as MergeHandler
    participant NPS as NotePersistenceService
    participant Vault

    User->>IS: Triggers "Import Highlights"

    note over IS: Internally calls pure planImport()
    IS->>IDX: findExistingBookFiles(bookKey)
    IDX-->>IS: Returns Result<path[]>
    IS->>DUP: analyzeDuplicate(matchPath)
    DUP->>Vault: Reads current note content
    DUP->>NPS: tryGetId(file)
    NPS-->>DUP: Returns kohl-uid
    DUP->>NPS: readSnapshotById(uid)
    NPS-->>DUP: Returns Result<'Base' content>
    DUP-->>IS: Returns analysis (matchType='divergent')

    note over IS: planImport() returns Plan: { kind: 'MERGE' }
    note over IS: Internally calls pure executeImportPlan()
    IS->>MH: handleDuplicate(match)

    note over MH, NPS: MergeHandler performs pre-flight checks
    MH->>NPS: ensureId(file)
    NPS-->>MH: Returns Result<uid>
    MH->>NPS: createBackup(file)
    NPS-->>MH: Returns Result<void>

    note over MH, Vault: MergeHandler performs 3-way diff and constructs new content
    MH->>Vault: modify(file, newContent) via FileSystemService

    note over MH, NPS: After successful write, the new state becomes the snapshot
    MH->>NPS: createSnapshotFromContent(uid, newContent)
    NPS-->>MH: Returns Result<void>

    MH-->>IS: Returns Result<{ status: 'merged' }>

    IS->>IDX: recordImportSuccess()
    IS-->>User: Shows Summary Notice
```

---

## 8. Deep Dives into Core Components

### 8.1 NotePersistenceService & the UID–Snapshot Bond

**Problem**
Note file paths are volatile. Safe merging requires a stable identity and a known "base" version.

**Solution**
`NotePersistenceService` centralizes identity and history around the **`kohl-uid`** — a stable, path‑independent identity stored in every note's frontmatter. (See [kohl_uid.md](./kohl_uid.md) for the full report on how it is used and why it is needed.)

Internally it is a thin **facade** over four sub-stores in `src/services/vault/persistence/`: `IdentityStore`, `SnapshotStore`, `BackupStore`, and `NoteWriter`. All stores share the injected `LockManager`, so `note:` and `snapshot:` lock keys serialize across store boundaries.
1. **Identity (`kohl-uid`)**
   - An **RFC 4122 UUID v4**, generated from `crypto.getRandomValues` by `lib/core/uidRules.ts` and stored in frontmatter under `KOHL_UID_KEY` (`src/constants.ts`).
   - **Canonicalized on every read**: `lib/core/uidRules.ts` normalizes values via `normalizeUid()` (trim + lowercase + validate), so whitespace/case variants resolve to the same identity, snapshot filename, and lock key.
   - Serves as ground truth, decoupled from path/filename. Only values that normalize to a well‑formed v4 UUID are accepted; anything else is treated as "no UID" and gets a fresh one on the next `ensureId()`.
   - `NotePersistenceService` is the **single authority** for UIDs (`tryGetId`, `ensureId`, `assignNewId`); `lib/` provides only pure helpers.

2. **History (Snapshots)**
   - After each successful merge/import, full note content is stored under its `kohl-uid` as `snapshots/<uid>.md`.
   - This snapshot is the "Base" for the next 3‑way merge.
   - Because snapshots are keyed by UID (not path), renames and folder moves never break the merge history.

3. **Backups**
   - New‑format backup filenames embed the UID (`<safeBase>-<uid>-<pathHash>-<timestamp>.md`), so retention grouping and restore survive folder moves that would change the path hash (`backupCore.backupGroupKey()` prefers UID over path hash).

4. **Ordered Writes & Rollback**
   - UID updates and snapshot file operations are individually atomic and deliberately ordered — not a single transaction.
   - Example: on UID collision resolution (`assignNewId`), snapshot moves happen before the frontmatter commit, and the new snapshot is rolled back if the commit fails. A crash between the two writes may leave a harmless orphaned snapshot, which conservative GC reclaims.

5. **Orphan Detection (GC)**
   - `VaultBookScanner.getAllActiveUids()` / `isUidActive()` enumerate canonical UIDs across the configured highlights folder.
   - `collectOrphanedSnapshots()` deletes snapshots whose **canonical** UID is no longer active (filenames are normalized before comparison); `IndexCoordinator.handleDelete()` triggers an eager `deleteSnapshotIfOrphaned()` on note deletion.
   - GC is scoped to the configured highlights folder — a note moved outside it is no longer considered managed.

**Lifecycle** (creation, reading, reassignment, GC, migrations) is covered in detail in [kohl_uid.md](./kohl_uid.md). Key flows:
- **Create** — `ensureId()` is **race‑safe**: it acquires the per‑file lock and re‑reads the UID inside it before assigning, so concurrent callers never assign two different UIDs to the same note. Called on note creation (`createNoteAtomically` uses the already‑locked `ensureIdLocked`), merge pre‑flight (`MergeHandler`), and the `1.3.0-backfill-uids` migration.
- **Read** — `tryGetId()` (metadata cache) and `NoteEditorService.extractUid()` (scan paths).
- **Reassign** — `assignNewId()` on UID collisions (`1.3.0-resolve-uid-collisions` keeps the oldest note by `ctime` and reassigns the rest).
- **Migrate** — `1.3.0-rename-snapshots-to-uid` renames legacy path‑hash snapshots to `<uid>.md`; `1.4.5-embed-uid-in-legacy-backup-filenames` embeds UIDs into legacy backup filenames.

**Key Files**
- `src/services/vault/NotePersistenceService.ts` — facade / UID-snapshot authority
- `src/services/vault/persistence/IdentityStore.ts` — UID read/assign/reassign
- `src/services/vault/persistence/SnapshotStore.ts` — snapshot write/read/GC keyed by UID
- `src/services/vault/persistence/BackupStore.ts` — backup creation, retention, restore
- `src/services/vault/persistence/NoteWriter.ts` — atomic note create/update orchestration
- `src/lib/snapshotCore.ts` — snapshot naming, integrity, backup filename generation
- `src/lib/core/uidRules.ts` — UUID v4 generation, canonicalization (`normalizeUid`), validation, frontmatter extraction/update
- `src/lib/backupCore.ts` — backup filename parsing and UID‑based grouping
- `src/services/vault/VaultBookScanner.ts` — active‑UID enumeration for GC
- `src/services/vault/index/IndexCoordinator.ts` — eager orphan cleanup on deletion
- `src/services/MigrationManager.ts` — UID backfill/rename/collision/backup migrations
- `src/constants.ts` — `KOHL_UID_KEY`

### 8.2 Lua Parser & Performance Optimization

**Problem**
- Full Lua parsing is expensive (hundreds of milliseconds per file).
- Scanning large libraries with thousands of books becomes prohibitively slow.
- Many scanned files contain no annotations at all.

**Solution**
Two-phase parsing strategy in `src/lib/parsing/luaParser.ts`:
1. **Fast Pre-Check: `hasAnnotations()`**
   - Regex-based detection of annotation tables
   - 10-50x faster than full parsing
   - Handles both bracket notation `["annotations"]` and dot notation `annotations`
   - Detects empty annotation tables to avoid false positives

2. **Full Parse: `parse()`**
   - Only invoked when annotations are likely present
   - Complete Lua AST parsing and validation
   - Structured error reporting

**Performance Impact**
- Particularly beneficial for large libraries where most books have no highlights

**Key Files**
- `src/lib/parsing/luaParser.ts` - Parsing and fast checks
- `src/lib/parsing/highlightExtractor.ts` - Annotation extraction from parsed Lua
- `src/services/command/CommandManager.ts` - Integration in scan command

### 8.3 MergeHandler: The 3-Way Merge Engine

**Problem**
When new KOReader highlights arrive for an existing note that the user has edited locally, we must merge without losing hand-edited content.

**Solution**
`MergeHandler` applies a **3-way merge** using `node-diff3`, treating:
- **Base**: The last-known snapshot of the note (stored by `NotePersistenceService`)
- **Local**: The current note content (may include user edits)
- **Remote**: The new content generated from incoming highlights

The merge preserves local edits where they don't conflict with new highlights, and formats any unresolvable conflicts for user review.

**Pre-flight Checks**
Before merging, `MergeHandler`:
- Ensures the note has a stable `kohl-uid` via `NotePersistenceService.ensureId()`
- Creates a timestamped backup of the original note
- Validates that a snapshot exists for the 3-way base

**Key Files**
- `src/services/vault/MergeHandler.ts`
- `src/lib/merge/mergeCore.ts` — Pure 3-way merge logic
- `src/lib/merge/diffCore.ts` — Diff computation utilities
- `src/lib/snapshotCore.ts` — Snapshot storage/retrieval

### 8.4 IndexCoordinator & the Resilient Index

**Problem**
- Full‑vault scans are slow.
- We must efficiently detect changes and duplicates.

**Solution**

Persistent SQLite index (`index.db`) with two primary roles:
1. **IndexDatabase (State Machine)**
   - Manages physical DB file using `ConcurrentDatabase` (sql.js).
   - Uses `Zod` schemas (`src/services/vault/index/schema.ts`) to validate data before persistence.
   - Gracefully falls back to in‑memory DB if:
     - File is corrupt
     - File system is read‑only
   - Coordinates non‑blocking background rebuild internally (`runRebuild`), tracked via `IndexDatabase.trackRebuild()`.

2. **IndexCoordinator (Orchestrator)**
   - Public API for all index interactions.
   - Listens to vault events (renames, deletes) to keep index consistent.
   - Provides methods:
     - `findExistingBookFiles`
     - Status queries: `isReady`, `isRebuilding`, etc.
   - Delegates low‑level operations to `IndexDatabase`.

**Key Files**
- `src/services/vault/index/IndexCoordinator.ts`
- `src/services/vault/index/IndexDatabase.ts`
- `src/lib/database/queryBuilders.ts` — Type-safe query builders and row mappers (used by `IndexRepository`)
- `src/services/vault/index/IndexRepository.ts` — Consolidated data-access layer consuming `queryBuilders` and `IndexDatabase` (moved from `lib/database/` to `services/` per architectural audit)
- `src/services/SqlJsManager.ts`

### 8.5 ImportService: The Import Facade

**Problem**
Import involves parsing, I/O, indexing, merging, and user feedback. Inlining this is unmaintainable.

**Solution**

`ImportService` is a Shell‑level facade that separates a **pure decision kernel** from **I/O-orchestrating Shell functions**:

#### Pure Decision Kernel

These functions take plain data and return plain data — no I/O, no Obsidian APIs, no side effects. `parseLuaMetadata`, `enrichWithStatistics`, and `determineImportAction` are pure functions living in `src/services/import/importPlanner.ts`; `shouldProcess` lives in `src/lib/importDecision.ts`:
- **`parseLuaMetadata(luaContent, sdrPath)`** — Parses Lua content into structured `LuaMetadata`, accumulates diagnostics, and applies a title fallback from the filename.
- **`enrichWithStatistics(meta, stats)`** — Merges KOReader statistics (reading progress, sessions) into the metadata.
- **`determineImportAction(data, settings)`** — Synchronous decision function that examines the gathered import context (stats, match confidence, stale-location checks) and returns an `ImportPlan` — one of `CREATE`, `MERGE`, `SKIP`, `AWAIT_USER_CHOICE`, or `AWAIT_STALE_LOCATION_CONFIRM`.
- **`shouldProcess(existing, stats, ts, md5)`** — Pure function in `lib/importDecision.ts` that determines whether an import source needs re-processing based on mtime, MD5, and annotation timestamps.

#### I/O-Orchestrating Shell Functions (`services/import/`)

These functions consume I/O ports injected via `PlannerIO` / `ExecutorIO` and are **not pure** — they perform async file I/O, database queries, and vault mutations.
- **`planImport(initial, io, degradedScanCache)`** — Implemented in `src/services/import/importPlanner.ts`.
  - Uses injected ports (`io.fs`, `io.index`, `io.dupFinder`, `io.settings`) to:
    - Stat the metadata file
    - Run duplicate detection via `DuplicateFinder`
    - Query the index for existing import source records
    - Check whether the source should be re-processed (`shouldProcess`)
    - Collect missing note paths for stale index entries
  - Delegates the final decision to the pure `determineImportAction()`.

- **`executeImportPlan(plan, ctx, session, io)`** — Implemented in `src/services/import/importExecutor.ts`.
  - Uses injected ports (`io.persistence`, `io.mergeHandler`, `io.templateManager`, `io.fs`) to:
    - Render note body via templates (`renderNoteBody`)
    - Create notes atomically via `NotePersistenceService.createNoteAtomically()`
    - Merge with existing notes via `MergeHandler.handleDuplicate()`

#### Orchestration (Shell) — `ImportService`

`ImportService` (in `src/services/import/ImportService.ts`) wires the pipeline:
- Constructs `PlannerIO` / `ExecutorIO` from its injected dependencies
- Runs per-book pipelines under `LockManager` `book:` keys for serialization
- Handles user-interaction plan kinds (`AWAIT_STALE_LOCATION_CONFIRM` via `InteractionService.confirmStaleLocation`, `AWAIT_USER_CHOICE` via `InteractionService.confirm`)
- Coordinates parallel execution via `runPool` with bounded concurrency
- Manages progress UI, summary notices, and automatic snapshot GC

**Key Files**
- `src/services/import/ImportService.ts` — Orchestration facade
- `src/services/import/importPlanner.ts` — I/O-orchestrating planning function (consumes ports, calls pure kernel)
- `src/services/import/importExecutor.ts` — I/O-orchestrating execution function (consumes ports, performs vault mutations)
- `src/services/import/types.ts` — Shared types (`ImportPlan`, `ImportContext`, `ExecResult`, `PlannerIO`, `ExecutorIO`)
- `src/lib/importDecision.ts` — Pure `shouldProcess` decision function

### 8.6 DuplicateFinder: Resolving Book Identity

**Problem**
KOReader metadata may refer to a book that already has an existing note in the vault. We must find the best match to avoid creating duplicates.

**Solution**
`DuplicateFinder` implements a **priority-based multi-strategy** approach to match incoming KOReader books against existing vault notes:
1. **Direct Filename Probe** (fastest) — Checks for expected filenames derived from title/author combinations.
2. **Unique MD5** — If the KOReader statistics DB reports a unique MD5 hash for the book, use it as identity.
3. **Strong Identifiers** — UUID, Calibre ID, ISBN, and ASIN from KOReader `doc_props`, normalized by `getNormalizedStrongIdentifiers()` (`lib/metadata/identity.ts`: only Bookland-prefixed (978/979), checksum-valid ISBN-13 values are accepted — valid ISBN-10 is converted to ISBN-13 — `urn:uuid:` prefixes are stripped, and ASIN/AMAZON/MOBI-ASIN canonicalize to one `asin` scheme) and looked up in the `source_identifier` table (schema v4, which also canonicalizes any legacy ASIN-family scheme rows). Ambiguous hits — identifiers resolving to multiple distinct books — abstain and fall through. Requires a ready index: identifiers are not stored in note frontmatter, so the step is skipped in degraded mode.
4. **Index Lookup** — Queries the SQLite index by normalized book key (`author::title`).
5. **Degraded Vault Scan** (fallback) — Scans the vault with bounded timeout, matching by frontmatter or filename heuristics.

Identifiers are recorded per import source on every successful import (`recordImportSuccess` → `source_identifier`, replace semantics; omitted values preserve previously recorded ones, an empty list clears them). Rows created before schema v4 gain identifiers lazily on the book's next import. Identifiers live only in the index: a background rebuild preserves them with the `import_source` rows, but a Full Reset or in-memory fallback drops them until each book is re-imported. Implemented as plan A7 (`docs/plans/2026-10-20-remaining-improvement-plan.md`).

Once candidates are found, `DuplicateFinder` classifies the match type:
- `exact` — No new or modified highlights
- `updated` — Only new highlights (no conflicts)
- `divergent` — Both new and modified highlights (requires merge)

**Key Files**
- `src/services/vault/DuplicateFinder.ts` — Shell orchestration
- `src/lib/duplicatesCore.ts` — Pure matching, diffing, and sorting logic
- `src/lib/metadata/identity.ts` — Book key and identifier parsing

### 8.7 CommandManager: User Command Orchestration

**Problem**
The plugin exposes many user-facing commands (import, scan, convert, reset, etc.) that each require a consistent pattern of validation, error handling, user feedback, and cancellation.

**Solution**
`CommandManager` centralizes all Obsidian command definitions and provides standardized execution patterns:
- **Command Registration** — Returns `Command[]` array registered by `main.ts`
- **Error Handling** — Uses `notifyCmd()` helper that pipes all operations through `notifyOnError` for consistent Notice display
- **Cancellation** — Detects `AbortError` for graceful cancellation handling
- **Preparation** — `prepareExecution()` ensures scan path availability before any command runs

**Implemented Commands**
| Command                  | Purpose                          |
| ------------------------ | -------------------------------- |
| Import Highlights        | Main import flow                 |
| Force Re-scan and Import | Clear caches + import            |
| Scan for Highlights      | Report generation without import |
| Convert Comment Style    | Batch KOHL marker conversion     |
| Clear Caches             | In-memory cache invalidation     |
| Refresh Current Note     | Single-file re-import            |
| Finalize Note            | Remove tracking comments         |
| Cleanup Completed Books  | Batch finalization               |
| Restore from Backup      | Snapshot-based restore modal     |
| Full Reset               | Delete index + reload plugin     |
| Re-check Capabilities    | Filesystem writability probe     |
| Cleanup Orphaned Data    | Stale snapshot removal           |

**Key Files**
- `src/services/command/CommandManager.ts`

### 8.8 TemplateManager & the Template System

**Problem**
Users need control over how highlights are formatted into Markdown notes, with support for custom templates.

**Solution**
The template system uses a compiled-template approach:
1. **Built-in Templates** — Bundled as JSON (via esbuild `define`) and loaded at runtime. Includes templates like `default`, `compact`, `academic`, `power-user`, and `colorer-callout`.
2. **Custom Templates** — User-provided `.md` files in the vault, loaded via `FileSystemService`. Frontmatter in the template file provides metadata (description).
3. **Compilation & Caching** — Template strings are compiled to functions and cached using `CacheManager` with LRU eviction. Caches invalidate when template files are modified or deleted.
4. **Validation** — Templates are validated before compilation; errors are reported as `TemplateFailure` with specific error messages.

**Key Files**
- `src/services/parsing/TemplateManager.ts` — Shell: loading, caching, compilation
- `src/lib/templateCore.ts` — Core: template compilation and rendering engine
- `templates/` — Built-in template source files

### 8.9 NoteEditorService: Atomic Note Editing

**Problem**
Editing notes in Obsidian requires careful handling of concurrent modifications, parsing, and serialization.

**Solution**
`NoteEditorService` provides a safe, atomic edit-parse-write cycle:
- **LockManager Serialization** — All edits to the same file path are serialized via the injected `LockManager` (`note:` keys)
- **Concurrent Modification Detection** — Checks file mtime before writing; aborts if another process modified the file
- **Before/After Hooks** — Extensible hooks for pre-write validation and post-write side effects
- **Fast Frontmatter Edits** — `editFrontmatter()` uses Obsidian's own `app.fileManager.processFrontMatter` for in-place YAML updates
- **Metadata Cache Prioritization** — `extractMetadata()` and `extractUid()` prioritize the metadata cache over file I/O for performance

**Key Files**
- `src/services/parsing/NoteEditorService.ts`
- `src/lib/noteCore.ts` — Pure content parsing and reconstruction

### 8.10 VaultBookScanner: Streaming Vault Traversal

**Problem**
Scanning large vaults for book metadata requires memory-efficient iteration and consistent metadata extraction.

**Solution**
`VaultBookScanner` provides a **streaming-first** approach to vault scanning:
- **Async Generator** — `scanBooks()` yields results as they're processed via `AsyncIterable<ScanItem>`, allowing memory-efficient processing
- **Bounded Concurrency** — Uses `runPool` with optimal concurrency for parallel metadata extraction
- **Convenience Collection** — `scanAllMetadata()` collects results into arrays for smaller datasets
- **UID Queries** — `getAllActiveUids()` and `isUidActive()` provide efficient UID traversal without full metadata extraction

**Key Files**
- `src/services/vault/VaultBookScanner.ts`
- `src/lib/traversal.ts` — Pure depth-first traversal

### 8.11 Metadata Subsystem (`lib/metadata/`)

**Problem**
KOReader metadata comes in multiple formats (Lua doc_props, statistics DB, user-edited frontmatter). The system needs a canonical internal representation and consistent normalization.

**Solution**
The metadata subsystem provides a complete pipeline for reading, normalizing, merging, and formatting book metadata:
1. **Normalization Pipeline** (`normalizer.ts`)
   - `normalizeBookMetadata(raw)` — Converts raw Lua metadata to canonical `NormalizedMetadata`
   - `normalizeFrontmatter(fm)` — Parses existing YAML frontmatter back to normalized form
   - `mergeNormalizedMetadata(base, incoming)` — Field-level merge with high-water-mark logic (prevents downgrading progress/status)

2. **Identity** (`identity.ts`)
   - `buildBookKey(input)` — Creates stable `author::title` key for deduplication
   - `parseIdentifiers(raw)` — Parses KOReader identifier strings into structured entries
   - `getStrongIdentifiers(input)` — Extracts UUID, Calibre ID, ISBN, ASIN
   - `isUniqueMd5(md5, count)` — Determines if an MD5 hash can serve as unique identity

3. **Field Mapping** (`fieldMapping.ts`)
   - Maps between canonical keys (`totalReadSeconds`) and friendly display keys (`Read Time`)
   - Defines `DISPLAY_KEY_ORDER` for consistent YAML output order

4. **Formatting** (`formatter.ts`)
   - `formatForDisplay(data, opts)` — Converts normalized metadata to display-ready frontmatter with wikilinks, date formatting, duration formatting
   - Contextual filtering (hides progress for completed books, shows streaks only for ongoing)

5. **Text Utilities** (`textUtils.ts`)
   - Shared primitives: `cleanTitle()`, `splitOnDelimiters()`, `finalizeStringList()`
   - Ensures consistent "clean string" definitions across all input sources

**Key Files**
- `src/lib/metadata/normalizer.ts` — Canonicalization and merge
- `src/lib/metadata/identity.ts` — Book identity and deduplication
- `src/lib/metadata/fieldMapping.ts` — Key mappings
- `src/lib/metadata/formatter.ts` — Display formatting
- `src/lib/metadata/textUtils.ts` — Shared text primitives
- `src/lib/metadata/types.ts` — `NormalizedMetadata` interface

### 8.12 DeviceService & Heuristic Discovery

**Problem**
- KOReader `statistics.sqlite3` location varies across devices and OS configurations.
- The relevant KOReader base directory may be several levels up from the SDR folder structure.
- Full disk scans are too slow and brittle.

**Solution**

`DeviceService` uses a **walk-up heuristic** combined with user-configurable overrides. There are no formal strategy classes — the discovery logic is straightforward and inline.

#### Path Validation

- **`getActiveScanPath()`** — Returns the user-configured `koreaderScanPath` if it exists and is a directory (`_validateScanPath()`). No walk-up or discovery; just a direct stat check.

#### Stats Database Discovery

- **`getStatsDbPath()`** — Two-stage resolution:
  1. If `statsDbPathOverride` is configured and exists, return it immediately.
  2. Otherwise, run the walk-up heuristic via `findStatsDatabase(scanPath)`.

#### Walk-Up Heuristic — `findStatsDatabase(scanPath)`

Starts from the configured scan path and walks up at most 5 parent directories. At each level:
1. Checks for known KOReader marker directories (`.adds` for Kobo, `koreader` for generic devices).
2. If found, probes the known relative DB paths:
   - `.adds/koreader/settings/statistics.sqlite3`
   - `koreader/settings/statistics.sqlite3`
3. Stops at the filesystem root.

#### Quick Validation — `validateScanPath(scanPath)`

Returns lightweight signals without committing to full discovery:
- `valid` — The path exists as a directory AND either a stats DB or SDR folders were found
- `statsDbPath` — Result of `findStatsDatabase`
- `hasSdrFolders` — Bounded recursive check for any `.sdr` directories (max 100 entries, depth ≤ 2)

#### Caching

The `DeviceService` does **not** cache the stats DB path itself (no `cachedDbPath` field). Instead:
- The `ConcurrentDatabase` instance is memoized via `asyncLazy` — the DB is loaded into memory once and reused.
- `findSdrDirectoriesWithMetadata()` is memoized via `memoizeAsync` using the scan path as key.
- Named caches (`device.sdr.dirPromise`, `device.sdr.metaName`, `device.stats.derived`) are created through `CacheManager` and cleared on settings changes or explicit `clearCache()` calls.

---

## 9. Cache Subsystem

Centralized under `src/lib/cache/` and exposed through `index.ts`.

### 9.1 Components

- **CacheManager**
  - DI-managed.
  - Creates and tracks caches by name/namespace.
  - Provides clear/cleanup operations (including pattern matching).
  - Depends on the `Logger` interface from `lib/core/Logger.ts` — not on the concrete `LoggingService`. The DI container injects a scoped logger at registration time.

- **SimpleCache**
  - `Map`-based generic cache.
  - Optional LRU eviction.
  - Used as the backing store.

- **memoizeAsync**
  - Wraps an async loader.
  - Deduplicates concurrent calls (prevents thundering herd).
  - Integrates with `CacheManager`/`SimpleCache`.

### 9.2 Usage Guidelines

- Create caches via `CacheManager` in services.
- Use namespaced keys (e.g. `"device.sdr.metaName"`).
- Invalidate via Shell components that already observe vault events:
  - e.g. `IndexCoordinator` clears relevant entries on file changes.
- Avoid ad‑hoc module‑global caches; route through the shared system.

---

## 10. Evolution: Stable Contracts vs Evolving Details

The architecture has evolved through real failures, performance constraints, and user reports. Some aspects are intentionally stable; others are expected to change.

### 10.1 Stable Contracts (Do Not Break Lightly)

- **Shell/Core separation**
  - No `obsidian` imports or direct I/O in `lib/*`.
- **Result/AppFailure**
  - Predictable failures modeled as `Result<T, AppFailure>`, not exceptions.
- **Chain of Trust**
  - `NotePersistenceService` is the authority for UID and snapshots.
  - `kohl-uid` is the canonical identity, not file paths.
- **Index Abstraction**
  - `IndexCoordinator` is the sole public facade for index operations.
- **Concurrency Primitives**
  - Use of `LockManager` (over a single `KeyedQueue`) and `runPool` for safety and scalability.

Changes to these require strong justification, migration planning, and documentation updates.

### 10.2 Evolving Details (Reasonable to Refine)

- Index schema, query optimizations, and heuristics
- Device discovery strategies and markers
- Specific merge strategies and conflict formatting
- Caching policies and eviction strategies
- UI workflows and interaction patterns built on top of the stable core

When evolving these, keep to the guiding principles:
- Never compromise data integrity.
- Preserve predictable behavior and clear failure modes.
- Prefer simple, well‑documented solutions over cleverness.
