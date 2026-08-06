import { KOHL_UID_KEY } from "src/constants";

/**
 * Canonical UUID v4 pattern. UIDs are stored/used lowercased; the regex is
 * deliberately lowercase-only so that normalization and validation agree.
 */
const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/**
 * Normalize a raw UID value into canonical form: trimmed, lowercased, and
 * validated as an RFC 4122 v4 UUID. Returns `undefined` for anything that is
 * not a well-formed v4 UUID.
 *
 * Canonicalization matters because raw frontmatter values may carry
 * surrounding whitespace or uppercase hex. Using the raw value as a snapshot
 * filename or a KeyedQueue key would produce distinct artifacts for the same
 * logical UID (e.g. on case-sensitive filesystems). Every read path should
 * funnel through this function.
 */
export function normalizeUid(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  const normalized = value.trim().toLowerCase();
  return UUID_V4_RE.test(normalized) ? normalized : undefined;
}

/**
 * RFC4122 v4 UUID shape validation. The input is normalized internally, so
 * surrounding whitespace and uppercase hex are accepted.
 */
export function validateUid(s: unknown): s is string {
  return normalizeUid(s) !== undefined;
}

/**
 * Get random bytes using crypto.getRandomValues.
 * @param len Number of bytes to generate
 * @returns Uint8Array of random bytes
 */
function getRandomBytes(len: number): Uint8Array {
  const a = new Uint8Array(len);
  crypto.getRandomValues(a);
  return a;
}

/**
 * Generate a UUID v4 using cryptographic randomness.
 */
export function generateUid(): string {
  const bytes = getRandomBytes(16);
  // Per RFC 4122 §4.4
  bytes[6] = (bytes[6] & 0x0f) | 0x40; // version 4
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // variant 10

  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(
    16,
    20,
  )}-${hex.slice(20)}`;
}

/**
 * Read the canonical UID from a frontmatter-like object (exact KOHL_UID_KEY).
 * Returns the normalized (trimmed, lowercased) value, or undefined.
 */
export function extractUidFromFrontmatter(
  fm: Record<string, unknown> | undefined | null,
): string | undefined {
  if (!fm || typeof fm !== "object") return;
  return normalizeUid(fm[KOHL_UID_KEY]);
}

/**
 * Purely returns a new object with `kohl-uid` set to `newUid`.
 * Overwrites any existing value; leaves all other keys intact.
 */
export function updateUidFrontmatter<T extends Record<string, unknown>>(fm: T, newUid: string): T {
  const out = { ...(fm as Record<string, unknown>) };
  out[KOHL_UID_KEY] = newUid;
  return out as T;
}
