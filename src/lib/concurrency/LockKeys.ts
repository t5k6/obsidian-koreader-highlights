/* ------------------------------------------------------------------ */
/*                     Canonical lock key namespaces                  */
/* ------------------------------------------------------------------ */

import { normalizeUid } from "src/lib/core/uidRules";
import { Pathing } from "src/lib/pathing";

/**
 * The closed set of lock namespaces. Adding one requires a rank in
 * {@link LOCK_ORDER} (enforced by the `Record` type) and a row in the plan's
 * order table.
 */
export type LockNamespace =
  | "book"
  | "ui"
  | "plugin-data"
  | "note"
  | "snapshot"
  | "vault"
  | "create"
  | "probe"
  | "dir";

/**
 * Total acquisition order, outer (lowest) to inner (highest). A nested
 * acquisition may only take keys with a *strictly greater* rank than every key
 * the caller already holds. Equal ranks must be acquired together in one
 * `withKeys` call.
 */
export const LOCK_ORDER: Record<LockNamespace, number> = {
  book: 10,
  ui: 20,
  "plugin-data": 30,
  note: 40,
  snapshot: 50,
  vault: 60,
  create: 70,
  probe: 80,
  dir: 90,
};

/**
 * Namespaces that must never hold another lock. `ui:` is a modal, `dir:` is a
 * directory creation; both are acquired last and released first.
 */
const LEAF_NAMESPACES: ReadonlySet<LockNamespace> = new Set(["ui", "dir"]);

/** Nominal string type: prevents raw strings from being passed as lock keys. */
export type LockKey = string & { readonly __lockKey: unique symbol };

/** Builds a validated key. Throws on an unknown namespace or an empty suffix. */
export function lockKey(raw: string): LockKey {
  const sep = raw.indexOf(":");
  if (sep <= 0) {
    throw new Error(`Invalid lock key (missing namespace): ${JSON.stringify(raw)}`);
  }
  const namespace = raw.slice(0, sep);
  const suffix = raw.slice(sep + 1);
  if (!suffix) {
    throw new Error(`Invalid lock key (empty suffix): ${JSON.stringify(raw)}`);
  }
  if (!(namespace in LOCK_ORDER)) {
    throw new Error(`Unknown lock namespace: ${JSON.stringify(namespace)}`);
  }
  return raw as LockKey;
}

/** Extracts and validates the namespace of an already-built key. */
export function lockNamespaceOf(key: LockKey): LockNamespace {
  const sep = key.indexOf(":");
  const namespace = sep === -1 ? key : key.slice(0, sep);
  if (!(namespace in LOCK_ORDER)) {
    throw new Error(`Unknown lock namespace: ${JSON.stringify(namespace)}`);
  }
  return namespace as LockNamespace;
}

/** Rank of an already-built key. */
export function lockRank(key: LockKey): number {
  return LOCK_ORDER[lockNamespaceOf(key)];
}

/** Whether the key's namespace is a leaf (`ui:`, `dir:`). */
export function isLeafLock(key: LockKey): boolean {
  return LEAF_NAMESPACES.has(lockNamespaceOf(key));
}

/**
 * Path normalisation for lock keys only.
 *
 * - `Pathing.toVaultPath` collapses `//`, strips leading/trailing `/`, and
 *   trims; leading `./` segments are stripped here because Obsidian's
 *   `normalizePath` leaves them alone.
 * - Lowercasing is deliberate: Obsidian on Windows/macOS is case-insensitive,
 *   so `Readme.md` and `readme.md` are the same bytes and must share a key.
 *   Over-locking two distinct Linux files is harmless; under-locking the same
 *   file is a data-loss bug.
 * - The vault root (`""`) maps to `"."` so `create:`/`dir:` always have a
 *   suffix; `lockKey` rejects truly empty suffixes.
 */
function pathKey(path: string): string {
  const normalized = Pathing.toVaultPath(path).replace(/^(?:\.\/)+/, "");
  return (normalized || ".").toLowerCase();
}

/**
 * Normalise a UID for the `snapshot:` namespace. Canonical UUIDs are lowercased
 * and trimmed; a non-canonical (legacy/corrupt) value is kept as a deterministic
 * lowercased key so the UID-repair path can still take the snapshot lock. Only
 * an empty value is rejected.
 */
function requireUid(uid: string): string {
  const normalized = normalizeUid(uid) ?? uid.trim().toLowerCase();
  if (!normalized) {
    throw new Error(`Invalid lock UID: ${JSON.stringify(uid)}`);
  }
  return normalized;
}

/**
 * The only place lock keys are constructed. No call site may invent a namespace
 * or forget to normalise a path.
 */
export const LockKeys = {
  book: (bookKey: string) => lockKey(`book:${bookKey}`),
  /** One key for every user-facing prompt (D15). */
  ui: () => lockKey("ui:modal"),
  pluginData: (name = "global") => lockKey(`plugin-data:${name}`),
  note: (path: string) => lockKey(`note:${pathKey(path)}`),
  snapshot: (uid: string) => lockKey(`snapshot:${requireUid(uid)}`),
  vault: (path: string) => lockKey(`vault:${pathKey(path)}`),
  create: (dir: string) => lockKey(`create:${pathKey(dir)}`),
  probe: (name: string) => lockKey(`probe:${name}`),
  dir: (path: string) => lockKey(`dir:${pathKey(path)}`),
} as const;

/** Removes duplicate keys, preserving first occurrence. */
export function dedupeKeys(keys: readonly LockKey[]): LockKey[] {
  return [...new Set(keys)];
}

/**
 * Canonical reservation order: by rank, then by key string. The key-string
 * tiebreak is what makes equal-rank sets deterministic (e.g. two `vault:` keys
 * in a move), which the deadlock-freedom proof depends on.
 */
export function sortByRankThenKey(keys: readonly LockKey[]): LockKey[] {
  return [...keys].sort((a, b) => {
    const byRank = lockRank(a) - lockRank(b);
    if (byRank !== 0) return byRank;
    if (a === b) return 0;
    return a < b ? -1 : 1;
  });
}
