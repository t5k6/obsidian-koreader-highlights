import { sha1Hex } from "src/lib/core/crypto";
import { err, ok, type Result } from "src/lib/core/result";
import type { CfiParseError } from "src/lib/errors/types";
import { positionKey } from "src/lib/parsing/luaParser";
import { normalizeWhitespace } from "src/lib/strings/stringUtils";
import type { Annotation, HighlightSortOrder, PositionObject } from "src/types";
import { parseKoReaderDatetime } from "./dateUtils";

interface CfiParts {
  fullPath: string;
  offset: number;
}

// Group 1: Base path (optional, ends with !)
// Group 2: Node steps after !
// Group 3: Start text node index  (e.g. /1:28)
// Group 4: Start offset
// Group 5: End text node index    (optional)
// Group 6: End offset             (optional)
const CFI_REGEX = /epubcfi\(([^!]*!)?([^,]+)(?:,\/(\d+):(\d+))?(?:,\/(\d+):(\d+))?\)$/;

function isPositionObject(obj: unknown): obj is PositionObject {
  const o = obj as Record<string, unknown>;
  return (
    typeof obj === "object" &&
    obj !== null &&
    !Array.isArray(obj) &&
    typeof o.x === "number" &&
    Number.isFinite(o.x as number) &&
    typeof o.y === "number" &&
    Number.isFinite(o.y as number)
  );
}

/**
 * Parses position data from KOReader annotations.
 * Handles both string format ("node.offset") and coordinate objects.
 * @param pos - Position data as string or coordinate object
 * @returns Parsed position with node and offset, or null if invalid
 */
export function parsePosition(
  pos: string | PositionObject | undefined,
): { node: string; offset: number } | null {
  if (!pos) return null;

  // Handle the new position format with x/y coordinates
  if (isPositionObject(pos)) {
    // Create a unique identifier based on coordinates
    const node = `coord_${Math.round(pos.x)}_${Math.round(pos.y)}`;
    return { node, offset: 0 };
  }

  // Existing string parsing logic
  if (typeof pos === "string") {
    const match = pos.match(/^(.+)\.(\d+)$/);
    if (!match) return null;

    const [, node, offsetStr] = match;
    const offset = Number.parseInt(offsetStr, 10);
    return Number.isNaN(offset) ? null : { node, offset };
  }

  return null;
}

/**
 * Parses EPUB CFI (Canonical Fragment Identifier) strings.
 * Extracts path and offset information for precise location.
 * @param cfi - The CFI string to parse
 * @returns A Result containing the parsed parts or a structured error.
 */
export function parseCfi(cfi: string): Result<CfiParts, CfiParseError> {
  const match = cfi.match(CFI_REGEX);
  if (!match) {
    return err({ kind: "CFI_PARSE_FAILED", cfi });
  }

  const basePath = match[1] || "";
  const nodeSteps = match[2];

  let textNodeIndexStr: string | undefined;
  let offsetStr: string | undefined;

  // Prefer the first (start) range; fallback to the second (end) range.
  if (match[3] !== undefined && match[4] !== undefined) {
    textNodeIndexStr = match[3];
    offsetStr = match[4];
  } else if (match[5] !== undefined && match[6] !== undefined) {
    textNodeIndexStr = match[5];
    offsetStr = match[6];
  } else {
    return err({ kind: "CFI_PARSE_FAILED", cfi });
  }

  const textNodeIndex = Number.parseInt(textNodeIndexStr, 10);
  const offset = Number.parseInt(offsetStr, 10);

  if (Number.isNaN(offset) || Number.isNaN(textNodeIndex)) {
    return err({ kind: "CFI_PARSE_FAILED", cfi });
  }

  const fullPath = `${basePath}${nodeSteps},/${textNodeIndex}`;
  return ok({ fullPath, offset });
}

/**
 * Determines if two highlights are close enough to be grouped.
 * Checks page number and position proximity.
 * @param h1 - First highlight
 * @param h2 - Second highlight
 * @param maxGap - Maximum character gap to consider successive (default 250)
 * @returns True if highlights should be grouped together
 */
