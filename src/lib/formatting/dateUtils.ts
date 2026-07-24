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

function _coerceToDate(input: string | number | Date): Date {
  if (input instanceof Date) return input;
  if (typeof input === "number") return new Date(input);
  return new Date(input);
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
    return { value: "", error: { kind: "DateParseError", input: String(dateInput) } };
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
