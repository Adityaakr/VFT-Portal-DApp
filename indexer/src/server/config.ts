import path from "node:path";
import { GATEWAY_DEFAULTS, GatewayOptions } from "./gateway";

/** Limits of squid-graphql-server itself (see src/server-extension/check.ts for the rest). */
export const SERVER_FLAGS = [
  // A request larger than the gateway lets through is refused here too.
  "--max-request-size", "64",
  "--max-root-fields", "6",
  // In nodes of about 64 bytes, heavy fields priced by @byteWeight in schema.graphql. The
  // frontend's largest query (the curve board: 100 launches and 5 000 trades) costs 87 502.
  "--max-response-size", "120000",
  "--sql-statement-timeout", "5000",
  "--validation-max-errors", "10",
  "--dumb-cache", "in-memory",
  "--dumb-cache-ttl", "1000",
  "--dumb-cache-size", "100",
  "--dumb-cache-max-age", "1000",
];

/**
 * The flags of one lane's server: SERVER_FLAGS with that lane's statement timeout. Public
 * queries get about 1 s (G3 review 2026-12-08, RCE-02): an allowed but slow filter took 4.4 s
 * on 3 M transfers and held the connections the frontend's server needed.
 */
export function serverFlags(statementTimeoutMs: number): string[] {
  const flags = [...SERVER_FLAGS];
  flags[flags.indexOf("--sql-statement-timeout") + 1] = String(statementTimeoutMs);
  return flags;
}

export type Lane = "public" | "trusted";

export interface LaneConfig {
  port: number;
  /** GQL_DB_CONNECTION_POOL_SIZE of this lane's server process. */
  dbPoolSize: number;
  statementTimeoutMs: number;
}

export class GatewayConfigError extends Error {}

export interface ServeConfig {
  publicPort: number;
  /** DEPLOY_ENV: "production" or "development" (RCE-12). */
  deployEnv: DeployEnv;
  gateway: GatewayOptions;
  /** Requests with `x-api-key: <token>` skip the per-client limits (the frontend's server). */
  trustedClientToken?: string;
  /**
   * One server process per lane, each with its own database pool (RCE-02). The trusted lane
   * exists only with a trusted client token.
   */
  lanes: { public: LaneConfig; trusted?: LaneConfig };
}

function int(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number) {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  if (!/^\d+$/.test(raw) || Number(raw) < min || Number(raw) > max) {
    throw new GatewayConfigError(`${name} must be an integer from ${min} to ${max}, got "${raw}"`);
  }
  return Number(raw);
}

export type DeployEnv = "production" | "development";

/**
 * DEPLOY_ENV, which must be set (re-check 2026-12-04, RCE-12): the production safeguards must
 * not hang on a variable that a deployment can simply leave out. The images set
 * DEPLOY_ENV=production. NODE_ENV=production also means production, whatever DEPLOY_ENV says,
 * so the two can only add safeguards, never remove them.
 */
export function deployEnv(env: NodeJS.ProcessEnv): DeployEnv {
  const raw = env.DEPLOY_ENV?.trim().toLowerCase();
  if (raw !== "production" && raw !== "development") {
    throw new GatewayConfigError(
      `DEPLOY_ENV must be "production" or "development", got ${raw ? `"${raw}"` : "nothing"} ` +
        "(the images set production; set development only on a developer's machine)"
    );
  }
  return env.NODE_ENV?.trim() === "production" ? "production" : raw;
}

/**
 * The environment of `serve:prod`. GQL_TRUST_PROXY_HOPS has no default: with the wrong value
 * either every client shares the proxy's address (one rate limit for the whole site) or any
 * client picks its own address with X-Forwarded-For (no rate limit at all).
 */
