import { groupSuccessiveHighlights } from "src/lib/formatting/annotationGrouper";
import {
  formatDate,
  formatKoReaderDatetime,
  parseKoReaderDatetime,
} from "src/lib/formatting/dateUtils";
import { getAnnotationComparator } from "src/lib/formatting/formatUtils";
import { styleHighlight } from "src/lib/formatting/highlightStyle";
import { escapeHtml, escapeMarkdown, stripHtml, unescapeHtml } from "src/lib/strings/stringUtils";
import type {
  Annotation,
  CommentStyle,
  HighlightSortOrder,
  RenderContext,
  TemplateData,
} from "src/types";
import { TEMPLATE_VARIABLE_KEYS } from "src/types";
import type { IterableCache } from "./cache";
import { createKohlMarkers } from "./kohlMarkers";

export type TemplateToken =
  | { type: "text"; value: string }
  | { type: "var"; key: string; filters?: string[] }
  | { type: "cond"; key: string; body: TemplateToken[] };

// Single source of truth for constants
export const MAX_TEMPLATE_NESTING = 20;

// Single registry of available filters
export const TEMPLATE_FILTERS = {
  stripHTML: {
    description: "Remove HTML tags and decode entities",
    apply: (s: string): string => stripHtml(s),
  },
  truncate: {
    description: "Truncate to N characters",
    requiresArg: true,
    apply: (s: string, arg?: string): string => {
      const n = Number.isFinite(Number(arg)) ? Number(arg) : parseInt(String(arg ?? ""), 10);
      return Number.isFinite(n) && n > 0 && s.length > n ? s.slice(0, n) + "…" : s;
    },
  },
  br2nl: {
    description: "Convert <br> to newlines",
    apply: (s: string): string => s.replace(/<br\s*\/??\s*>/gi, "\n"),
  },
  quote: {
    description: "Prefix lines with > for Markdown quotes",
    apply: (s: string): string =>
      s
        .split(/\n/)
        .map((line) => (line.trim() === "" ? ">" : `> ${line}`))
        .join("\n"),
  },
  lower: {
    description: "Convert to lowercase",
    apply: (s: string): string => s.toLowerCase(),
  },
  upper: {
    description: "Convert to uppercase",
    apply: (s: string): string => s.toUpperCase(),
  },
  escape: {
    description: "Escape Markdown special characters",
    apply: escapeMarkdown,
  },
  escapeHtml: {
    description: "Escape HTML entities",
    apply: escapeHtml,
  },
  unescapeHtml: {
    description: "Unescape HTML entities",
    apply: unescapeHtml,
  },
  dateFormat: {
    description: "Format date string (e.g. {YYYY}{MM}{DD}{HH}{mm}{ss})",
    requiresArg: true,
    apply: (s: string, mask?: string): string => formatDate(s, mask),
  },
  stripNewlines: {
    description: "Replace newlines with spaces",
    apply: (s: string): string => s.replace(/\r?\n/g, " "),
  },
  singleLine: {
    description: "Collapse all whitespace to single spaces and trim",
    apply: (s: string): string => s.replace(/\s+/g, " ").trim(),
  },
} as const;

export type FilterName = keyof typeof TEMPLATE_FILTERS;

function compileFilterPipeline(filters: string[]): (s: string) => string {
  const fns = filters.map((spec) => {
    const idx = spec.indexOf(":");
    const name = (idx >= 0 ? spec.slice(0, idx) : spec).trim() as FilterName;
    const arg = idx >= 0 ? spec.slice(idx + 1).trim() : undefined;
    const filter = TEMPLATE_FILTERS[name];
    return filter ? (s: string) => filter.apply(s, arg) : (s: string) => s;
  });
  return (s: string) => fns.reduce((acc, fn) => fn(acc), s);
}

export interface TemplateValidationResult {
  isValid: boolean;
  errors: string[];
  warnings: string[];
  suggestions: string[];
}

