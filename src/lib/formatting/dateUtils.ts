import { SimpleCache } from "src/lib/cache";
import { err, ok, type Result } from "src/lib/core/result";
import type { ParseFailure } from "../errors/types";

const MASK_CACHE = new SimpleCache<string, (d: Date) => string>(64);

/** Clears the internal date-mask formatter cache. Safe to call in tests. */
export function clearMaskCache(): void {
  MASK_CACHE.clear();
}

function compileMask(mask: string): (date: Date) => string {
  const values = (date: Date) => ({
    YYYY: String(date.getFullYear()),
    MM: String(date.getMonth() + 1).padStart(2, "0"),
    DD: String(date.getDate()).padStart(2, "0"),
    HH: String(date.getHours()).padStart(2, "0"),
    mm: String(date.getMinutes()).padStart(2, "0"),
    ss: String(date.getSeconds()).padStart(2, "0"),
  });

  return (date) => {
    const v = values(date);
    // 1. Strict braced tokens
    let output = mask.replace(
      /\{(\w+)\}/g,
      (_, token) => v[token as keyof typeof v] ?? `{${token}}`,
    );
    // 2. Loose bare tokens (process longest first to avoid partial matches)
    output = output
      .replace(/YYYY/g, v.YYYY)
      .replace(/MM/g, v.MM)
      .replace(/DD/g, v.DD)
      .replace(/HH/g, v.HH)
      .replace(/mm/g, v.mm)
      .replace(/ss/g, v.ss);
    return output;
  };
}

function isValidCustomFormat(format: string): boolean {
  for (const match of format.matchAll(/\{([^}]+)\}/g)) {
    const token = match[1];
    if (!["YYYY", "MM", "DD", "HH", "mm", "ss"].includes(token)) return false;
  }
  return true;
}

/**
 * A centralized, safe date formatter using toLocaleDateString.
 * @param date The Date object to format.
 * @param locale The locale string (e.g., "en-US") or undefined for system locale.
 * @returns Result with formatted date string, or a DateParseError on error.
 */
function toLocaleDateSafe(date: Date, locale: string | undefined): Result<string, ParseFailure> {
  try {
    if (Number.isNaN(date.getTime())) {
      return err({ kind: "DateParseError", input: String(date) });
    }
    const s = date.toLocaleDateString(locale, {
      year: "numeric",
      month: "short",
      day: "numeric",
    });
    return ok(s);
  } catch {
    return err({ kind: "DateParseError", input: String(date) });
  }
}

/**
 * Strictly parses the two KOReader datetime formats (plan v3 §4, issue #36):
 * - Native:   "YYYY-MM-DD HH:MM:SS" (optionally ".sss") → constructed as LOCAL time,
 *             matching KOReader's naive `os.date` output.
 * - ISO 8601: "YYYY-MM-DDTHH:MM:SS" (optionally ".sss" and a zone: "Z" or "±HH:MM")
 *             → parsed component-by-component with an explicit UTC round-trip, offset
 *             subtracted manually.
 * Anything else — including invalid calendar values like "2024-02-31", which JS would
 * silently normalize to March 2 — returns null. Callers must treat null as "unknown"
 * (comparators: +Infinity so invalid sorts last; display: empty string).
 *
 * @param s - Raw datetime string from KOReader metadata or a KOHL marker
 * @returns A Date, or null when missing/malformed/invalid-calendar
 */
export function parseKoReaderDatetime(s: string | undefined): Date | null {
  if (!s) return null;
  const raw = s.trim();
  if (raw === "") return null;

  // 1) Native form: "YYYY-MM-DD HH:MM:SS(.sss)?" — local time.
  const native = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?$/.exec(raw);
  if (native) {
    const [, y, mo, d, h, mi, sec, frac] = native;
    const year = Number(y);
    const month = Number(mo);
    const day = Number(d);
    const hour = Number(h);
    const minute = Number(mi);
    const second = Number(sec);
    const ms = frac ? Number(frac.padEnd(3, "0")) : 0;
    // Cheap range pre-check (round-trip below catches the rest, e.g. Feb 31).
    if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
      return null;
    }
    const date = new Date(year, month - 1, day, hour, minute, second, ms);
    // Calendar round-trip: reject values JS normalized (2024-02-31 → March 2).
    if (
      date.getFullYear() !== year ||
      date.getMonth() !== month - 1 ||
      date.getDate() !== day ||
      date.getHours() !== hour ||
      date.getMinutes() !== minute ||
      date.getSeconds() !== second ||
      date.getMilliseconds() !== ms
    ) {
      return null;
    }
    return date;
  }

  // 2) ISO 8601 with date AND time and a zone ("Z" or "±HH:MM" / "±HHMM").
  // Parsed component-by-component with an explicit UTC round-trip: Date.parse alone
  // would silently normalize invalid calendar values (2024-04-31 → May 1).
  const iso =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(?:Z|([+-])(\d{2}):?(\d{2}))$/.exec(
      raw,
    );
  if (iso) {
    const [, y, mo, d, h, mi, sec, frac, offSign, offH, offM] = iso;
    const year = Number(y);
    const month = Number(mo);
    const day = Number(d);
    const hour = Number(h);
    const minute = Number(mi);
    const second = Number(sec);
    const ms = frac ? Number(frac.padEnd(3, "0")) : 0;
    if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
      return null;
    }
    let offsetMs = 0;
    if (offSign) {
      const oh = Number(offH);
      const om = Number(offM);
      if (oh > 23 || om > 59) return null;
      offsetMs = (oh * 60 + om) * 60_000 * (offSign === "-" ? -1 : 1);
    }
    const asUtc = new Date(Date.UTC(year, month - 1, day, hour, minute, second, ms));
    if (
      asUtc.getUTCFullYear() !== year ||
      asUtc.getUTCMonth() !== month - 1 ||
      asUtc.getUTCDate() !== day ||
      asUtc.getUTCHours() !== hour ||
      asUtc.getUTCMinutes() !== minute ||
      asUtc.getUTCSeconds() !== second ||
      asUtc.getUTCMilliseconds() !== ms
    ) {
      return null;
    }
    return new Date(asUtc.getTime() - offsetMs);
  }

  // 3) Not a recognized KOReader format — strict rejection.
  return null;
}

