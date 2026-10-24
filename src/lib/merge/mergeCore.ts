import { diffPatch } from "node-diff3";
import { err, ok, type Result } from "src/lib/core/result";
import type { DuplicateMatch, KoreaderHighlightImporterSettings } from "src/types";
import { formatConflictRegions, performDiff3 } from "./diffCore";

type Patch = {
  buffer1: { offset: number; length: number; chunk: unknown[] };
  buffer2: { offset: number; length: number; chunk: unknown[] };
};

export type MergeStrategy = "auto-merge" | "prompt-user" | "direct-replace" | "direct-merge";

export interface MergeContext {
  analysis: DuplicateMatch;
  settings: Pick<KoreaderHighlightImporterSettings, "autoMergeOnAddition">;
  isUpdateOnly: boolean;
  canMergeSafely: boolean;
}

export function determineMergeStrategy(ctx: MergeContext): MergeStrategy {
  const { settings, isUpdateOnly, canMergeSafely } = ctx;

  if (settings.autoMergeOnAddition && isUpdateOnly && canMergeSafely) {
    return "auto-merge";
  }

  // Add other pure decision logic here
  return "prompt-user";
}

export function createMergeContext(
  analysis: DuplicateMatch,
  settings: Pick<KoreaderHighlightImporterSettings, "autoMergeOnAddition">,
): MergeContext {
  return {
    analysis,
    settings,
    isUpdateOnly: analysis.matchType === "updated" && analysis.modifiedHighlights === 0,
    canMergeSafely: analysis.canMergeSafely,
  };
}

export function buildPromptMessage(
  analysis: DuplicateMatch,
  highlightsFolder?: string,
): Result<string, Error> {
  try {
    let promptMessage = "Duplicate detected – choose an action";

    if (analysis.matchType === "exact") {
      const folderPrefix =
        highlightsFolder && highlightsFolder.endsWith("/")
          ? highlightsFolder
          : `${highlightsFolder || ""}/`;
      const inHighlights = analysis.file.path.startsWith(folderPrefix);
      if (!inHighlights && highlightsFolder) {
        promptMessage =
          `An existing note for this book already exists at "${analysis.file.path}", which is outside your current Highlights folder ("${highlightsFolder}").\n\n` +
          "Choose how to proceed:\n" +
          "• Keep Both: create a new note in your Highlights folder and keep the existing note where it is.\n" +
          "• Replace: overwrite the existing note in its current location with newly imported content.\n" +
          "• Skip: take no action for this book right now.";
      }
    }

    return ok(promptMessage);
  } catch (e) {
    return err(e as Error);
  }
}

/**
 * Pure 3-way text merge.
 * @param baseBody The content of the common ancestor (snapshot).
 * @param currentBody The content currently in the vault (local).
 * @param incomingBody The new content from KOReader (remote).
 */
export function mergeNoteBodies(
  baseBody: string,
  currentBody: string,
  incomingBody: string,
): { mergedBody: string; hasConflict: boolean } {
  const regions = performDiff3(currentBody, baseBody, incomingBody);
  const result = formatConflictRegions(regions);

  // Safety Heuristic: Force conflict if incoming is empty but local is not,
  // preventing silent data loss if parsing failed silently upstream.
  // The old guard also required `currentBody.length > baseBody.length`, but
  // that only caught edits; unedited notes with a failed import would still
  // collapse silently. This broader check always forces review when incoming
  // is empty and the current note has content.
  if (!result.hasConflict && incomingBody.trim() === "" && currentBody.trim() !== "") {
    // Synthesize a full-file conflict to force user review
    const globalConflict = [
      {
        conflict: {
          a: currentBody.split("\n"),
          aIndex: 0,
          b: [],
          bIndex: 0,
          o: baseBody.split("\n"),
          oIndex: 0,
        },
      },
    ];
    const safetyResult = formatConflictRegions(globalConflict);
    return { mergedBody: safetyResult.mergedBody, hasConflict: true };
  }

  return result;
}

/**
 * Returns the `baseBody` chunks that `incomingBody` deleted outright.
 *
 * A replacement (both sides non-empty for the same range) is not a deletion and
 * is left to the 3-way merge, which surfaces it as a conflict when the local
 * side changed too. An empty incoming body is handled by the safety heuristic
 * above and is never treated as a bulk deletion.
 */
export function findUpstreamDeletions(baseBody: string, incomingBody: string): string[] {
  if (!baseBody || incomingBody.trim() === "") return [];

  const patches = diffPatch(baseBody.split("\n"), incomingBody.split("\n")) as Patch[];
  return patches
    .filter((patch) => patch.buffer1.length > 0 && patch.buffer2.length === 0)
    .map((patch) => patch.buffer1.chunk.join("\n"))
    .filter((chunk) => chunk.trim() !== "");
}