/**
 * Every variable the engine can populate, derived from `TemplateData` at
 * compile time. Used to turn silent empty output into an actionable warning.
 */
const KNOWN_TEMPLATE_VARIABLES = new Set<string>(TEMPLATE_VARIABLE_KEYS);

function editDistance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(
        previous[j] + 1,
        current[j - 1] + 1,
        previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    previous = current;
  }
  return previous[b.length];
}

/**
 * Finds the most likely intended variable for a typo. Returns `undefined` when
 * nothing is close enough, so we do not offer misleading suggestions.
 */
function suggestTemplateVariable(name: string): string | undefined {
  const lower = name.toLowerCase();
  const caseOnly = TEMPLATE_VARIABLE_KEYS.find((key) => key.toLowerCase() === lower);
  if (caseOnly) return caseOnly;
  if (lower.length < 3) return undefined;

  let best: string | undefined;
  let bestDistance = 3; // Only suggest edits within 2 characters.
  for (const key of TEMPLATE_VARIABLE_KEYS) {
    const distance = editDistance(lower, key.toLowerCase());
    if (distance < bestDistance) {
      best = key;
      bestDistance = distance;
    }
  }
  return best;
}

export function validateTemplate(template: string): TemplateValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const suggestions: string[] = [];
  const tokens = tokenize(template);

  const vars = extractVariables(tokens);
  const hasHighlight = vars.has("highlight") || vars.has("highlightPlain");
  if (!hasHighlight) {
    errors.push("Missing required variable: {{highlight}} or {{highlightPlain}} ");
    suggestions.push("Add {{highlight}} for styled text or {{highlightPlain}} for plain text");
  }
  if (!vars.has("pageno")) {
    errors.push("Missing required variable: {{pageno}}");
    suggestions.push("Add {{pageno}} to show page numbers");
  }

  // Unknown variables are warnings, never errors: `TemplateInvalid` aborts the
  // import, and older custom templates may contain harmless leftovers.
  for (const name of [...vars].sort()) {
    if (KNOWN_TEMPLATE_VARIABLES.has(name)) continue;
    const suggestion = suggestTemplateVariable(name);
    warnings.push(
      suggestion
        ? `Unknown variable '{{${name}}}' will render as empty. Did you mean '{{${suggestion}}}'?`
        : `Unknown variable '{{${name}}}' will render as empty.`,
    );
    suggestions.push(
      suggestion
        ? `Replace '{{${name}}}' with '{{${suggestion}}}'.`
        : `Check the spelling of '{{${name}}}' against the template variable reference.`,
    );
  }

  const usedFilters = extractFilters(tokens);
  const knownFilters = new Set(Object.keys(TEMPLATE_FILTERS));
  for (const f of usedFilters) {
    if (!knownFilters.has(f)) {
      errors.push(`Unknown filter '{{ ${f} }}'`);
      // still surface as warning for less technical users
      warnings.push(`The filter '${f}' is not recognised and will be ignored.`);
    }
  }

  return {
    isValid: errors.length === 0,
    errors,
    warnings,
    suggestions,
  };
}

function normalizeKohlColor(raw?: string): string | undefined {
  if (!raw) return;
  const n = raw.trim().toLowerCase();
  if (n === "grey") return "gray";
  const PALETTE = new Set([
    "red",
    "orange",
    "yellow",
    "green",
    "olive",
    "cyan",
    "blue",
    "purple",
    "gray",
  ]);
  return PALETTE.has(n) ? n : undefined;
}

function mergeHighlightText(group: Annotation[], separators: (" " | " [...] ")[]): string {
  const styled = group.map((ann) => styleHighlight(ann.text ?? "", ann.color, ann.drawer));
  return joinBlocks(styled, separators);
}

