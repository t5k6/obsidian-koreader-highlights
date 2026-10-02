import type { Annotation } from "src/types";
import { compareAnnotationStartPositions, isWithinGap } from "./formatUtils";

export interface SuccessiveGroup {
  annotations: Annotation[];
  separators: (" " | " [...] ")[];
}

export interface GroupingOptions {
  /**
   * Datetime-mode guard (plan v3 §6, issue #36): an adjacent pair may join only if it is
   * spatially successive (`isWithinGap`) AND the next annotation's START position does not
   * move backwards relative to the previous annotation's start position. This prevents
   * disjoint reversals and backward-starting overlaps — highlights made later in time but
   * earlier in text — from merging into blocks that read backwards. Fail-closed: if either
   * start position is missing or unparseable, do not join.
   *
   * Page mode (default `false`) is untouched: there the comparator pre-sorts positions
   * ascending, so starts never move backwards anyway.
   */
  requireNonDecreasingStartPosition?: boolean;
}

/**
 * Decides whether `prev` and `next` may join into one rendered group.
 * Single source of truth for BOTH the group walk and the separator computation below —
 * using different predicates for the two would let group boundaries and separators drift.
 */
function canJoin(
  prev: Annotation,
  next: Annotation,
  maxHighlightGap: number,
  requireNonDecreasingStartPosition: boolean,
): boolean {
  if (!isWithinGap(prev, next, maxHighlightGap)) return false;
  if (!requireNonDecreasingStartPosition) return true;

  const startOrder = compareAnnotationStartPositions(prev, next);
  return startOrder !== null && startOrder <= 0;
}

/**
 * Groups successive highlights based on a maximum gap threshold.
 * Pure and side-effect free.
 *
 * @param annotations - Pre-sorted annotation list (page order or datetime order)
 * @param maxHighlightGap - Maximum character gap for joining adjacent highlights
 * @param opts - Datetime-mode guard options; omit for historical page-mode behavior
 */
export function groupSuccessiveHighlights(
  annotations: Annotation[],
  maxHighlightGap: number,
  opts?: GroupingOptions,
): SuccessiveGroup[] {
  const requireForward = opts?.requireNonDecreasingStartPosition === true;

  // Compute the join decision ONCE per adjacent pair and reuse it for both the group
  // walk and the separators (plan v3 §6 constraint) — recomputing with a different
  // predicate (or drifting inputs) is how boundaries and separators fall out of sync.
  const joins: boolean[] = [];
  for (let i = 1; i < annotations.length; i++) {
    joins.push(canJoin(annotations[i - 1], annotations[i], maxHighlightGap, requireForward));
  }

  const groups: Annotation[][] = [];
  const joinFlags: boolean[][] = [];
  let current: Annotation[] = [];
  let currentJoins: boolean[] = [];

  for (let i = 0; i < annotations.length; i++) {
    if (i === 0) {
      current = [annotations[0]];
      continue;
    }
    if (joins[i - 1]) {
      current.push(annotations[i]);
      currentJoins.push(true);
    } else {
      // Split: the pair that caused it does NOT belong to either group's separators.
      groups.push(current);
      joinFlags.push(currentJoins);
      current = [annotations[i]];
      currentJoins = [];
    }
  }
  if (current.length) {
    groups.push(current);
    joinFlags.push(currentJoins);
  }

  return groups.map((g, gi) => ({
    annotations: g,
    separators: joinFlags[gi].map((joined) => (joined ? " " : " [...] ")),
  }));
}