export function loadServeConfig(env: NodeJS.ProcessEnv): ServeConfig {
  const deploy = deployEnv(env);
  const publicPort = int(env, "GQL_PORT", int(env, "GRAPHQL_SERVER_PORT", 4000, 1, 65535), 1, 65535);
  const hops = env.GQL_TRUST_PROXY_HOPS?.trim();
  if (!hops) {
    throw new GatewayConfigError(
      "GQL_TRUST_PROXY_HOPS must be set: the number of proxies in front of the API that append " +
        "the client address to X-Forwarded-For (0 when clients connect directly, 1 behind one " +
        "proxy such as Railway's edge)"
    );
  }
  const token = env.GQL_TRUSTED_CLIENT_TOKEN?.trim() || undefined;
  if (token !== undefined && token.length < 32) {
    throw new GatewayConfigError("GQL_TRUSTED_CLIENT_TOKEN must be at least 32 characters");
  }
  const d = GATEWAY_DEFAULTS;
  const upstreamPort = int(env, "GQL_UPSTREAM_PORT", publicPort === 65535 ? 65534 : publicPort + 1, 1, 65535);
  const lanes: ServeConfig["lanes"] = {
    public: {
      port: upstreamPort,
      // GQL_DB_CONNECTION_POOL_SIZE was the one pool's size before the lanes were split.
      dbPoolSize: int(env, "GQL_PUBLIC_DB_POOL_SIZE", int(env, "GQL_DB_CONNECTION_POOL_SIZE", 5, 1, 100), 1, 100),
      statementTimeoutMs: int(env, "GQL_PUBLIC_STATEMENT_TIMEOUT_MS", 1000, 100, 60_000),
    },
  };
  if (token !== undefined) {
    lanes.trusted = {
      port: int(env, "GQL_TRUSTED_UPSTREAM_PORT", upstreamPort >= 65534 ? upstreamPort - 2 : upstreamPort + 1, 1, 65535),
      dbPoolSize: int(env, "GQL_TRUSTED_DB_POOL_SIZE", 3, 1, 100),
      statementTimeoutMs: int(env, "GQL_TRUSTED_STATEMENT_TIMEOUT_MS", 5000, 100, 60_000),
    };
    if (lanes.trusted.port === publicPort || lanes.trusted.port === upstreamPort) {
      throw new GatewayConfigError("GQL_TRUSTED_UPSTREAM_PORT must differ from GQL_PORT and GQL_UPSTREAM_PORT");
    }
  }
  const exposeErrorDetails = env.GQL_EXPOSE_ERROR_DETAILS?.trim().toLowerCase() === "yes";
  if (exposeErrorDetails && deploy === "production") {
    throw new GatewayConfigError("GQL_EXPOSE_ERROR_DETAILS=yes is for development only");
  }
  return {
    publicPort,
    deployEnv: deploy,
    trustedClientToken: token,
    lanes,
    gateway: {
      upstreamHost: d.upstreamHost,
      upstreamPort,
      trustedUpstreamPort: lanes.trusted?.port,
      trustedMaxConcurrent: int(env, "GQL_TRUSTED_MAX_CONCURRENT", d.trustedMaxConcurrent, 1, 1000),
      trustedRequestsPerMinute: int(env, "GQL_TRUSTED_RATE_LIMIT_PER_MINUTE", d.trustedRequestsPerMinute, 1, 1_000_000),
      trustedBurst: int(env, "GQL_TRUSTED_RATE_LIMIT_BURST", d.trustedBurst, 1, 100_000),
      responseBytesPerMinute: int(env, "GQL_RESPONSE_BYTES_PER_MINUTE", d.responseBytesPerMinute, 1024 * 1024, 2 ** 40),
      networkResponseBytesPerMinute: int(env, "GQL_NETWORK_RESPONSE_BYTES_PER_MINUTE", d.networkResponseBytesPerMinute, 1024 * 1024, 2 ** 40),
      serverMsPerMinute: int(env, "GQL_SERVER_MS_PER_MINUTE", d.serverMsPerMinute, 1000, 3_600_000),
      serverMsBurst: int(env, "GQL_SERVER_MS_BURST", d.serverMsBurst, 1000, 3_600_000),
      networkServerMsPerMinute: int(env, "GQL_NETWORK_SERVER_MS_PER_MINUTE", d.networkServerMsPerMinute, 1000, 3_600_000),
      networkServerMsBurst: int(env, "GQL_NETWORK_SERVER_MS_BURST", d.networkServerMsBurst, 1000, 3_600_000),
      trustProxyHops: int(env, "GQL_TRUST_PROXY_HOPS", 0, 0, 5),
      maxRequestBytes: int(env, "GQL_MAX_REQUEST_BYTES", d.maxRequestBytes, 1024, 256 * 1024),
      maxResponseBytes: int(env, "GQL_MAX_RESPONSE_BYTES", d.maxResponseBytes, 64 * 1024, 64 * 1024 * 1024),
      requestsPerMinute: int(env, "GQL_RATE_LIMIT_PER_MINUTE", d.requestsPerMinute, 1, 100_000),
      burst: int(env, "GQL_RATE_LIMIT_BURST", d.burst, 1, 10_000),
      maxConcurrentPerClient: int(env, "GQL_MAX_CONCURRENT_PER_CLIENT", d.maxConcurrentPerClient, 1, 1000),
      maxConcurrent: int(env, "GQL_MAX_CONCURRENT", d.maxConcurrent, 1, 10_000),
      requestTimeoutMs: int(env, "GQL_REQUEST_TIMEOUT_MS", d.requestTimeoutMs, 1000, 120_000),
      bodyTimeoutMs: int(env, "GQL_BODY_TIMEOUT_MS", d.bodyTimeoutMs, 500, 60_000),
      maxReadingPerClient: int(env, "GQL_MAX_READING_PER_CLIENT", d.maxReadingPerClient, 1, 1000),
      maxReading: int(env, "GQL_MAX_READING", d.maxReading, 1, 100_000),
      trustedReservedSlots: int(env, "GQL_TRUSTED_RESERVED_SLOTS", d.trustedReservedSlots, 0, 10_000),
      production: deploy === "production",
      exposeErrorDetails,
      trustedClientToken: token,
      logClientAddress: env.GQL_LOG_CLIENT_ADDRESS?.trim().toLowerCase() === "yes",
    },
  };
}

