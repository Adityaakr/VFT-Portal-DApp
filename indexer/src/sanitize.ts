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

// C0 controls (NUL, tab and line breaks included), DEL, C1 controls, the line and paragraph
// separators, and every format character (Unicode category Cf: zero-width space and joiners,
// LRM/RLM/ALM, bidi embeddings, overrides and isolates, word joiner, invisible operators, BOM,
// soft hyphen, interlinear annotations, tag characters). Also the invisible "letters" used to
// fake an empty or a look-alike name: Hangul fillers, braille blank, the combining grapheme
// joiner and the Mongolian free variation selectors.
const FORBIDDEN =
  /[\u0000-\u001F\u007F-\u009F\u2028\u2029\p{Cf}\u034F\u115F\u1160\u180B-\u180F\u2800\u3164\uFFA0]/gu;
// Tab and line breaks, the only controls that separate words.
const BREAKS = /[\t\n\u000B\f\r\u0085\u2028\u2029]+/g;
// A surrogate without its pair is not valid UTF-8 once encoded.
const LONE_SURROGATE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
// Real scripts stack at most a few combining marks on one letter; "Zalgo" text stacks dozens
// to draw over the rows around it.
export const MAX_COMBINING_MARKS = 4;
const STACKED_MARKS = new RegExp(`(\\p{M}{${MAX_COMBINING_MARKS}})\\p{M}+`, "gu");
// Any space character (NBSP, en/em/thin spaces, ideographic space, ...) and runs of them.
const SPACES = /\p{Zs}+/gu;

type CleanOptions = {
  /** Turn tabs and line breaks into one space instead of dropping them (multi-line text). */
  keepBreaksAsSpaces?: boolean;
  /** Appended, inside the cap, when the text was cut. */
  marker?: string;
};

/**
 * Removes every forbidden character and caps stacked combining marks. Never throws, whatever
 * the input is.
 */
export function stripForbidden(value: string, keepBreaksAsSpaces = false): string {
  const text = keepBreaksAsSpaces ? value.replace(BREAKS, " ") : value;
  return text
    .replace(FORBIDDEN, "")
    .replace(LONE_SURROGATE, "�")
    .replace(STACKED_MARKS, "$1");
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
  // NFC first: canonically equal names compare equal, and fewer marks are left to stack.
  const stripped = stripForbidden(String(value).normalize("NFC"), keepBreaksAsSpaces)
    .replace(SPACES, " ")
    .trim();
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

/** Link schemes a token may carry: web pages over TLS and IPFS content. */
const ALLOWED_URL = /^(https|ipfs):\/\/[^\s]+$/i;

/**
 * A link, or "" when it is not an `https://` or `ipfs://` URL (`javascript:`, `data:`, plain
 * `http:` and bare text are dropped) or is longer than the cap: a cut link points elsewhere.
 */
export function sanitizeUrl(value: unknown): string {
  const text = cleanText(value, MAX_URL_LENGTH + 1);
  if (Array.from(text).length > MAX_URL_LENGTH || !ALLOWED_URL.test(text)) return "";
  try {
    const url = new URL(text);
    if (url.protocol === "https:" && !url.hostname) return "";
  } catch {
    return "";
  }
  return text;
}

/** For optional links: null when absent or not an allowed link. */
export const sanitizeOptionalUrl = (value: unknown): string | null =>
  value === null || value === undefined ? null : sanitizeUrl(value) || null;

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