export function areHighlightsSuccessive(
  h1: Annotation | undefined,
  h2: Annotation | undefined,
  maxGap = 250,
): boolean {
  if (!h1 || !h2) return false;
  if (h1.pageno !== h2.pageno) return false;

  // Handle coordinate-based positions
  if (isPositionObject(h1.pos0) && isPositionObject(h2.pos0)) {
    // Simple vertical proximity check
    return Math.abs(h1.pos0.y - h2.pos0.y) < 50;
  }

  // Existing string-based position logic
  const pos1_end = parsePosition(h1.pos1);
  const pos2_start = parsePosition(h2.pos0);

  if (!pos1_end || !pos2_start || pos1_end.node !== pos2_start.node) {
    return false;
  }

  return pos2_start.offset - pos1_end.offset <= maxGap;
}

/**
 * Numeric-aware ordering of two annotations' START positions (pos0): digit runs in the node
 * path compared component-by-component (so /10/2.5 > /2/2.5, unlike a lexical compare), then
 * path length, then lexical, then offset within the same node.
 *
 * Extracted once so page-mode sorting, datetime-mode sorting, and the datetime-mode grouping
 * guard cannot drift apart (plan v3 §5).
 *
 * @returns Negative/zero/positive like a comparator, or null when either side's pos0 is
 *          missing or unparseable (callers decide fail-open vs fail-closed).
 */
export function compareAnnotationStartPositions(a: Annotation, b: Annotation): number | null {
  const posA = parsePosition(a?.pos0);
  const posB = parsePosition(b?.pos0);
  if (!posA || !posB) return null;

  if (posA.node !== posB.node) {
    const keyA = (posA.node.match(/\d+/g) || []).map(Number);
    const keyB = (posB.node.match(/\d+/g) || []).map(Number);
    for (let i = 0; i < Math.min(keyA.length, keyB.length); i++) {
      if (keyA[i] !== keyB[i]) {
        return keyA[i] - keyB[i];
      }
    }
    const lenDiff = keyA.length - keyB.length;
    if (lenDiff !== 0) return lenDiff;
    return posA.node.localeCompare(posB.node);
  }
  return posA.offset - posB.offset;
}

/**
 * Location ladder shared by both sort orders: page number, then start position.
 * Never returns null — the pageno primary key is always present on an Annotation.
 */
export function compareAnnotationLocation(a: Annotation, b: Annotation): number {
  if (a.pageno !== b.pageno) {
    return a.pageno - b.pageno;
  }
  const startPos = compareAnnotationStartPositions(a, b);
  if (startPos !== null && startPos !== 0) return startPos;
  if (startPos === null) {
    // Position presence: an annotation WITH a parseable position sorts first.
    const posA = parsePosition(a?.pos0);
    const posB = parsePosition(b?.pos0);
    if (posA && !posB) return -1;
    if (!posA && posB) return 1;
  }
  return 0;
}

/**
 * Comparison function for sorting annotations (PAGE mode).
 * Sorts by: page number, position on page, then datetime.
 * @param a - First annotation
 * @param b - Second annotation
 * @returns Sort order (-1, 0, or 1)
 */
export function compareAnnotations(a: Annotation, b: Annotation): number {
  if (!a || !b) return 0;

  // Primary sort: page number
  if (a.pageno !== b.pageno) {
    return a.pageno - b.pageno;
  }

  // Secondary sort: position on page
  const posA = parsePosition(a.pos0);
  const posB = parsePosition(b.pos0);

  if (posA && posB) {
    if (posA.node !== posB.node) {
      // Compare node paths numerically first
      const keyA = (posA.node.match(/\d+/g) || []).map(Number);
      const keyB = (posB.node.match(/\d+/g) || []).map(Number);
      for (let i = 0; i < Math.min(keyA.length, keyB.length); i++) {
        if (keyA[i] !== keyB[i]) {
          return keyA[i] - keyB[i];
        }
      }
      // If numeric keys are same-length and equal, fall back to lexical compare
      const lenDiff = keyA.length - keyB.length;
      if (lenDiff !== 0) return lenDiff;
      return posA.node.localeCompare(posB.node);
    }
    // Tertiary sort: offset within the same node
    if (posA.offset !== posB.offset) {
      return posA.offset - posB.offset;
    }
  } else if (posA) {
    return -1; // a comes first if b has no position
  } else if (posB) {
    return 1; // b comes first if a has no position
  }

  // Fallback sort: datetime, for identical positions.
  // Route through the strict KOReader parser (plan v3 §5 drive-by): the native
  // "YYYY-MM-DD HH:MM:SS" form is implementation-defined under `new Date` and yields
  // Invalid Date on WebKit/iOS. Semantics preserved: compare when both parse, else 0.
  const timeA = parseKoReaderDatetime(a.datetime)?.getTime();
  const timeB = parseKoReaderDatetime(b.datetime)?.getTime();
  if (timeA !== undefined && timeB !== undefined && timeA !== timeB) {
    return timeA - timeB;
  }

  return 0;
}

