import { Pathing } from "../pathing";

export type BookKeyInput = {
  // allow both normalized and raw doc_props-like inputs
  title?: string | null | undefined;
  authors?: string[] | string | null | undefined;
};

function normalizeAuthors(authors: BookKeyInput["authors"]): string[] {
  if (!authors) return [];
  if (Array.isArray(authors)) return authors.filter(Boolean);
  // DocProps-style string; treat commas/newlines as separators (best-effort)
  return String(authors)
    .split(/\r?\n|,/)
    .map((a) => a.trim())
    .filter(Boolean);
}

/**
 * Known strong identifier schemes that are stable across exports/devices.
 * These can safely be used as primary keys when present.
 */
const STRONG_ID_SCHEMES = new Set(["uuid", "calibre", "isbn", "asin", "mobi-asin", "amazon"]);

/** KOReader emits the same Amazon identifier under three scheme names. */
const ASIN_ID_SCHEMES = new Set(["asin", "amazon", "mobi-asin"]);

/**
 * Known weak / source-specific identifier schemes.
 * These should not be used as primary identity across environments.
 */
const WEAK_ID_SCHEMES = new Set([
  "customid",
  // add others here if discovered (tool-specific, session-based, etc.)
]);

export interface ParsedIdentifier {
  raw: string;
  scheme: string | null;
  value: string;
  strength: "strong" | "weak" | "unknown";
}

/**
 * Parse the raw identifiers field from KOReader doc_props into structured entries.
 * Handles newline-separated values like:
 *   MOBI-ASIN:B00...
 *   AMAZON:B00...
 *   uuid:31cf...
 *   calibre:31cf...
 */
export function parseIdentifiers(raw: string | undefined | null): ParsedIdentifier[] {
  if (!raw) return [];

  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => {
      const idx = line.indexOf(":");
      if (idx === -1) {
        return {
          raw: line,
          scheme: null,
          value: line,
          strength: "unknown" as const,
        };
      }
      const scheme = line.slice(0, idx).trim().toLowerCase();
      const value = line.slice(idx + 1).trim();
      let strength: ParsedIdentifier["strength"] = "unknown";

      if (STRONG_ID_SCHEMES.has(scheme)) {
        strength = "strong";
      } else if (WEAK_ID_SCHEMES.has(scheme)) {
        strength = "weak";
      }

      return {
        raw: line,
        scheme,
        value,
        strength,
      };
    });
}

/**
 * Helper to determine if an authors string is clearly URL-like, which should not be
 * treated as a strong identity signal.
 */
export function isUrlLikeAuthor(authors: BookKeyInput["authors"]): boolean {
  const normalized = normalizeAuthors(authors);
  if (normalized.length === 0) return false;
  const combined = normalized.join(" ").trim().toLowerCase();
  return combined.startsWith("http://") || combined.startsWith("https://");
}

/**
 * Builds a normalized book key from either normalized metadata or raw doc props.
 * This creates a stable textual identifier for deduplication and indexing.
 *
 * Handles both array and comma/newline-separated author formats, and normalizes
 * both title and authors to create a consistent key for matching and deduplication.
 */
export function buildBookKey(input: BookKeyInput): string {
  const authors = normalizeAuthors(input.authors);
  const title = input.title ?? "";

  const titleSlug = Pathing.toMatchKey(title);

  let authorsSlug = "";
  if (!isUrlLikeAuthor(authors)) {
    const authorsText = authors.join(" ");
    authorsSlug = Pathing.toMatchKey(authorsText);
  }

  return `${authorsSlug}::${titleSlug}`;
}

/**
 * Select the best strong identifiers (if any) from normalized metadata.
 * Callers can use these to join with KOReader stats DB or their own index.
 */
/**
 * Select the best strong identifiers (if any) from a doc_props-like object.
 *
 * Note: `DocProps` does not currently declare an `identifiers` field in its type,
 * but KOReader provides it in practice. We therefore accept any object with an
 * optional `identifiers` string and read it dynamically.
 */
export function getStrongIdentifiers(input: unknown): ParsedIdentifier[] {
  const identifiers = (input as any)?.identifiers as string | string[] | null | undefined;

  const raw = Array.isArray(identifiers)
    ? identifiers.join("\n")
    : (identifiers as string | null | undefined);

  return parseIdentifiers(raw).filter((id) => id.strength === "strong" && !!id.value);
}

/**
 * Normalized strong identifier, ready for index storage and lookup.
 */
export interface NormalizedIdentifier {
  scheme: string;
  value: string;
}

