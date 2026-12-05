import { createHash, timingSafeEqual } from "node:crypto";
import http from "node:http";
import net from "node:net";
import { precheckQueryText } from "../server-extension/check";
// The parser body-parser itself uses (no type package): see `utf8Body`.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const contentType: {
  parse(req: http.IncomingMessage): { type: string; parameters: Record<string, string | undefined> };
} = require("content-type");

/**
 * The public front of the GraphQL API (audit 2026-12-03, M-24 / P4B-08 and the stack-trace Low).
 * squid-graphql-server has no rate limit, no byte limit on responses and returns stack traces
 * with absolute paths and SQL text; this gateway runs in front of it, on the public port, and
 * adds what is missing:
 *
 * - a per-client request rate (token bucket) and per-client and global concurrency caps;
 * - a request byte cap and a response byte cap (the response is never larger than the cap);
 * - error bodies reduced to message, locations, path and code; database errors replaced by a
 *   generic message unless `exposeErrorDetails`.
 *
 * Re-check of 2026-12-04 (RCE-01 to RCE-04, RCE-12): the whole body is read, under its own
 * deadline and caps, before a concurrency slot is taken, so a client that sends its body slowly
 * holds no slot (RCE-02); the body must be one JSON object whose query parses and keeps aliases
 * and names short, checked before the server sees it (RCE-01, RCE-04); a slot is held until the
 * server has answered even when the client hangs up, so the caps bound the server's work
 * (RCE-03); every error the gateway or the server returns is JSON (RCE-04); in production only
 * POST /graphql and CORS preflights are served, and preflights count against the rate (RCE-12).
 *
 * Plain node:http, no dependency. The upstream must listen on an address that is not public.
 */
export interface GatewayOptions {
  upstreamPort: number;
  upstreamHost: string;
  /** Request body cap (bytes). */
  maxRequestBytes: number;
  /** Response body cap (bytes); a larger answer is cut off upstream and replaced by an error. */
  maxResponseBytes: number;
  /** Sustained requests per minute per client, and the burst on top. */
  requestsPerMinute: number;
  burst: number;
  /** Requests in flight per client, and in total (keep the total near the DB pool size). */
  maxConcurrentPerClient: number;
  maxConcurrent: number;
  /** Proxies in front of this one that append to X-Forwarded-For (0: use the socket address). */
  trustProxyHops: number;
  /** Upstream budget: from forwarding the request to the end of the answer. */
  requestTimeoutMs: number;
  /** From the request's arrival to the last byte of its body (RCE-02). */
  bodyTimeoutMs: number;
  /**
   * Bodies being read at once, per client network and in total. A body that is being read
   * holds no upstream slot; these caps bound the sockets and memory of slow senders (RCE-02).
   * The per-client cap groups IPv6 clients by /48.
   */
  maxReadingPerClient: number;
  maxReading: number;
  /**
   * Global slots kept for requests with the trusted client token (the frontend's server), at
   * most a quarter of `maxConcurrent`; without a token configured none are kept (RCE-02).
   */
  trustedReservedSlots: number;
  /**
   * Production: only POST to /graphql and OPTIONS are served (no GraphiQL console, no GET
   * queries, no persisted-query GETs), RCE-12.
   */
  production: boolean;
  /** Development only: pass upstream error bodies unchanged. */
  exposeErrorDetails: boolean;
  /**
   * Requests carrying `x-api-key: <token>` skip the per-client rate and concurrency limits (not
   * the global ones): for a server that queries on behalf of many users, such as the frontend's
   * server-side rendering, which would otherwise share one client budget.
   */
  trustedClientToken?: string;
  /** Log the client address of every request (to check trustProxyHops after a deploy). */
  logClientAddress?: boolean;
  log?: (message: string) => void;
}

