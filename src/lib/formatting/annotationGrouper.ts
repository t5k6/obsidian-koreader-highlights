import type { Annotation } from "src/types";
import { isWithinGap } from "./formatUtils";

export interface SuccessiveGroup {
  annotations: Annotation[];
  separators: (" " | " [...] ")[];
}

/**
 * Groups successive highlights based on a maximum gap threshold.
 * Pure and side-effect free.
 */
export function groupSuccessiveHighlights(
  annotations: Annotation[],
  maxHighlightGap: number,
): SuccessiveGroup[] {
  const groups: Annotation[][] = [];
  let current: Annotation[] = [];

  for (const anno of annotations) {
    const prev = current[current.length - 1];
    if (prev && !isWithinGap(prev, anno, maxHighlightGap)) {
      groups.push(current);
      current = [];
    }
    current.push(anno);
  }

  if (current.length) {
    groups.push(current);
  }

  return groups.map((g) => ({
    annotations: g,
    separators: g
      .slice(1)
      .map((_, i) => (isWithinGap(g[i], g[i + 1], maxHighlightGap) ? " " : " [...] ")),
  }));
}