/**
 * Arguments and environment of the squid-graphql-server process of one lane (`bin`: its
 * run.js). It listens on the gateway's upstream host and the lane's port only: upstream-bind.js
 * is preloaded because the server has no host option of its own (review 2026-12-04, R-13).
 */
export function upstreamProcess(
  c: ServeConfig,
  bin: string,
  env: NodeJS.ProcessEnv,
  lane: Lane = "public"
): { args: string[]; env: NodeJS.ProcessEnv } {
  const l = lane === "trusted" ? c.lanes.trusted : c.lanes.public;
  if (!l) throw new GatewayConfigError("no trusted lane without GQL_TRUSTED_CLIENT_TOKEN");
  return {
    args: ["--require", path.join(__dirname, "upstream-bind.js"), bin, ...serverFlags(l.statementTimeoutMs)],
    env: {
      ...env,
      GQL_PORT: String(l.port),
      GQL_UPSTREAM_HOST: c.gateway.upstreamHost,
      GQL_DB_CONNECTION_POOL_SIZE: String(l.dbPoolSize),
      // Apollo's production mode: no introspection, no stack traces in errors (RCE-04, RCE-12);
      // check.ts refuses introspection on the same condition.
      ...(c.deployEnv === "production" ? { NODE_ENV: "production" } : {}),
    },
  };
}

export function describeServeConfig(c: ServeConfig): string {
  const g = c.gateway;
  const via =
    g.trustProxyHops === 0
      ? "the socket address (X-Forwarded-For ignored)"
      : `X-Forwarded-For entry ${g.trustProxyHops} from the right`;
  return (
    `[gateway] ${c.deployEnv}; public port ${c.publicPort} -> ${g.upstreamHost}:${g.upstreamPort}; client = ${via}; ` +
    `${g.requestsPerMinute}/min (burst ${g.burst}), ${g.maxConcurrentPerClient} in flight per ` +
    `client, ${g.maxConcurrent} in total; request <= ${g.maxRequestBytes} B, response <= ` +
    `${g.maxResponseBytes} B; body within ${g.bodyTimeoutMs} ms; error details ${g.exposeErrorDetails ? "EXPOSED" : "hidden"}; ` +
    `trusted client token ${c.trustedClientToken ? "set" : "not set"}; ` +
    `public lane: ${c.lanes.public.dbPoolSize} DB connections, statements <= ${c.lanes.public.statementTimeoutMs} ms, ` +
    `${g.responseBytesPerMinute} response bytes/min and ${g.serverMsPerMinute} ms of server time/min per client; ` +
    (c.lanes.trusted
      ? `trusted lane: ${g.upstreamHost}:${c.lanes.trusted.port}, ${c.lanes.trusted.dbPoolSize} DB connections, ` +
        `statements <= ${c.lanes.trusted.statementTimeoutMs} ms, ${g.trustedRequestsPerMinute}/min`
      : "no trusted lane")
  );
}