export const GATEWAY_DEFAULTS: Omit<GatewayOptions, "upstreamPort"> = {
  upstreamHost: "127.0.0.1",
  maxRequestBytes: 64 * 1024,
  maxResponseBytes: 8 * 1024 * 1024,
  // A browser tab of the curve pages polls about 30 requests a minute; many users can share
  // one address (NAT, mobile carriers).
  requestsPerMinute: 600,
  burst: 120,
  maxConcurrentPerClient: 4,
  maxConcurrent: 16,
  trustProxyHops: 0,
  requestTimeoutMs: 20_000,
  bodyTimeoutMs: 5_000,
  maxReadingPerClient: 8,
  maxReading: 1024,
  trustedReservedSlots: 4,
  production: false,
  exposeErrorDetails: false,
};

/** Clients remembered by the rate limiter; the oldest are forgotten past this. */
const MAX_TRACKED_CLIENTS = 100_000;

/**
 * The address of the client: the socket peer, or with `trustProxyHops` = N the N-th
 * X-Forwarded-For entry from the right (each trusted proxy appends the address it saw).
 * IPv4-mapped IPv6 is folded to IPv4, a port is dropped, and IPv6 is grouped by /64 (one
 * subscriber usually holds a whole /64).
 */
export function clientKey(
  socketAddress: string | undefined,
  forwardedFor: string | string[] | undefined,
  trustProxyHops: number
): string {
  let address = socketAddress ?? "";
  if (trustProxyHops > 0 && forwardedFor) {
    const list = (Array.isArray(forwardedFor) ? forwardedFor.join(",") : forwardedFor)
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (list.length > 0) {
      address = list[Math.max(0, list.length - trustProxyHops)];
    }
  }
  return normalizeAddress(address) ?? normalizeAddress(socketAddress ?? "") ?? "unknown";
}

function normalizeAddress(raw: string): string | undefined {
  let a = raw.trim();
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(a);
  if (bracketed) a = bracketed[1];
  else if (/^\d{1,3}(\.\d{1,3}){3}:\d+$/.test(a)) a = a.slice(0, a.lastIndexOf(":"));
  a = a.replace(/%.*$/, "");
  const mapped = /^::ffff:(\d{1,3}(\.\d{1,3}){3})$/i.exec(a);
  if (mapped) a = mapped[1];
  const kind = net.isIP(a);
  if (kind === 4) return a;
  if (kind === 6) return ipv6Prefix64(a);
  return undefined;
}

/** The /48 of a `clientKey` IPv6 bucket (an IPv6 site usually holds a whole /48); IPv4 unchanged. */
export function networkOf(key: string): string {
  if (!key.endsWith("::/64")) return key;
  return key.split(":").slice(0, 3).join(":") + "::/48";
}

function ipv6Prefix64(address: string): string {
  const [head, tail = ""] = address.toLowerCase().split("::");
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const groups = address.includes("::")
    ? [...h, ...Array(8 - h.length - t.length).fill("0"), ...t]
    : h;
  return groups
    .slice(0, 4)
    .map((g) => g.replace(/^0+(?=.)/, ""))
    .join(":") + "::/64";
}

/** Token bucket per client; memory is bounded by forgetting the oldest clients. */
export class RateLimiter {
  private readonly buckets = new Map<string, { tokens: number; at: number }>();
  private readonly perMs: number;

  constructor(
    requestsPerMinute: number,
    private readonly burst: number,
    private readonly now: () => number = Date.now
  ) {
    this.perMs = requestsPerMinute / 60_000;
  }

  /** Takes one token; returns 0 when allowed, else the milliseconds until the next token. */
  take(key: string): number {
    const now = this.now();
    let b = this.buckets.get(key);
    if (b) {
      this.buckets.delete(key); // re-inserted below: the map stays ordered by last use
      b.tokens = Math.min(this.burst, b.tokens + (now - b.at) * this.perMs);
      b.at = now;
    } else {
      b = { tokens: this.burst, at: now };
    }
    this.buckets.set(key, b);
    if (this.buckets.size > MAX_TRACKED_CLIENTS) {
      this.buckets.delete(this.buckets.keys().next().value as string);
    }
    if (b.tokens >= 1) {
      b.tokens -= 1;
      return 0;
    }
    return Math.ceil((1 - b.tokens) / this.perMs);
  }

