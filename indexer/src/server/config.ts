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

export class GatewayConfigError extends Error {}

export interface ServeConfig {
  publicPort: number;
  /** DEPLOY_ENV: "production" or "development" (RCE-12). */
  deployEnv: DeployEnv;
  gateway: GatewayOptions;
  /** Requests with `x-api-key: <token>` skip the per-client limits (the frontend's server). */
  trustedClientToken?: string;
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
  const exposeErrorDetails = env.GQL_EXPOSE_ERROR_DETAILS?.trim().toLowerCase() === "yes";
  if (exposeErrorDetails && deploy === "production") {
    throw new GatewayConfigError("GQL_EXPOSE_ERROR_DETAILS=yes is for development only");
  }
  return {
    publicPort,
    deployEnv: deploy,
    trustedClientToken: token,
    gateway: {
      upstreamHost: d.upstreamHost,
      upstreamPort: int(env, "GQL_UPSTREAM_PORT", publicPort === 65535 ? 65534 : publicPort + 1, 1, 65535),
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
 * Arguments and environment of the squid-graphql-server process (`bin`: its run.js). It
 * listens on the gateway's upstream host and port only: upstream-bind.js is preloaded because
 * the server has no host option of its own (review 2026-12-04, R-13).
 */
export function upstreamProcess(
  c: ServeConfig,
  bin: string,
  env: NodeJS.ProcessEnv
): { args: string[]; env: NodeJS.ProcessEnv } {
  return {
    args: ["--require", path.join(__dirname, "upstream-bind.js"), bin, ...SERVER_FLAGS],
    env: {
      ...env,
      GQL_PORT: String(c.gateway.upstreamPort),
      GQL_UPSTREAM_HOST: c.gateway.upstreamHost,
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
    `trusted client token ${c.trustedClientToken ? "set" : "not set"}`
  );
}
