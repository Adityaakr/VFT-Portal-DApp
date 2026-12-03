/**
 * The single sanitizer for chain-sourced strings. Token metadata, fail reasons and the raw
 * event JSON are attacker-controlled: Postgres rejects a NUL byte in a text value (which would
 * roll the batch back and crash-loop the processor on that block), control characters and bidi
 * overrides spoof what the UI shows, and nothing on chain bounds the length we store.
 * Every such string goes through here before it reaches an entity.
 */

export const MAX_NAME_LENGTH = 64;
export const MAX_SYMBOL_LENGTH = 16;
export const MAX_DESCRIPTION_LENGTH = 500;
export const MAX_URL_LENGTH = 256;
export const MAX_REASON_LENGTH = 500;
export const MAX_RAW_JSON_LENGTH = 16 * 1024;

export const TRUNCATION_MARKER = "…";

// C0 controls (NUL, tab and line breaks included), DEL, C1 controls, bidi embeddings and
// overrides (U+202A–U+202E) and bidi isolates (U+2066–U+2069).
const FORBIDDEN = /[\u0000-\u001F\u007F-\u009F‪-‮⁦-⁩]/g;
// Tab and line breaks, the only controls that separate words.
const BREAKS = /[\t\n\u000B\f\r\u0085]+/g;
// A surrogate without its pair is not valid UTF-8 once encoded.
const LONE_SURROGATE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

type CleanOptions = {
  /** Turn tabs and line breaks into one space instead of dropping them (multi-line text). */
  keepBreaksAsSpaces?: boolean;
  /** Appended, inside the cap, when the text was cut. */
  marker?: string;
};

/** Removes every forbidden character. Never throws, whatever the input is. */
export function stripForbidden(value: string, keepBreaksAsSpaces = false): string {
  const text = keepBreaksAsSpaces ? value.replace(BREAKS, " ") : value;
  return text.replace(FORBIDDEN, "").replace(LONE_SURROGATE, "�");
}

/** Strips forbidden characters, trims, and caps the length in characters (code points). */
export function cleanText(
  value: unknown,
  maxLength: number,
  { keepBreaksAsSpaces = false, marker = "" }: CleanOptions = {}
): string {
  if (value === null || value === undefined) return "";
  // Strip first, so that stripped characters never count towards the cap. A character is two
  // code units at most, so the slice bounds what is split into characters on a huge input.
  const stripped = stripForbidden(String(value), keepBreaksAsSpaces).trim();
  const chars = Array.from(stripped.slice(0, maxLength * 2 + 2));
  if (chars.length <= maxLength) return chars.join("");
  const kept = Math.max(maxLength - Array.from(marker).length, 0);
  return chars.slice(0, kept).join("").trimEnd() + marker;
}

export const sanitizeName = (value: unknown) =>
  cleanText(value, MAX_NAME_LENGTH);

export const sanitizeSymbol = (value: unknown) =>
  cleanText(value, MAX_SYMBOL_LENGTH);

export const sanitizeDescription = (value: unknown) =>
  cleanText(value, MAX_DESCRIPTION_LENGTH, {
    keepBreaksAsSpaces: true,
    marker: TRUNCATION_MARKER,
  });

export const sanitizeReason = (value: unknown) =>
  cleanText(value, MAX_REASON_LENGTH, {
    keepBreaksAsSpaces: true,
    marker: TRUNCATION_MARKER,
  });

export const sanitizeUrl = (value: unknown) => cleanText(value, MAX_URL_LENGTH);

/** For optional links: keeps null/undefined as null. */
export const sanitizeOptionalUrl = (value: unknown): string | null =>
  value === null || value === undefined ? null : sanitizeUrl(value);

/**
 * JSON for `MemcoinFactoryEvent.raw`: bigints as strings, every nested string stripped, and
 * the whole text capped. An oversized event is replaced by a small, still valid JSON object
 * `{"truncated":true,"length":<full length>,"head":"<start of the full JSON>"}`.
 */
export function toRawJson(
  event: unknown,
  maxLength = MAX_RAW_JSON_LENGTH
): string {
  const json =
    JSON.stringify(event, (_key, value) => {
      if (typeof value === "bigint") return value.toString();
      if (typeof value === "string") return stripForbidden(value);
      return value;
    }) ?? "null";
  if (json.length <= maxLength) return json;

  const wrap = (head: string) =>
    JSON.stringify({ truncated: true, length: json.length, head });
  let size = Math.max(maxLength - wrap("").length, 0);
  let out = wrap(json.slice(0, size));
  // Quotes and backslashes in the head are escaped again, so shrink until it fits.
  while (out.length > maxLength && size > 0) {
    size = Math.max(size - (out.length - maxLength), 0);
    out = wrap(json.slice(0, size));
  }
  return out;
}