function mergeHighlightTextPlain(group: Annotation[], separators: (" " | " [...] ")[]): string {
  const plainBlocks = group.map((ann) => {
    const raw = String(ann.text ?? "");
    const paragraphs = raw
      .split(/\r?\n\s*\r?\n/)
      .map((p) => escapeHtml(p.trim()))
      .filter(Boolean);
    return paragraphs.join("<br><br>");
  });
  return joinBlocks(plainBlocks, separators);
}

function mergeNotes(group: Annotation[]): string {
  const notes = group
    .map((g) => g.note)
    .filter((n): n is string => typeof n === "string" && n.trim() !== "");
  if (!notes.length) return "";
  return notes.join("\n---\n");
}

/**
 * Normalizes template whitespace at compile time.
 * Only removes trailing empty lines from template to prevent accumulation.
 */
function normalizeTemplateWhitespace(template: string): string {
  return template.replace(/\n+\s*$/g, "\n");
}

/**
 * Normalizes rendered output by removing leading/trailing whitespace.
 * Does NOT collapse internal newlines - preserves semantic paragraph breaks.
 */
function normalizeOutput(rendered: string): string {
  if (!rendered) return "";
  // Only remove leading/trailing whitespace - never touch internal structure
  return rendered.replace(/^\s*\n+|\n+\s*$/g, "");
}

/**
 * Renders a group of annotations using the provided compiled template function.
 *
 * @param compiledFn - The compiled template function
 * @param group - Array of annotations to render
 * @param ctx - Render context with separators and chapter info
 * @returns Rendered markdown string
 *
 * @remarks
 * **Non-deterministic Variables:**
 * - `{{time}}`: Current timestamp at render time (format: YYYY/MM/DD HH:mm:ss)
 * - `{{randomHex}}`: Random 4-character hex string, regenerated on each render
 *
 * These variables are useful for:
 * - Generating unique file names
 * - Creating unique IDs for notes
 * - Timestamping imports
 *
 * **Note:** Template previews will show different values on each render.
 */
export function renderGroup(
  compiledFn: (data: TemplateData) => string,
  group: Annotation[],
  ctx: RenderContext,
): string {
  const head = group[0];
  const color = normalizeKohlColor(head.color);
  const data: TemplateData = {
    pageno: head.pageref ?? head.pageno ?? 0,
    pageref: head.pageref,
    // Display fields parse through the STRICT KOReader parser so displayed dates always
    // agree with datetime-mode sorting: values the comparator rejects render as empty
    // instead of being interpreted by a second, engine-dependent parser (plan v3 §4).
    // Generic formatDate remains available for arbitrary strings (dateFormat filter).
    date: formatKoReaderDatetime(head.datetime),
    time: formatKoReaderDatetime(head.datetime, "{YYYY}/{MM}/{DD} {HH}:{mm}:{ss}"),
    randomHex: (() => {
      const arr = new Uint8Array(2);
      // Use crypto.getRandomValues from either browser or Node.js
      if (typeof window !== "undefined" && window.crypto) {
        window.crypto.getRandomValues(arr);
      } else if (typeof globalThis !== "undefined" && globalThis.crypto) {
        globalThis.crypto.getRandomValues(arr);
      } else {
        // Fallback for older Node.js without globalThis.crypto
        const crypto = require("node:crypto");
        const bytes = crypto.randomBytes(2);
        arr.set(bytes);
      }
      return Array.from(arr)
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
    })(),

    localeDate: formatKoReaderDatetime(head.datetime, "locale"),
    dailyNoteLink: formatKoReaderDatetime(head.datetime, "daily-note"),
    chapter: head.chapter?.trim() || "",
    isFirstInChapter: (ctx as any).isFirstInChapter ?? false,
    highlight: mergeHighlightText(group, ctx.separators ?? new Array(group.length - 1).fill(" ")),
    highlightPlain: mergeHighlightTextPlain(
      group,
      ctx.separators ?? new Array(group.length - 1).fill(" "),
    ),
    note: mergeNotes(group),
    notes: group.map((g) => g.note).filter((note): note is string => typeof note === "string"),
    color,
    drawer: head.drawer,
    khlBg: color ? `var(--khl-${color})` : undefined,
    khlFg: color ? `var(--on-khl-${color})` : undefined,
    callout: color ?? "note",
  };
  return compiledFn(data);
}