/**
 * Formats a KOReader datetime string using the generic mask formatter, but only after
 * strict parsing succeeds (plan v3 §4). Guarantees that displayed annotation dates and
 * datetime-mode sorting agree: values the comparator rejects render as empty instead of
 * being interpreted by a different (engine-dependent) parser.
 * Generic `formatDate` remains available for arbitrary strings (e.g. the dateFormat
 * template filter) and is intentionally untouched.
 *
 * @param value - Raw KOReader datetime string
 * @param format - Optional mask (see formatDate)
 * @returns Formatted date, or "" when the value is not a valid KOReader datetime
 */
export function formatKoReaderDatetime(
  value: string | undefined,
  format?: "locale" | "daily-note" | string,
): string {
  const parsed = parseKoReaderDatetime(value);
  return parsed ? formatDate(parsed, format) : "";
}

function _coerceToDate(input: string | number | Date): Date {
  if (input instanceof Date) return input;
  if (typeof input === "number") return new Date(input);
  // Prefer the strict KOReader parser for recognized formats: the native
  // "YYYY-MM-DD HH:MM:SS" form is implementation-defined under `new Date` and returns
  // Invalid Date on WebKit/iOS. Unrecognized strings keep legacy `new Date` behavior
  // so the generic `formatDate`/`dateFormat` filter contract is unchanged (plan v3 §4).
  return parseKoReaderDatetime(input) ?? new Date(input);
}

interface DateFormatOutcome {
  value: string;
  error?: ParseFailure;
}

function formatDateCore(
  dateInput: string | number | Date,
  format?: "locale" | "daily-note" | string,
): DateFormatOutcome {
  const date = _coerceToDate(dateInput);
  if (Number.isNaN(date.getTime())) {
    return {
      value: "",
      error: { kind: "DateParseError", input: String(dateInput) },
    };
  }

  if (!format) {
    const r = toLocaleDateSafe(date, "en-US");
    return r.ok ? { value: r.value } : { value: "", error: r.error };
  }

  if (format === "locale") {
    const r = toLocaleDateSafe(date, undefined);
    return r.ok ? { value: r.value } : { value: "", error: r.error };
  }

  if (format === "daily-note") {
    const y = String(date.getFullYear());
    const m = String(date.getMonth() + 1).padStart(2, "0");
    const d = String(date.getDate()).padStart(2, "0");
    return { value: `[[${y}-${m}-${d}]]` };
  }

  if (!isValidCustomFormat(format)) {
    return { value: "", error: { kind: "DateParseError", input: format } };
  }

  let fn = MASK_CACHE.get(format);
  if (!fn) {
    fn = compileMask(format);
    MASK_CACHE.set(format, fn);
  }
  return { value: fn(date) };
}

/** Primary date formatter. */
export function formatDate(
  dateInput: string | number | Date,
  format?: "locale" | "daily-note" | string,
): string {
  return formatDateCore(dateInput, format).value;
}

/** Pure variant that returns a Result for callers that want structured errors. */
export function formatDateResult(
  dateInput: string | number | Date,
  format?: "locale" | "daily-note" | string,
): Result<string, ParseFailure> {
  const { value, error } = formatDateCore(dateInput, format);
  return error ? err(error) : ok(value);
}

/** Returns current date (or provided date) in local YYYY-MM-DD format. */
export function formatDateForDailyNote(date: Date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/** Filesystem-safe UTC timestamp derived from ISO-8601. */
export function formatDateForTimestamp(date: Date = new Date()): string {
  return date.toISOString().replace(/[:.]/g, "-");
}

/**
 * Formats a Unix timestamp to readable date.
 * @param timestamp - Unix timestamp (seconds since epoch)
 * @returns Formatted date like "Jan 1, 2025"
 */
export function formatUnixTimestamp(timestamp: number): string {
  const r = toLocaleDateSafe(new Date(timestamp * 1000), "en-US");
  return r.ok ? r.value : "";
}

export function formatDurationHms(totalSeconds: number): string {
  const sec = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(sec / 3600);
  const minutes = Math.floor((sec % 3600) / 60);
  const seconds = sec % 60;

  const parts: string[] = [];
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0) parts.push(`${minutes}m`);
  if (seconds > 0 || parts.length === 0) parts.push(`${seconds}s`);
  return parts.join(" ");
}

export function formatShortDuration(totalSeconds: number): string {
  const sec = Math.max(0, Math.floor(totalSeconds));
  if (sec < 60) return `${sec}s`;

  const minutes = Math.floor(sec / 60);
  const seconds = sec % 60;
  if (seconds === 0) return `${minutes}m`;
  return `${minutes}m ${seconds}s`;
}
