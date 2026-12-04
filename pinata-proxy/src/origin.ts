import { Injectable } from '@nestjs/common';
import { allowedOrigins, requireOrigin } from './config';

type Headers = Record<string, string | string[] | undefined>;

const first = (v: string | string[] | undefined) =>
  Array.isArray(v) ? v[0] : v;

const normalize = (origin: string) =>
  origin.trim().replace(/\/+$/, '').toLowerCase();

/**
 * The browser origin of a request: its `Origin` header, else the origin of its `Referer`.
 * `undefined` when the request carries neither, `'invalid'` for a Referer that is not a URL.
 */
export function requestOrigin(
  headers: Headers | undefined,
): string | undefined {
  const origin = first(headers?.origin)?.trim();
  if (origin) return normalize(origin);
  const referer = first(headers?.referer)?.trim();
  if (!referer) return undefined;
  try {
    return normalize(new URL(referer).origin);
  } catch {
    return 'invalid';
  }
}

/**
 * CORS alone does not stop a cross-site upload: a multipart POST is a "simple" request, so any page
 * can make its visitors' browsers send one (it only cannot read the answer). Browsers always send
 * `Origin` on such a POST and a page cannot forge it, so the upload is refused unless that origin
 * (or the Referer's, for the rare client that sends no Origin) is on the allowlist. A request with
 * neither header is refused when `required` (production default).
 */
export function originAllowed(
  headers: Headers | undefined,
  allowed: string[],
  required: boolean,
): boolean {
  const origin = requestOrigin(headers);
  if (origin === undefined) return !required;
  return allowed.map(normalize).includes(origin);
}

@Injectable()
export class OriginPolicy {
  readonly allowed = allowedOrigins(process.env);
  readonly required = requireOrigin(process.env);

  allows(headers: Headers | undefined): boolean {
    return originAllowed(headers, this.allowed, this.required);
  }
}
