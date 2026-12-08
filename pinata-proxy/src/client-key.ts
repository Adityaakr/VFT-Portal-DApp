import { isIP } from 'net';

/** Expands an IPv6 address (zone id already removed) to its 8 groups, or undefined if malformed. */
function ipv6Groups(ip: string): number[] | undefined {
  let text = ip;
  // A dotted IPv4 tail (e.g. ::ffff:1.2.3.4) is rewritten as two hex groups.
  const lastColon = text.lastIndexOf(':');
  const tail = text.slice(lastColon + 1);
  if (tail.includes('.')) {
    const bytes = tail.split('.').map(Number);
    if (bytes.length !== 4 || bytes.some((b) => !(b >= 0 && b <= 255)))
      return undefined;
    const hi = ((bytes[0] << 8) | bytes[1]).toString(16);
    const lo = ((bytes[2] << 8) | bytes[3]).toString(16);
    text = `${text.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return undefined;
  const head = halves[0] ? halves[0].split(':') : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - rest.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return undefined;
  const groups = [
    ...head,
    ...new Array(halves.length === 2 ? missing : 0).fill('0'),
    ...rest,
  ].map((g) => parseInt(g, 16));
  return groups.some((g) => Number.isNaN(g) || g < 0 || g > 0xffff)
    ? undefined
    : groups;
}

/**
 * The rate-limit bucket of a client address. An IPv4 client is its full address. An IPv6 client is
 * its /64, because one subscriber usually controls a whole /64 and could otherwise rotate through
 * 2^64 addresses. IPv4-mapped IPv6 (::ffff:a.b.c.d, as Node reports IPv4 peers on a dual-stack
 * socket) counts as the IPv4 address. A port is dropped (`a.b.c.d:port`, `[v6]:port`): some load
 * balancers write one into X-Forwarded-For, and every such entry was `unknown`, one bucket for
 * all of those clients (G5 review 2026-12-08, G5-E-07).
 */
export function clientKey(ip: string | undefined): string {
  let raw = (ip ?? '').trim();
  const bracketed = /^\[([^\]]+)\](?::\d{1,5})?$/.exec(raw);
  if (bracketed) raw = bracketed[1];
  else if (/^\d{1,3}(\.\d{1,3}){3}:\d{1,5}$/.test(raw))
    raw = raw.slice(0, raw.lastIndexOf(':'));
  raw = raw.split('%')[0].toLowerCase();
  if (isIP(raw) === 4) return raw;
  if (isIP(raw) !== 6) return 'unknown';
  const g = ipv6Groups(raw);
  if (!g) return 'unknown';
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) {
    return `${g[6] >> 8}.${g[6] & 0xff}.${g[7] >> 8}.${g[7] & 0xff}`;
  }
  return `${g
    .slice(0, 4)
    .map((x) => x.toString(16))
    .join(':')}::/64`;
}

/**
 * The network of an IPv6 `clientKey` bucket for the daily share: its /48 (one site usually holds a
 * whole /48, i.e. 65 536 /64s). Undefined for an IPv4 address or `unknown`, which the per-client
 * limits already bound (review 2026-12-04, R-15).
 */
export function networkKey(key: string): string | undefined {
  if (!key.endsWith('::/64')) return undefined;
  return `${key.split(':').slice(0, 3).join(':')}::/48`;
}

/**
 * The network whose clients share a few reading slots (`MAX_READING_UPLOADS_PER_NETWORK`): an
 * IPv6 bucket's /48, an IPv4 address's /24 (G5-E-06: 8 IPv4 addresses with 2 held bodies each
 * took all 16 slots). Undefined for `unknown`.
 */
export function readingNetworkKey(key: string): string | undefined {
  const v6 = networkKey(key);
  if (v6) return v6;
  if (isIP(key) !== 4) return undefined;
  return `${key.split('.').slice(0, 3).join('.')}.0/24`;
}
