import net from "node:net";

/**
 * squid-graphql-server has no host option: it listens with a port only, which binds every
 * interface, and anyone reaching the upstream port skips every limit of the gateway (review
 * 2026-12-04, R-13). serve:prod preloads upstream-bind.js into it, which gives every listen
 * without a host the gateway's upstream host (127.0.0.1).
 */

/** The listen arguments with `host` added when they name a port but no host. */
export function withListenHost(args: unknown[], host: string): unknown[] {
  const [first, second] = args;
  if (first === undefined || typeof first === "function") return [0, host, ...args];
  if (typeof first === "number" || (typeof first === "string" && /^\d+$/.test(first))) {
    if (typeof second === "string") return args;
    return [first, host, ...args.slice(1)];
  }
  if (typeof first === "object" && first !== null) {
    const o = first as net.ListenOptions & { fd?: unknown; _handle?: unknown };
    if (o.host !== undefined || o.path !== undefined || o.fd !== undefined || o._handle !== undefined) {
      return args;
    }
    return [{ ...o, host }, ...args.slice(1)];
  }
  // A string that is not a port is a socket path; a handle is already bound.
  return args;
}

/** Every net (and http) server of this process listens on `host` unless told otherwise. */
export function bindListenTo(host: string) {
  const listen = net.Server.prototype.listen;
  net.Server.prototype.listen = function (this: net.Server, ...args: unknown[]) {
    return (listen as (...a: unknown[]) => net.Server).apply(this, withListenHost(args, host));
  } as typeof listen;
}