/** ISBN-10 → ISBN-13 (978 prefix + recomputed EAN check digit). */
function isbn10to13(isbn10: string): string | null {
  if (!/^\d{9}[\dX]$/.test(isbn10)) return null;
  // Only convert check-digit-valid ISBN-10s: a malformed value must not
  // fabricate a plausible-looking ISBN-13 (mod-11 weighted checksum).
  let checksum = 0;
  for (let i = 0; i < 10; i++) {
    const d = isbn10[i] === "X" ? 10 : Number(isbn10[i]);
    checksum += d * (10 - i);
  }
  if (checksum % 11 !== 0) return null;
  const core = `978${isbn10.slice(0, 9)}`;
  let sum = 0;
  for (let i = 0; i < 12; i++) {
    sum += Number(core[i]) * (i % 2 === 0 ? 1 : 3);
  }
  const check = (10 - (sum % 10)) % 10;
  return `${core}${check}`;
}

/**
 * Validity gate for normalized ISBN values: Bookland-prefixed (978/979)
 * EAN-13 with a valid mod-10 checksum, or ISBN-10 with a valid mod-11
 * checksum. The prefix requirement subsumes all-zero placeholders;
 * checksum failures are typically typos. Neither is a trustworthy identity.
 */
function isValidIsbn(value: string): boolean {
  if (/^97[89]\d{10}$/.test(value)) {
    let sum = 0;
    for (let i = 0; i < 13; i++) {
      sum += Number(value[i]) * (i % 2 === 0 ? 1 : 3);
    }
    return sum % 10 === 0;
  }
  if (/^\d{9}[\dX]$/.test(value)) {
    let sum = 0;
    for (let i = 0; i < 10; i++) {
      sum += (value[i] === "X" ? 10 : Number(value[i])) * (10 - i);
    }
    return sum % 11 === 0;
  }
  return false;
}

/**
 * Canonicalize an identifier value for cross-device / cross-export matching.
 *
 * String canonicalization ONLY — this does not enforce checksum/prefix
 * validity. Callers that need the strong-identity policy must use
 * `getNormalizedStrongIdentifiers()`, which rejects invalid ISBNs.
 *
 * - isbn: strip hyphens/spaces, uppercase; a check-digit-valid ISBN-10 is
 *   converted to ISBN-13 so both forms of the same book resolve to one identity.
 * - uuid: strip any `urn:uuid:` prefix, lowercase, hyphens stripped.
 * - asin / mobi-asin / amazon: uppercase.
 * - other schemes: trimmed, lowercased.
 */
export function normalizeIdentifierValue(scheme: string, value: string): string {
  const trimmed = value.trim();
  switch (scheme.toLowerCase()) {
    case "isbn": {
      const cleaned = trimmed.replace(/[\s-]/g, "").toUpperCase();
      return isbn10to13(cleaned) ?? cleaned;
    }
    case "uuid":
      return trimmed
        .replace(/^(?:urn:)?uuid:/i, "")
        .replace(/[\s-]/g, "")
        .toLowerCase();
    case "asin":
    case "mobi-asin":
    case "amazon":
      return trimmed.replace(/\s+/g, "").toUpperCase();
    default:
      return trimmed.toLowerCase();
  }
}

/**
 * Strong identifiers from a doc_props-like object, normalized and deduped.
 * This is the form persisted in the index and used for duplicate lookup
 * (plan A7: strong-identifier matching).
 */
export function getNormalizedStrongIdentifiers(input: unknown): NormalizedIdentifier[] {
  const seen = new Set<string>();
  const out: NormalizedIdentifier[] = [];
  for (const id of getStrongIdentifiers(input)) {
    if (!id.scheme) continue;
    // Canonicalize ASIN / AMAZON / MOBI-ASIN to one scheme so the same value
    // is stored and looked up once, not twice under alias schemes.
    const scheme = ASIN_ID_SCHEMES.has(id.scheme) ? "asin" : id.scheme;
    const value = normalizeIdentifierValue(scheme, id.value);
    if (!value) continue;
    // Symmetric ISBN policy: only checksum-valid ISBN-10/13 values are strong
    // identities. Valid ISBN-10s arrive here already converted to ISBN-13.
    if (scheme === "isbn" && !isValidIsbn(value)) continue;
    const key = `${scheme}:${value}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ scheme, value });
  }
  return out;
}

/**
 * Decide whether an md5 from KOReader stats DB can be treated as unique key.
 *
 * Callers should provide occurrenceCount from a precomputed:
 *   SELECT md5, COUNT(*) FROM book GROUP BY md5
 *
 * If occurrenceCount === 1, it's safe to use as a strong identity signal.
 */
export function isUniqueMd5(
  md5: string | null | undefined,
  occurrenceCount: number | null | undefined,
): boolean {
  if (!md5) return false;
  if (occurrenceCount == null) return false;
  return occurrenceCount === 1;
}
