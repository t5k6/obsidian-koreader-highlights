import { sha1Hex } from "src/lib/core/crypto";
import { safeParse } from "src/lib/core/objectUtils";
import { ANY_KOHL_MARKER_PATTERN_SRC } from "src/lib/kohlMarkers";
import { stripHtml } from "src/lib/strings/stringUtils";
import type { Annotation, Cache, CommentStyle, PositionObject } from "src/types";

// Infer style from a matched marker block.
function inferStyleFromBlock(block: string): "html" | "md" {
  // Fast and robust: the block starts with either "<!--" or "%%"
  return block.startsWith("<!--") ? "html" : "md";
}

interface KohlMetadata {
  v: number; // Version number
  id: string; // Annotation ID
  p: number; // Page number
  pos0: string | PositionObject | undefined; // Start position
  pos1: string | PositionObject | undefined; // End position
  t: string; // Datetime timestamp
}

type Style = Extract<CommentStyle, "html" | "md">;

type Marker = {
  style: Style;
  index: number;
  end: number;
  json: string;
};

/** An italic-only line, as emitted by the default template's `_Page N • date_`. */
const ITALIC_SCAFFOLD_RE = /^_[^_].*_$/;

/**
 * Removes template scaffolding from a rendered segment: horizontal rules,
 * italic-only metadata lines (the default template's `_Page N • date_`), and a
 * leading chapter heading that precedes such a metadata line.
 * User text is markdown-escaped by the renderer, so its underscores/heading
 * markers are not mistaken for template lines.
 */
function stripRenderedScaffolding(block: string): string {
  const lines = block.split(/\r?\n/);
  // The default template ends every rendered block with a horizontal rule.
  while (lines.length > 0) {
    const last = lines[lines.length - 1];
    if (last === undefined) break;
    const trimmed = last.trim();
    if (trimmed !== "" && !/^-{3,}$/.test(trimmed)) break;
    lines.pop();
  }

  // Decide on the chapter heading BEFORE italic metadata lines are filtered
  // out, otherwise the heading is indistinguishable from a user line.
  const firstContentIdx = lines.findIndex((line) => line.trim() !== "");
  let nextIdx = firstContentIdx + 1;
  while (nextIdx < lines.length && (lines[nextIdx] ?? "").trim() === "") nextIdx++;
  const firstLine = lines[firstContentIdx]?.trim() ?? "";
  const nextLine = lines[nextIdx]?.trim() ?? "";
  if (firstContentIdx >= 0 && /^#{1,6}\s+/.test(firstLine) && ITALIC_SCAFFOLD_RE.test(nextLine)) {
    lines.splice(firstContentIdx, 1);
  }

  const kept = lines.filter((line) => {
    const trimmed = line.trim();
    if (trimmed === "") return true;
    return !ITALIC_SCAFFOLD_RE.test(trimmed);
  });

  while (kept.length > 0 && kept[0].trim() === "") kept.shift();
  while (kept.length > 0 && kept[kept.length - 1].trim() === "") kept.pop();

  return kept.join("\n").trim();
}

/**
 * Splits a highlight block into text and note components.
 * Notes are identified by lines starting with ">" (markdown quotes).
 * @param block - The text block to split
 * @returns Object with text and optional note
 */
function splitTextAndNote(block: string): { text: string; note?: string } {
  const lines = block.split(/\r?\n/);
  const noteIndex = lines.findIndex((l) => l.trim().startsWith(">"));
  if (noteIndex === -1) return { text: block };
  const text = lines.slice(0, noteIndex).join("\n").trim();
  const note = lines
    .slice(noteIndex)
    .map((l) => l.replace(/^\s*>?\s*/, ""))
    .filter((l) => {
      const trimmed = l.trim();
      // Callout headers and the merged-note separator are template scaffolding,
      // not user-written note text. Blank lines are kept: they are paragraph
      // breaks inside the note.
      return trimmed !== "---" && !/^\[![^\]]+\]$/.test(trimmed);
    })
    .join("\n")
    .trim();
  return { text, note: note || undefined };
}

/**
 * Extracts highlight annotations from markdown content with fallback parsing.
 * First tries the preferred style, then falls back to the other if no results.
 * @param content - Content containing highlights
 * @param preferredStyle - Comment style to try first
 * @param options - Optional configuration including cache
 * @returns Array of parsed annotation objects and the style that worked
 */