export interface RenderAnnotationsOptions {
  /** KOHL marker style. */
  commentStyle: CommentStyle;
  /** Maximum character gap for grouping successive highlights. */
  maxHighlightGap: number;
  /**
   * Highlight order WITHIN chapter sections (issue #36, plan v3 §1/§3).
   * - "page" (default): book order — historical behavior.
   * - "datetime": creation order within each chapter; chapters stay grouped as sections
   *   and are ordered by their earliest highlight. Note-wide order remains
   *   chapter-sectioned (NOT chronological across the whole note).
   */
  sortOrder?: HighlightSortOrder;
}

/**
 * Renders a full note body: buckets annotations into chapter sections, sorts each
 * section with the configured comparator, orders sections, then groups and renders.
 * Pure and side-effect free.
 */
export function renderAnnotations(
  annotations: Annotation[],
  compiledTemplate: (data: TemplateData) => string,
  options: RenderAnnotationsOptions,
): string {
  const anns = annotations ?? [];
  if (anns.length === 0) return "";

  const { commentStyle, maxHighlightGap, sortOrder = "page" } = options;
  const datetimeMode = sortOrder === "datetime";

  const grouped = new Map<string, Annotation[]>();
  for (const ann of anns) {
    const chapter = ann.chapter?.trim() || "Chapter Unknown";
    const arr = grouped.get(chapter) ?? [];
    arr.push(ann);
    grouped.set(chapter, arr);
  }

  const comparator = getAnnotationComparator(sortOrder);
  const chapters = Array.from(grouped.entries()).map(([name, list]) => {
    const sorted = [...list].sort(comparator);
    return {
      name,
      startPage: sorted[0]?.pageno ?? 0,
      // Smallest pageno in the chapter (datetime-mode tie-break; plan v3 §8.6).
      // Equal to startPage in page mode, where the pageno is the primary sort key.
      minPage: sorted.reduce((min, a) => Math.min(min, a.pageno), Number.POSITIVE_INFINITY),
      // Chapter sort key in datetime mode: earliest VALID creation datetime in the
      // chapter (+Infinity when the chapter has none — such chapters sort last), with
      // pageno/name tiebreaks applied in the comparator below (plan v3 §8.6).
      chapterTime: sorted.reduce<number>((min, a) => {
        const t = parseKoReaderDatetime(a.datetime)?.getTime();
        return t !== undefined && t < min ? t : min;
      }, Number.POSITIVE_INFINITY),
      annotations: sorted.map((a) => ({ ...a, chapter: name })),
    };
  });

  if (datetimeMode) {
    chapters.sort((a, b) => {
      if (a.chapterTime !== b.chapterTime) return a.chapterTime - b.chapterTime;
      if (a.minPage !== b.minPage) return a.minPage - b.minPage;
      return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
    });
  } else {
    chapters.sort((a, b) => a.startPage - b.startPage);
  }

  const blocks: string[] = [];
  for (const chapter of chapters) {
    if (chapter.annotations.length === 0) continue;
    const groups = groupSuccessiveHighlights(chapter.annotations, maxHighlightGap, {
      requireNonDecreasingStartPosition: datetimeMode,
    });
    let isFirst = true;
    for (const g of groups) {
      const rendered = renderGroup(compiledTemplate, g.annotations, {
        separators: g.separators,
        isFirstInChapter: isFirst,
      });

      // preserve internal paragraph breaks
      if (!rendered || rendered.trim() === "") continue;

      // Add KOHL markers if needed
      const block =
        commentStyle !== "none"
          ? `${createKohlMarkers(g.annotations, commentStyle)}\n${rendered}`
          : rendered;

      blocks.push(block);
      isFirst = false;
    }
  }

  // Only join with double newline - this creates separation between highlights
  // without touching internal paragraph structure
  return blocks.join("\n\n");
}

