import { ChildProcess, spawn } from "node:child_process";
import path from "node:path";
import { createGateway } from "./gateway";
import {
  GatewayConfigError,
  describeServeConfig,
  loadServeConfig,
  upstreamProcess,
} from "./config";

/**
 * `serve:prod`: squid-graphql-server on an internal port, with the gateway (rate limits, byte
 * caps, error bodies without stack traces) on the public port GQL_PORT. The internal port
 * (GQL_UPSTREAM_PORT, default GQL_PORT + 1) listens on 127.0.0.1 only and must not be published.
 */
function main() {
  let config;
  try {
    config = loadServeConfig(process.env);
  } catch (e) {
    if (e instanceof GatewayConfigError) {
      console.error(`[gateway] configuration error: ${e.message}`);
      process.exit(1);
    }
    throw e;
  }
  console.log(describeServeConfig(config));

  const root = path.resolve(__dirname, "../..");
  const bin = require.resolve("@subsquid/graphql-server/bin/run.js", { paths: [root] });
  const upstream = upstreamProcess(config, bin, process.env);
  const child: ChildProcess = spawn(process.execPath, upstream.args, {
    cwd: root,
    stdio: "inherit",
    env: upstream.env,
  });

  const gateway = createGateway({ ...config.gateway, log: (m) => console.warn(m) });
  gateway.listen(config.publicPort);

  let stopping = false;
  const stop = (code: number) => {
    if (stopping) return;
    stopping = true;
    gateway.close();
    if (child.exitCode === null) child.kill("SIGTERM");
    setTimeout(() => process.exit(code), 5000).unref();
  };
  child.on("exit", (code, signal) => {
    console.error(`[gateway] graphql server exited (${signal ?? code}); stopping`);
    stopping = true;
    gateway.close(() => process.exit(code ?? 1));
    setTimeout(() => process.exit(code ?? 1), 5000).unref();
  });
  gateway.on("error", (e) => {
    console.error("[gateway] cannot listen", e);
    stop(1);
  });
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => stop(0));
  }
}

main();
