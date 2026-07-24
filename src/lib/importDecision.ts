import type { ImportSourceRow } from "src/lib/database/types";

/**
 * Determine if a source should be processed based on existing data.
 *
 * Pure decision function (no side effects, no I/O, no `this`).
 * Extracted from `IndexRepository` so the import planner can use it without
 * depending on a stateful service class.
 */
export function shouldProcess(
  existing: ImportSourceRow | null,
  stats: { mtime: number; size: number },
  newestAnnotationTs: string | null,
  md5: string | null,
): boolean {
  if (!existing) return true; // Always process if it's a new source

  // If there was a previous error, always re-process
  if (existing.last_error !== null || existing.last_success_ts === null) return true;

  if (existing.md5 && md5) {
    if (existing.md5 !== md5) {
      return true;
    }

    return !!(newestAnnotationTs && newestAnnotationTs > (existing.newest_annotation_ts ?? ""));
  }

  if (existing.last_processed_mtime !== stats.mtime || existing.last_processed_size !== stats.size)
    return true;
  return !!(newestAnnotationTs && newestAnnotationTs > (existing.newest_annotation_ts ?? ""));
}