export function extractHighlightsWithStyle(
  content: string,
  preferredStyle: CommentStyle,
  options?: { cache?: Cache<string, ScanResult> },
): {
  annotations: Annotation[];
  usedStyle: CommentStyle | null;
  hasMixedStyles: boolean;
  skippedCount: number;
} {
  if (preferredStyle === "none") {
    return {
      annotations: [],
      usedStyle: null,
      hasMixedStyles: false,
      skippedCount: 0,
    };
  }

  const { markers: allMarkers, styles } = scanAllCached(content, options);
  if (allMarkers.length === 0) {
    return {
      annotations: [],
      usedStyle: null,
      hasMixedStyles: false,
      skippedCount: 0,
    };
  }
  const hasMixedStyles = styles.size > 1;
  const usedStyle = chooseStyle(preferredStyle as Style, allMarkers);
  if (!usedStyle) {
    return {
      annotations: [],
      usedStyle: null,
      hasMixedStyles,
      skippedCount: 0,
    };
  }

  // Only look at markers of the chosen style so boundaries are correct.
  const styleMarkers = allMarkers.filter((m) => m.style === usedStyle);
  const annotations: Annotation[] = [];
  let skippedCount = 0;

  // A rendered group writes all of its markers adjacently (only whitespace
  // between them) and then one rendered block. Legacy notes write each marker
  // immediately before its own text. Walk both layouts explicitly.
  for (let i = 0; i < styleMarkers.length; ) {
    let groupEnd = i;
    while (groupEnd + 1 < styleMarkers.length) {
      const gap = content.slice(styleMarkers[groupEnd].end, styleMarkers[groupEnd + 1].index);
      if (gap.trim() !== "") break;
      groupEnd++;
    }

    const blockEnd =
      groupEnd + 1 < styleMarkers.length ? styleMarkers[groupEnd + 1].index : content.length;
    const renderedBlock = content.slice(styleMarkers[groupEnd].end, blockEnd).trim();

    const runMetas: Array<{ meta: KohlMetadata & Record<string, any> }> = [];
    for (let k = i; k <= groupEnd; k++) {
      const meta = safeParse<KohlMetadata & Record<string, any>>(styleMarkers[k].json) as any;
      if (!meta || !meta.id) {
        skippedCount++;
        continue;
      }
      runMetas.push({ meta });
    }

    const isGroupedRun = groupEnd > i && runMetas.length > 1;
    // Group blocks are normalized across styles: templates may use HTML tags
    // (including <mark>) even when markers are markdown comments. Scaffolding
    // is stripped here too, so text comparisons are not made against chapter
    // headings or page metadata.
    let groupText = "";
    let groupNote: string | undefined;
    if (isGroupedRun) {
      const split = splitTextAndNote(stripHtml(renderedBlock));
      groupText = stripRenderedScaffolding(split.text);
      groupNote = split.note;
    }

    for (const { meta } of runMetas) {
      if (isGroupedRun) {
        annotations.push({
          id: meta.id,
          pageno: meta.p,
          pos0: meta.pos0,
          pos1: meta.pos1,
          datetime: meta.t,
          // Individual texts cannot be reconstructed from a merged group block;
          // `group` carries the block for duplicate analysis.
          text: "",
          note: undefined,
          color: meta.c,
          drawer: meta.d,
          group: {
            text: groupText,
            note: groupNote,
            size: runMetas.length,
          },
        });
        continue;
      }

      let visibleText = renderedBlock;
      if (usedStyle === "html") {
        visibleText = stripHtml(visibleText);
      }
      const split = splitTextAndNote(visibleText);
      const text = stripRenderedScaffolding(split.text);
      const note = split.note;

      annotations.push({
        id: meta.id,
        pageno: meta.p,
        pos0: meta.pos0,
        pos1: meta.pos1,
        datetime: meta.t,
        text,
        note,
        color: meta.c,
        drawer: meta.d,
      });
    }

    i = groupEnd + 1;
  }

  return { annotations, usedStyle, hasMixedStyles, skippedCount };
}

/**
 * Extracts highlights by auto-detecting the comment style from the content.
 * @param content - The note body to parse.
 * @param options - Optional configuration including cache.
 * @returns The result of the extraction, including the detected style.
 */
export function extractHighlightsAuto(
  content: string,
  options?: { cache?: Cache<string, ScanResult> },
): {
  annotations: Annotation[];
  usedStyle: CommentStyle | null;
  hasMixedStyles: boolean;
  skippedCount: number;
} {
  const detectedStyle = detectCommentStyle(content);
  // Fallback to 'html' is safe; extractHighlightsWithStyle will then
  // correctly handle finding 'md' markers if no 'html' markers are present.
  const parseStyle = detectedStyle ?? "html";
  return extractHighlightsWithStyle(content, parseStyle, options);
}

/**
 * Detects which comment style is used in the given content.
 * @param content - Content to analyze
 * @returns Detected comment style or null if none found
 */
export function detectCommentStyle(content: string): CommentStyle | null {
  const re = new RegExp(ANY_KOHL_MARKER_PATTERN_SRC, "g");
  let hasHtml = false;
  let hasMd = false;

  for (const m of content.matchAll(re)) {
    const block = m[0] as string;
    const style = inferStyleFromBlock(block);
    if (style === "html") hasHtml = true;
    else hasMd = true;
    if (hasHtml && hasMd) break;
  }

  if (hasHtml && !hasMd) return "html";
  if (hasMd && !hasHtml) return "md";
  if (hasHtml && hasMd) return "html"; // legacy preference
  return null;
}

type ScanResult = { markers: Marker[]; styles: Set<Style> };

export function scanAllCached(
  content: string,
  options?: { cache?: Cache<string, ScanResult> },
): ScanResult {
  const cache = options?.cache;
  const key =
    content.length <= 8192 ? `s:${content}` : `h:${sha1Hex(content, { normalizeEol: true })}`;

  if (cache) {
    const cached = cache.get(key);
    if (cached) return cached;
  }

  const re = new RegExp(ANY_KOHL_MARKER_PATTERN_SRC, "g");
  const markers: Marker[] = [];
  for (const m of content.matchAll(re)) {
    const index = (m as RegExpMatchArray).index!;
    const block = m[0] as string;
    const json = m[1] as string;
    const style = inferStyleFromBlock(block);
    markers.push({ style, index, end: index + block.length, json });
  }

  markers.sort((a, b) => a.index - b.index || (a.style < b.style ? -1 : 1));
  const result = {
    markers,
    styles: new Set<Style>(markers.map((m) => m.style)),
  };

  cache?.set(key, result);
  return result;
}

function chooseStyle(preferred: Style, markers: Marker[]): Style | null {
  const present = new Set<Style>(markers.map((m) => m.style));
  if (present.has(preferred)) return preferred;
  const fallback: Style = preferred === "html" ? "md" : "html";
  return present.has(fallback) ? fallback : null;
}