  get size() {
    return this.buckets.size;
  }
}

type GraphQLErrorJson = {
  message?: unknown;
  locations?: unknown;
  path?: unknown;
  extensions?: { code?: unknown; exception?: Record<string, unknown> } & Record<string, unknown>;
};

const STATEMENT_TIMEOUT = "57014"; // Postgres query_canceled

/**
 * Keeps message, locations, path and extensions.code. A database error (its exception carries
 * the SQL text, the Postgres source file and routine) gets a generic message; the statement
 * timeout says so, since a client can act on it.
 */
export function sanitizeError(error: GraphQLErrorJson): GraphQLErrorJson {
  const code = typeof error.extensions?.code === "string" ? error.extensions.code : undefined;
  const exception = error.extensions?.exception;
  let message = typeof error.message === "string" ? error.message : "Error";
  const timedOut =
    (exception && typeof exception === "object" && exception.code === STATEMENT_TIMEOUT) ||
    /canceling statement due to statement timeout/.test(message);
  if (exception && typeof exception === "object" && ("sql" in exception || "routine" in exception)) {
    message = timedOut
      ? "Query cancelled: it ran longer than the statement timeout"
      : "Internal database error";
  } else if (code === "INTERNAL_SERVER_ERROR") {
    // Anything else the server did not expect: a database it cannot reach ("connect
    // ECONNREFUSED <host>:<port>"), a driver or a resolver error. With NODE_ENV=production the
    // server sends no exception object, so the code is all there is to go on (RCE-04).
    message = timedOut
      ? "Query cancelled: it ran longer than the statement timeout"
      : "Internal server error";
  }
  const out: GraphQLErrorJson = { message };
  if (Array.isArray(error.locations)) out.locations = error.locations;
  if (Array.isArray(error.path)) out.path = error.path;
  if (code) out.extensions = { code };
  return out;
}

/**
 * Whether the body is UTF-8 as the GraphQL server's body parser will read it: no content type,
 * or one that the `content-type` module (the parser's own) reads with no charset or UTF-8.
 */
export function utf8Body(req: { headers: http.IncomingHttpHeaders }): boolean {
  if (req.headers["content-type"] === undefined) return true;
  try {
    const charset = contentType.parse(req as http.IncomingMessage).parameters.charset;
    return charset === undefined || /^utf-?8$/i.test(charset);
  } catch {
    return false;
  }
}

/** JSON whitespace and a UTF-8 byte order mark: what may come before a body's first value. */
const LEADING_BYTES = new Set([0x20, 0x09, 0x0a, 0x0d, 0xef, 0xbb, 0xbf]);

/** Rewrites the `errors` of a GraphQL JSON body; anything that is not such a body is unchanged. */
export function sanitizeBody(body: Buffer): Buffer {
  if (!body.includes('"errors"')) return body;
  let json: unknown;
  try {
    json = JSON.parse(body.toString("utf8"));
  } catch {
    return body;
  }
  if (!json || typeof json !== "object" || !Array.isArray((json as { errors?: unknown }).errors)) {
    return body;
  }
  const doc = json as { errors: GraphQLErrorJson[] };
  doc.errors = doc.errors.map((e) => sanitizeError(e && typeof e === "object" ? e : {}));
  return Buffer.from(JSON.stringify(doc));
}

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "content-length",
  "content-encoding",
]);

function errorBody(code: string, message: string): string {
  return JSON.stringify({ errors: [{ message, extensions: { code } }] });
}

const digest = (value: string) => createHash("sha256").update(value).digest();

/** Media types of a body the gateway forwards: JSON, or no type at all. */
function jsonBody(req: http.IncomingMessage): boolean {
  const type = req.headers["content-type"];
  if (type === undefined) return true;
  try {
    return /^application\/json$/i.test(contentType.parse(req).type);
  } catch {
    return false;
  }
}