export function tokenize(template: string, maxDepth = MAX_TEMPLATE_NESTING): TemplateToken[] {
  const root: TemplateToken[] = [];
  type Frame = {
    key: string;
    tokens: TemplateToken[];
    parentTokens: TemplateToken[];
    parentLen: number;
    openStart: number;
    condKey?: string;
  };

  let current = root;
  const stack: Frame[] = [];
  let i = 0;

  const pushText = (s: string) => {
    if (s) current.push({ type: "text", value: s });
  };

  while (i < template.length) {
    const open = template.indexOf("{{", i);
    if (open === -1) {
      pushText(template.slice(i));
      break;
    }
    if (open > i) pushText(template.slice(i, open));

    const end = template.indexOf("}}", open + 2);
    if (end === -1) {
      pushText(template.slice(open));
      break;
    }

    const rawTag = template.slice(open + 2, end).trim();

    if (rawTag.startsWith("#")) {
      let key = rawTag.slice(1).trim();
      // Handle {{#if var}} syntax
      let expectedClose = key;
      if (key.startsWith("if ")) {
        expectedClose = "if";
        key = key.slice(3).trim();
      }

      if (!key || stack.length >= maxDepth) {
        // treat as text
        pushText(template.slice(open, end + 2));
        i = end + 2;
        continue;
      }
      // Open a new frame
      stack.push({
        key: expectedClose, // Store what we expect to close with (e.g. "if" or "note")
        tokens: [],
        parentTokens: current,
        parentLen: current.length,
        openStart: open,
        condKey: key, // Store the actual condition variable
      });
      current = stack[stack.length - 1].tokens;
      i = end + 2;
      continue;
    }

    if (rawTag.startsWith("/")) {
      const key = rawTag.slice(1).trim();
      const top = stack[stack.length - 1];
      if (top && top.key === key) {
        const frame = stack.pop()!;
        const cond: TemplateToken = {
          type: "cond",
          key: frame.condKey ?? frame.key,
          body: frame.tokens,
        };
        current = frame.parentTokens;
        current.push(cond);
      } else {
        // stray closing tag: keep literal
        pushText(template.slice(open, end + 2));
      }
      i = end + 2;
      continue;
    }

    // var
    const parts = rawTag
      .split("|")
      .map((s) => s.trim())
      .filter(Boolean);
    const name = parts.shift() ?? "";
    if (/^\w+$/.test(name)) {
      current.push({
        type: "var",
        key: name,
        filters: parts.length ? parts : undefined,
      });
    } else {
      pushText(template.slice(open, end + 2));
    }
    i = end + 2;
  }

  // Unterminated frames: convert from the first open to end back into literal text
  if (stack.length) {
    const first = stack[0];
    first.parentTokens.splice(first.parentLen);
    first.parentTokens.push({
      type: "text",
      value: template.slice(first.openStart),
    });
  }

  return root;
}

export function applyFilters(
  value: unknown,
  filters?: string[],
  options?: { cache?: IterableCache<string, (s: string) => string> },
): string {
  const s = value == null ? "" : String(value);
  if (!filters || filters.length === 0) return s;

  const key = filters.join("|");
  const cache = options?.cache;
  let pipeline = cache?.get(key);

  if (!pipeline) {
    pipeline = compileFilterPipeline(filters);
    if (cache) {
      cache.set(key, pipeline);
    }
  }
  return pipeline(s);
}

