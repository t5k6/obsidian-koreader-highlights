/**
 * Field key mappings for consistent field naming between internal canonical keys
 * and user-facing friendly display keys.
 */
export const CANONICAL_TO_FRIENDLY: Record<string, string> = {
  title: "Title",
  authors: "Author(s)",
  description: "Description",
  keywords: "Keywords",
  tags: "Tags",
  series: "Series",
  language: "Language",
  pages: "Page Count",
  highlightCount: "Highlight Count",
  noteCount: "Note Count",
  lastRead: "Last Read Date",
  firstRead: "First Read Date",
  readTime: "Read Time",
  progress: "Reading Progress",
  readingStatus: "Status",
  averageTimePerPage: "Avg. Time Per Page",
  rating: "Rating",
  sessionCount: "Session Count",
  readingStreak: "Reading Streak",
  avgSessionDuration: "Avg. Session Duration",
};

export const FRIENDLY_TO_CANONICAL: Record<string, string> = Object.fromEntries(
  Object.entries(CANONICAL_TO_FRIENDLY).map(([canon, friend]) => [friend.toLowerCase(), canon]),
);

const CANONICAL_KEYS_BY_LOWER = Object.fromEntries(
  Object.keys(CANONICAL_TO_FRIENDLY).map((k) => [k.toLowerCase(), k]),
);

export function normalizeFieldKey(key: string): string {
  return FRIENDLY_TO_CANONICAL[key.toLowerCase()] ?? key;
}

/**
 * Case-insensitive, friendly-or-canonical → canonical key.
 *
 * This is the single canonicalisation boundary for field keys used in
 * `disabledFields` (and any other user-supplied key list). Inputs may be:
 *   - a canonical key in any case  (e.g. "readingstatus" → "readingStatus")
 *   - a friendly display name      (e.g. "Status" → "readingStatus")
 * Unknown keys pass through trimmed so custom/unknown fields survive untouched.
 */
export function canonicalFieldKey(key: string): string {
  const trimmed = key.trim();
  const lower = trimmed.toLowerCase();
  const viaFriendly = FRIENDLY_TO_CANONICAL[lower];
  if (viaFriendly) return viaFriendly;
  return CANONICAL_KEYS_BY_LOWER[lower] ?? trimmed;
}

export function toFriendlyFieldKey(key: string): string {
  return CANONICAL_TO_FRIENDLY[key] ?? key;
}

/**
 * Key ordering for consistent YAML output.
 */
export const DISPLAY_KEY_ORDER: (keyof import("src/types").FrontmatterData)[] = [
  "title",
  "authors",
  "description",
  "keywords",
  "tags",
  "series",
  "language",
  "pages",
  "rating",
  "readingStatus",
  "progress",
  "readingStreak",
  "firstRead",
  "lastRead",
  "readTime",
  "averageTimePerPage",
  "avgSessionDuration",
  "highlightCount",
  "noteCount",
  "sessionCount",
];
