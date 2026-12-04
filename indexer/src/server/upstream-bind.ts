import { bindListenTo } from "./listen-host";

/**
 * Preloaded (node --require) into squid-graphql-server by serve:prod: it listens on
 * GQL_UPSTREAM_HOST, the address the gateway connects to, never on every interface
 * (review 2026-12-04, R-13).
 */
bindListenTo(process.env.GQL_UPSTREAM_HOST?.trim() || "127.0.0.1");