export function detectNoteQuotingStyle(template: string): "auto" | "manual" {
  const noteLines = template.split(/\r?\n/).filter((l) => l.includes("{{note}}"));
  const userHandlesQuoting = noteLines.some((l) => /^\s*>\s*/.test(l));
  return userHandlesQuoting ? "manual" : "auto";
}

export function renderNote(value: unknown, quotingStyle: "auto" | "manual" | "never"): string {
  const s = typeof value === "string" ? value : value == null ? "" : String(value);
  if (!s) return "";
  const lines = s.split("\n");
  if (quotingStyle === "never" || quotingStyle === "manual") {
    return lines.join("\n");
  }
  return lines.map((l) => `> ${l}`).join("\n");
}

export interface CompileOptions {
  cache?: IterableCache<string, (s: string) => string>;
  noteQuotingMode?: "auto" | "manual" | "never";
}

export function compile(
  templateString: string,
  options?: CompileOptions,
): (data: TemplateData) => string {
  // Pre-process template to normalize excessive whitespace at compile time
  const normalizedTemplate = normalizeTemplateWhitespace(templateString);
  const tokens = tokenize(normalizedTemplate);

  const quotingStyle =
    options?.noteQuotingMode && options.noteQuotingMode !== "auto"
      ? options.noteQuotingMode
      : detectNoteQuotingStyle(templateString);
  const cache = options?.cache;

  const renderTokens = (ts: TemplateToken[], data: TemplateData): string => {
    let out = "";
    let lastTokenWasCond = false;

    for (const t of ts) {
      if (t.type === "text") {
        // Skip empty text tokens that immediately follow conditional blocks
        // to avoid whitespace from unrendered conditionals
        if (lastTokenWasCond && t.value.trim() === "") {
          continue;
        }
        out += t.value;
        lastTokenWasCond = false;
      } else if (t.type === "var") {
        const raw =
          t.key === "note" ? renderNote((data as any).note, quotingStyle) : (data as any)[t.key];
        const filtered = applyFilters(raw, t.filters, { cache });

        // Skip empty variable output to reduce unnecessary whitespace
        if (filtered.trim() === "") {
          lastTokenWasCond = false;
          continue;
        }

        out += filtered;
        lastTokenWasCond = false;
      } else if (t.type === "cond") {
        if ((data as any)[t.key]) {
          out += renderTokens(t.body, data);
          lastTokenWasCond = true;
        } else {
          // Mark that we skipped a conditional block
          lastTokenWasCond = true;
        }
      }
    }
    return out;
  };

  return (data: TemplateData) => {
    const rendered = renderTokens(tokens, data);
    return normalizeOutput(rendered);
  };
}

export function extractVariables(tokens: TemplateToken[]): Set<string> {
  const vars = new Set<string>();
  const visit = (ts: TemplateToken[]) => {
    for (const t of ts) {
      if (t.type === "var") vars.add(t.key);
      else if (t.type === "cond") {
        vars.add(t.key);
        visit(t.body);
      }
    }
  };
  visit(tokens);
  return vars;
}

export function extractFilters(tokens: TemplateToken[]): Set<string> {
  const filters = new Set<string>();
  const visit = (ts: TemplateToken[]) => {
    for (const t of ts) {
      if (t.type === "var" && t.filters) {
        for (const f of t.filters) {
          const parts = f.split(":");
          const [name] = parts.map((x) => x.trim());
          filters.add(name);
        }
      } else if (t.type === "cond") {
        visit(t.body);
      }
    }
  };
  visit(tokens);
  return filters;
}

export function joinBlocks(blocks: string[], separators: (" " | " [...] ")[]): string {
  if (blocks.length === 0) return "";
  let out = blocks[0];
  for (let i = 1; i < blocks.length; i++) {
    const sep = separators[i - 1];
    if (sep === " ") out += ` ${blocks[i]}`;
    else {
      if (!out.endsWith("<br><br>")) out += "<br><br>";
      out += `[...]<br><br>${blocks[i]}`;
    }
  }
  return out;
}
