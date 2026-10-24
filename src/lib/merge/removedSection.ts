import { ANY_KOHL_MARKER_PATTERN_SRC } from "../kohlMarkers";

/**
 * A "Removed in KOReader" section carries highlight blocks that disappeared from
 * the KOReader export but still existed in the vault note.
 *
 * Why this exists (issue #24): the 3-way merge is a plain diff3, so a highlight
 * that the user removed in KOReader is a *clean deletion* — the note is
 * unchanged locally, so diff3 drops the block with no conflict and no prompt.
 * Any note or annotation attached to that block is lost.
 *
 * The section is deliberately kept outside the diff3 input:
 *
 * 1. `extractRemovedSection` strips it before merging, so it never takes part
 *    in the 3-way comparison.
 * 2. It is carried forward verbatim, so a second identical import does not
 *    re-add (or lose) anything.
 * 3. It is excluded from annotation classification (`stripRemovedSections`),
 *    so a preserved block does not make every future import look "changed".
 * 4. Deleting the section is the user's opt-out: once it is gone from the note
 *    body it is never resurrected.
 */

export const REMOVED_SECTION_START = "<!-- KOHL REMOVED START -->";
export const REMOVED_SECTION_END = "<!-- KOHL REMOVED END -->";
export const REMOVED_CHUNK_MARKER = "<!-- KOHL REMOVED CHUNK -->";
/**
 * Stand-in line used while diff3 runs. The preserved content is hidden behind a
 * single stable line so a highlight re-added in KOReader is treated as an
 * addition instead of colliding with the preserved copy.
 */
export const REMOVED_SECTION_PLACEHOLDER = "<!-- KOHL REMOVED PLACEHOLDER -->";

const SECTION_REGEX = new RegExp(
  `${escapeRegex(REMOVED_SECTION_START)}[\\s\\S]*?${escapeRegex(REMOVED_SECTION_END)}`,
  "g",
);

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Returns every annotation id carried by KOHL markers in `text`.
 * Malformed markers are ignored; they are treated as opaque text elsewhere.
 */
export function collectMarkerIds(text: string): Set<string> {
  const ids = new Set<string>();
  const regex = new RegExp(ANY_KOHL_MARKER_PATTERN_SRC, "g");
  let match = regex.exec(text);
  while (match !== null) {
    try {
      const parsed = JSON.parse(match[1]) as { id?: unknown };
      if (typeof parsed.id === "string" && parsed.id) ids.add(parsed.id);
    } catch {
      // Ignore malformed markers.
    }
    match = regex.exec(text);
  }
  return ids;
}

/**
 * Splits a note body into the mergeable body and the chunks currently held in
 * "Removed in KOReader" sections.
 */
export function extractRemovedSection(body: string): { body: string; chunks: string[] } {
  const sections = body.match(SECTION_REGEX) ?? [];
  if (sections.length === 0) return { body, chunks: [] };

  const chunks: string[] = [];
  for (const section of sections) {
    const inner = section.slice(
      REMOVED_SECTION_START.length,
      section.length - REMOVED_SECTION_END.length,
    );
    // The part before the first chunk marker is the header callout.
    for (const part of inner.split(REMOVED_CHUNK_MARKER).slice(1)) {
      const chunk = part.trim();
      if (chunk) chunks.push(chunk);
    }
  }

  const stripped = body
    .replace(SECTION_REGEX, "")
    .replace(/\n{3,}/g, "\n\n")
    .trimEnd();

  return { body: stripped, chunks };
}

/** Removes every "Removed in KOReader" section. Used before classification. */
export function stripRemovedSections(body: string): string {
  return extractRemovedSection(body).body;
}

/**
 * The body handed to diff3: preserved content is replaced by one stable
 * placeholder line so it neither fights with the incoming body nor hides a
 * highlight that KOReader re-added.
 */
export function toMergeBody(body: string): string {
  const { body: stripped, chunks } = extractRemovedSection(body);
  if (chunks.length === 0) return stripped;
  return `${stripped.trimEnd()}\n\n${REMOVED_SECTION_PLACEHOLDER}`;
}

/** Removes the merge placeholder from a body or a diff chunk. */
export function stripRemovedPlaceholder(text: string): string {
  return text
    .replace(new RegExp(`\\n*${escapeRegex(REMOVED_SECTION_PLACEHOLDER)}\\n*`, "g"), "\n")
    .trim();
}

/** Builds one section from `chunks`. Returns "" when there is nothing to keep. */
export function buildRemovedSection(chunks: string[]): string {
  const cleaned = chunks.map((chunk) => chunk.trim()).filter(Boolean);
  if (cleaned.length === 0) return "";

  return [
    REMOVED_SECTION_START,
    "> [!warning]- Removed in KOReader",
    "> These highlights are no longer in your KOReader export. They are kept here so nothing is lost; delete this section if you no longer need them.",
    ...cleaned.map((chunk) => `${REMOVED_CHUNK_MARKER}\n${chunk}`),
    REMOVED_SECTION_END,
  ].join("\n");
}

/** Appends the section to `body`, or returns `body` unchanged when empty. */
export function joinWithRemovedSection(body: string, chunks: string[]): string {
  const section = buildRemovedSection(chunks);
  if (!section) return body;
  const trimmed = body.trimEnd();
  return trimmed ? `${trimmed}\n\n${section}` : section;
}

/**
 * Keeps only the carried chunks that still represent something absent from the
 * incoming export. If a highlight is re-added in KOReader, its preserved copy
 * would otherwise linger as a duplicate.
 */
export function filterCarriedChunks(chunks: string[], incomingIds: Set<string>): string[] {
  return chunks.filter((chunk) => {
    const ids = collectMarkerIds(chunk);
    if (ids.size === 0) return true;
    for (const id of ids) {
      if (!incomingIds.has(id)) return true;
    }
    return false;
  });
}
