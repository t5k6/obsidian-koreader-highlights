/**
 * The toggleable fields shown in the "Manage Frontmatter Fields" modal.
 *
 * This intentionally lists ALL output-capable canonical fields (including
 * `title`, `authors` and `tags`) so that disabling any of them in `data.json`
 * is represented in the modal and never silently discarded on Save. Kept in
 * sync with `fieldMapping.CANONICAL_TO_FRIENDLY`; a test enforces drift.
 *
 * Note: `sessionCount` and `identifiers` are internal-only and never emitted to
 * frontmatter, so they are omitted here (there is nothing to disable).
 */
export interface FieldOption {
  id: string;
  name: string;
}

export const FIELD_OPTIONS: FieldOption[] = [
  { id: "title", name: "Title" },
  { id: "authors", name: "Author(s)" },
  { id: "description", name: "Description" },
  { id: "keywords", name: "Keywords" },
  { id: "tags", name: "Tags" },
  { id: "series", name: "Series" },
  { id: "language", name: "Language" },
  { id: "pages", name: "Page Count" },
  { id: "rating", name: "Rating (Stars)" },
  { id: "lastRead", name: "Last Read Date" },
  { id: "firstRead", name: "First Read Date" },
  { id: "readTime", name: "Read Time" },
  { id: "progress", name: "Reading Progress (%)" },
  { id: "readingStatus", name: "Reading Status" },
  { id: "readingStreak", name: "Reading Streak" },
  { id: "averageTimePerPage", name: "Avg. Time Per Page" },
  { id: "avgSessionDuration", name: "Avg. Session Duration" },
  { id: "highlightCount", name: "Highlight Count" },
  { id: "noteCount", name: "Note Count" },
];