/**
 * Comparison function for sorting annotations in DATETIME mode (issue #36, plan v3 §5).
 * Ladder: valid creation timestamp ascending (invalid/missing sorts LAST) →
 * location (pageno → start-position ladder) → raw datetime string by code-point order
 * (NOT localeCompare, which is ICU/locale-dependent) → 0 (stable-sort tie).
 *
 * Note: this orders within chapter sections; note-wide order remains chapter-sectioned
 * (plan v3 §1 product decision).
 */
export function compareAnnotationsByDatetime(a: Annotation, b: Annotation): number {
  if (!a || !b) return 0;

  const timeA = parseKoReaderDatetime(a?.datetime)?.getTime();
  const timeB = parseKoReaderDatetime(b?.datetime)?.getTime();

  // Invalid/missing timestamps sort last (treated as +Infinity).
  if (timeA !== undefined || timeB !== undefined) {
    if (timeA === undefined) return 1;
    if (timeB === undefined) return -1;
    if (timeA !== timeB) return timeA - timeB;
  }

  const location = compareAnnotationLocation(a, b);
  if (location !== 0) return location;

  // Final deterministic tiebreak for otherwise indistinguishable annotations
  // (e.g. both invalid dates + equal positions): raw string code-point compare.
  const rawA = a?.datetime ?? "";
  const rawB = b?.datetime ?? "";
  if (rawA !== rawB) return rawA < rawB ? -1 : 1;

  return 0;
}

/**
 * Returns the annotation comparator for the configured sort order (plan v3 §5).
 * Defaults to the historical page-mode comparator.
 */
export function getAnnotationComparator(
  order: HighlightSortOrder = "page",
): (a: Annotation, b: Annotation) => number {
  return order === "datetime" ? compareAnnotationsByDatetime : compareAnnotations;
}

/**
 * Calculates character distance between two highlights.
 * Used to determine if highlights should be grouped.
 * @param a - First annotation
 * @param b - Second annotation
 * @returns Character distance or Infinity if on different nodes
 */
export function distanceBetweenHighlights(a: Annotation, b: Annotation): number {
  const posAEnd = parsePosition(a.pos1);
  const posBStart = parsePosition(b.pos0);
  if (!posAEnd || !posBStart || posAEnd.node !== posBStart.node) {
    return Infinity;
  }
  return posBStart.offset - posAEnd.offset;
}

/**
 * Checks if two annotations are close enough to group.
 * @param a - First annotation
 * @param b - Second annotation
 * @param maxGap - Maximum allowed character gap
 * @returns True if annotations should be grouped
 */
export function isWithinGap(a: Annotation, b: Annotation, maxGap: number): boolean {
  return a.pageno === b.pageno && distanceBetweenHighlights(a, b) <= maxGap;
}

/**
 * Generates a unique ID for an annotation based on its content.
 * Uses SHA1 hash of position and text data.
 * @param annotation - The annotation to generate ID for
 * @returns 16-character hex string ID
 */
export function computeAnnotationId(annotation: Annotation): string {
  const { pageno, pageref, pos0, pos1, text, note } = annotation;
  const normalizedText = normalizeWhitespace(text || "").toLowerCase();
  const normalizedNote = normalizeWhitespace(note || "").toLowerCase();
  const input = `${pageno}|${pageref ?? ""}|${positionKey(pos0)}|${positionKey(pos1)}|${normalizedText}|${normalizedNote}`;
  return sha1Hex(input, { normalizeEol: true }).slice(0, 16);
}

/**
 * Gets a unique key for an annotation used for deduplication.
 * @param annotation - The annotation to get a key for
 * @returns Unique identifier string
 */
export function getHighlightKey(annotation: Annotation): string {
  return annotation.id ?? computeAnnotationId(annotation);
}