/** Counts per key; a key at zero is forgotten. */
class Counter {
  private readonly counts = new Map<string, number>();
  total = 0;
  get(key: string) {
    return this.counts.get(key) ?? 0;
  }
  add(key: string) {
    this.counts.set(key, this.get(key) + 1);
    this.total += 1;
  }
  remove(key: string) {
    const n = this.get(key) - 1;
    if (n <= 0) this.counts.delete(key);
    else this.counts.set(key, n);
    this.total -= 1;
  }
}

export function createGateway(options: GatewayOptions): http.Server {
  const o = options;
  const limiter = new RateLimiter(o.requestsPerMinute, o.burst);
  const trusted = o.trustedClientToken ? digest(o.trustedClientToken) : undefined;
  const isTrusted = (header: string | string[] | undefined) =>
    trusted !== undefined && typeof header === "string" && timingSafeEqual(digest(header), trusted);
  const reserved = trusted ? Math.min(o.trustedReservedSlots, Math.floor(o.maxConcurrent / 4)) : 0;
  const active = new Counter();
  const reading = new Counter();
  let lastRefusalLog = 0;

  const refuse = (
    res: http.ServerResponse,
    status: number,
    code: string,
    message: string,
    retryAfterMs?: number
  ) => {
    if (res.headersSent || res.destroyed) return res.destroy();
    // The API answers any origin (CORS *); so do its refusals, or a browser cannot read them.
    const headers: http.OutgoingHttpHeaders = {
      "content-type": "application/json",
      "access-control-allow-origin": "*",
    };
    if (retryAfterMs !== undefined) headers["retry-after"] = String(Math.max(1, Math.ceil(retryAfterMs / 1000)));
    const body = errorBody(code, message);
    headers["content-length"] = Buffer.byteLength(body);
    res.writeHead(status, headers);
    res.end(body);
  };

  const server = http.createServer((req, res) => {
    const key = clientKey(req.socket.remoteAddress, req.headers["x-forwarded-for"], o.trustProxyHops);
    const privileged = isTrusted(req.headers["x-api-key"]);
    if (o.logClientAddress && o.log) {
      o.log(`[gateway] ${req.method} from ${key} (x-forwarded-for: ${req.headers["x-forwarded-for"] ?? "-"})`);
    }
    // Whatever is refused below, the rest of a body is not read.
    const drop = () => {
      req.removeAllListeners("data");
      req.resume();
    };

    // Every request costs a token, CORS preflights included (RCE-12).
    const wait = privileged ? 0 : limiter.take(key);
    if (wait > 0) {
      const now = Date.now();
      if (o.log && now - lastRefusalLog > 10_000) {
        lastRefusalLog = now;
        o.log(`[gateway] rate limit: ${key} refused (logged at most every 10 s)`);
      }
      drop();
      return refuse(res, 429, "RATE_LIMITED", "Too many requests", wait);
    }
    const path = (req.url ?? "/").split("?")[0];
    if (o.production && req.method !== "OPTIONS") {
      if (path !== "/graphql") {
        drop();
        return refuse(res, 404, "NOT_FOUND", "Only /graphql is served");
      }
      if (req.method !== "POST") {
        drop();
        return refuse(res, 405, "METHOD_NOT_ALLOWED", "Send queries with POST");
      }
    }
    // The batch check below reads bytes as UTF-8; the server's body parser decodes UTF-16 and
    // UTF-7 too and would see an array the check missed (R-17). The charset is read with the
    // module that parser uses, so both see the same one; a header it cannot parse is refused.
    // The frontend sends UTF-8 JSON only.
    if (!utf8Body(req)) {
      drop();
      return refuse(res, 415, "UNSUPPORTED_CHARSET", "Send the request body as UTF-8");
    }
    const hasBody = req.method === "POST" || req.method === "PUT" || req.method === "PATCH";
    if (hasBody && !jsonBody(req)) {
      drop();
      return refuse(res, 415, "UNSUPPORTED_MEDIA_TYPE", "Send the request body as application/json");
    }
    const declared = Number(req.headers["content-length"] ?? 0);
    if (declared > o.maxRequestBytes) {
      drop();
      return refuse(res, 413, "REQUEST_TOO_LARGE", `Request larger than ${o.maxRequestBytes} bytes`);
    }

    // Phase 1: read the whole body under its deadline. No upstream slot is held meanwhile.
    const network = networkOf(key);
    if (!privileged) {
      if (reading.get(network) >= o.maxReadingPerClient) {
        drop();
        return refuse(res, 429, "PARALLEL_LIMIT", "Too many parallel requests", 1000);
      }
      if (reading.total >= o.maxReading) {
        drop();
        return refuse(res, 503, "BUSY", "Server busy, retry shortly", 1000);
      }
      reading.add(network);
    }
    let stillReading = !privileged;
    const doneReading = () => {
      if (!stillReading) return;
      stillReading = false;
      reading.remove(network);
    };
    res.on("close", doneReading);
    const bodyTimer = setTimeout(() => {
      doneReading();
      refuse(res, 408, "REQUEST_TIMEOUT", `The request body did not arrive within ${o.bodyTimeoutMs} ms`);
      req.destroy();
    }, o.bodyTimeoutMs);
    res.on("close", () => clearTimeout(bodyTimer));

    const chunks: Buffer[] = [];
    let received = 0;
    let failed = false;
    req.on("data", (chunk: Buffer) => {
      if (failed) return;
      received += chunk.length;
      if (received > o.maxRequestBytes) {
        failed = true;
        clearTimeout(bodyTimer);
        doneReading();
        refuse(res, 413, "REQUEST_TOO_LARGE", `Request larger than ${o.maxRequestBytes} bytes`);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("error", () => {
      failed = true;
      clearTimeout(bodyTimer);
      doneReading();
    });
    req.on("end", () => {
      if (failed) return;
      clearTimeout(bodyTimer);
      doneReading();
      if (res.destroyed) return;
      const body = Buffer.concat(chunks);
      const refusal = checkBody(req, body);
      if (refusal) return refuse(res, refusal.status, refusal.code, refusal.message);
      forward(req, res, key, privileged, body);
    });
  });

  /** Phase 2 checks, on the complete body: one JSON object whose query is within the limits. */
  const checkBody = (
    req: http.IncomingMessage,
    body: Buffer
  ): { status: number; code: string; message: string } | undefined => {
    let query: unknown;
    if (body.length > 0) {
      // Apollo runs a JSON array body as a batch, each operation checked on its own (R-17). A NUL
      // or a UTF-16/32 byte order mark is a body in another encoding, which a parser might
      // still decode.
      const first = body.findIndex((b) => !LEADING_BYTES.has(b));
      const lead = first >= 0 ? body[first] : undefined;
      if (lead === 0x5b || lead === 0x00 || lead === 0xfe || lead === 0xff) {
        return {
          status: 400,
          code: "BATCH_REFUSED",
          message: "Batched requests are not served: send one operation per request",
        };
      }
      let json: unknown;
      try {
        json = JSON.parse(body.toString("utf8").replace(/^\ufeff/, ""));
      } catch {
        return { status: 400, code: "BAD_REQUEST", message: "The body is not valid JSON" };
      }
      if (!json || typeof json !== "object" || Array.isArray(json)) {
        return { status: 400, code: "BAD_REQUEST", message: "The body must be one JSON object" };
      }
      query = (json as { query?: unknown }).query;
    } else if (req.method === "GET" || req.method === "HEAD") {
      query = new URL(req.url ?? "/", "http://gateway").searchParams.get("query") ?? undefined;
    }
    if (typeof query === "string") {
      const refused = precheckQueryText(query);
      if (refused) return { status: 400, ...refused };
    }
    return undefined;
  };

  /** Phase 3: take a slot and forward; the slot is held until the server has answered. */
  const forward = (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    key: string,
    privileged: boolean,
    body: Buffer
  ) => {
    const limit = privileged ? o.maxConcurrent : o.maxConcurrent - reserved;
    if (active.total >= limit) {
      return refuse(res, 503, "BUSY", "Server busy, retry shortly", 1000);
    }
    if (!privileged && active.get(key) >= o.maxConcurrentPerClient) {
      return refuse(res, 429, "PARALLEL_LIMIT", "Too many parallel requests", 1000);
    }
    const slot = privileged ? "\0trusted" : key;
    active.add(slot);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      clearTimeout(timer);
      active.remove(slot);
    };

    const headers: http.OutgoingHttpHeaders = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (
        !HOP_BY_HOP.has(name) &&
        !["accept-encoding", "host", "x-api-key"].includes(name) &&
        value !== undefined
      ) {
        headers[name] = value;
      }
    }
    headers["x-forwarded-for"] = key.replace("::/64", "::");
    headers["content-length"] = String(body.length);

    const upstream = http.request({
      host: o.upstreamHost,
      port: o.upstreamPort,
      method: req.method,
      path: req.url,
      headers,
    });
    // A client that hangs up does not free the slot: the server keeps running the query until it
    // answers, so the slot is held until then (RCE-03). The timer bounds it.
    const timer = setTimeout(() => {
      upstream.destroy();
      release();
      refuse(res, 504, "TIMEOUT", "Request took too long");
    }, o.requestTimeoutMs);
    upstream.on("error", () => {
      release();
      refuse(res, 502, "UPSTREAM_UNAVAILABLE", "API unavailable");
    });
    upstream.on("response", (up) => {
      const chunks: Buffer[] = [];
      let size = 0;
      let cut = false;
      up.on("data", (chunk: Buffer) => {
        if (cut) return;
        size += chunk.length;
        if (size > o.maxResponseBytes) {
          cut = true;
          up.destroy();
          upstream.destroy();
          release();
          refuse(
            res,
            400,
            "RESPONSE_TOO_LARGE",
            `Response larger than ${o.maxResponseBytes} bytes: ask for fewer rows or fields`
          );
          return;
        }
        chunks.push(chunk);
      });
      up.on("end", () => {
        release();
        if (cut || res.headersSent || res.destroyed) return;
        const status = up.statusCode ?? 502;
        const json = /json/i.test(String(up.headers["content-type"] ?? ""));
        // Express answers a body it cannot parse, or a path it cannot decode, with an HTML
        // page that carries a stack trace (RCE-04). Only JSON leaves the gateway.
        if (!json && status >= 400 && !o.exposeErrorDetails) {
          return refuse(res, status, status >= 500 ? "UPSTREAM_ERROR" : "BAD_REQUEST", http.STATUS_CODES[status] ?? "Error");
        }
        let out: Buffer = Buffer.concat(chunks);
        if (!o.exposeErrorDetails && json) out = sanitizeBody(out);
        const outHeaders: http.OutgoingHttpHeaders = {};
        for (const [name, value] of Object.entries(up.headers)) {
          if (!HOP_BY_HOP.has(name) && value !== undefined) outHeaders[name] = value;
        }
        outHeaders["content-length"] = out.length;
        res.writeHead(status, outHeaders);
        res.end(out);
      });
      up.on("error", () => {
        release();
        refuse(res, 502, "UPSTREAM_UNAVAILABLE", "API unavailable");
      });
    });
    upstream.end(body);
  };

  // Headers within 10 s; the body has its own deadline above, this is Node's backstop.
  server.headersTimeout = 10_000;
  server.requestTimeout = o.bodyTimeoutMs + 5_000;
  server.keepAliveTimeout = 5_000;
  server.maxHeadersCount = 100;
  return server;
}
