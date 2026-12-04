import { strict as assert } from "assert";

export const checkEnv = (
  envName: string,
  defaultValue?: string,
  env: NodeJS.ProcessEnv = process.env
) => {
  const value = env[envName] ?? defaultValue;
  if (value) {
    return value;
  }
  assert.notStrictEqual(value, undefined, `${envName} is not specified`);
  return value as string;
};

/** A bad environment: reported in one line at startup, without a stack trace. */
export class ConfigError extends Error {}

const PROGRAM_ID = /^0x[0-9a-f]{64}$/;

export const isProgramId = (value: string) => PROGRAM_ID.test(value);

/** Lower-cases a program id from the environment; undefined when unset or empty. */
export function parseProgramId(
  envName: string,
  value: string | undefined
): string | undefined {
  const id = (value ?? "").trim().toLowerCase();
  if (!id) return undefined;
  if (!isProgramId(id)) {
    throw new ConfigError(
      `${envName} must be 0x followed by 64 hex characters, got "${value}"`
    );
  }
  return id;
}

/** A comma-separated list of program ids; lower-cased, validated and de-duplicated. */
export function parseProgramIds(envName: string, value: string | undefined): string[] {
  const ids = (value ?? "")
    .split(",")
    .map((part) => parseProgramId(envName, part))
    .filter((id): id is string => id !== undefined);
  return [...new Set(ids)];
}

/**
 * DNS lookup is opt-in: unset, empty and the legacy value `off` all mean disabled. Its answer
 * decides which program may create coins, so it is only accepted over TLS.
 */
function parseDnsApiUrl(value: string | undefined): string | undefined {
  const url = (value ?? "").trim();
  if (!url || url.toLowerCase() === "off") return undefined;
  if (!/^https:\/\/[^\s/]+/i.test(url)) {
    throw new ConfigError(`DNS_API_URL must be an https:// URL, got "${value}"`);
  }
  return url.replace(/\/+$/, "");
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  // Every factory whose events are indexed (the live one and any earlier one that may still
  // emit); the first is the id of the factory row of a new database.
  const factoryPrograms = parseProgramIds("FACTORY_PROGRAM", env.FACTORY_PROGRAM);
  const factoryProgram = factoryPrograms[0];
  const dnsApiUrl = parseDnsApiUrl(env.DNS_API_URL);
  if (!factoryProgram && !dnsApiUrl) {
    throw new ConfigError(
      "FACTORY_PROGRAM is not specified (set it, or set DNS_API_URL to resolve the factory by name)"
    );
  }
  const launchpadProgram = parseProgramId("LAUNCHPAD_PROGRAM", env.LAUNCHPAD_PROGRAM);
  // wVARA, whose pause, exit and role changes are indexed as BridgeEvent (H-04).
  const wvaraProgram = parseProgramId("WVARA_PROGRAM", env.WVARA_PROGRAM);
  if (wvaraProgram && (wvaraProgram === launchpadProgram || factoryPrograms.includes(wvaraProgram))) {
    throw new ConfigError(
      `WVARA_PROGRAM ${wvaraProgram} is also the launchpad or a factory; it must be the wVARA program`
    );
  }
  return {
    rpcEndpoint: checkEnv("RPC_ENDPOINT", undefined, env),
    // When set these are the only accepted factories and DNS is never consulted.
    factoryProgram,
    factoryPrograms,
    // Factories a database may have recorded that are dropped on purpose (they are neither
    // indexed nor a reason to refuse to start); see LocalStorage.checkFactoryPrograms.
    retiredFactoryPrograms: parseProgramIds(
      "FACTORY_PROGRAM_RETIRED",
      env.FACTORY_PROGRAM_RETIRED
    ),
    // Curve Launch program; undefined disables launchpad indexing.
    launchpadProgram,
    // wVARA program; undefined disables the bridge monitoring.
    wvaraProgram,
    rateLimit: Number.parseInt(checkEnv("RATE_LIMIT", "100", env)),
    minBlockNum: Number.parseInt(checkEnv("MIN_BLOCK_NUMBER", "0", env)),
    // No default: the factory is resolved by name only when DNS_API_URL is set explicitly,
    // and only when FACTORY_PROGRAM is not.
    dnsApiUrl,
    dnsProgramName: env.DNS_PROGRAM_NAME || "tokenator.club",
    // MAX_TRANSFER_RECIPIENTS of earlier versions is ignored: every recipient of a
    // TransferredToUsers event is indexed (a cap left balances the chain does not have).
    ignoredTransferRecipientCap: Boolean(env.MAX_TRANSFER_RECIPIENTS?.trim()),
    gateway: env.SQUID_GATEWAY,
  };
}

export type Config = ReturnType<typeof loadConfig>;

/** One line for the startup log: which programs this indexer trusts. */
export function describeConfig(c: Config): string {
  const factory = c.factoryProgram
    ? `${c.factoryPrograms.join(", ")} (FACTORY_PROGRAM, DNS not used)`
    : `resolved by DNS name "${c.dnsProgramName}" at ${c.dnsApiUrl}, pinned after the first answer`;
  const ignored = c.ignoredTransferRecipientCap
    ? "; MAX_TRANSFER_RECIPIENTS is ignored, every recipient is indexed"
    : "";
  const wvara = c.wvaraProgram
    ? `${c.wvaraProgram} (pause, exit and role events indexed, each an ALERT)`
    : "not monitored (WVARA_PROGRAM unset)";
  return `[config] launchpad: ${c.launchpadProgram ?? "disabled"}; factory: ${factory}${ignored}; wVARA: ${wvara}`;
}

function loadConfigOrExit(): Config {
  try {
    return loadConfig();
  } catch (e) {
    if (e instanceof ConfigError) {
      console.error(`[config] ${e.message}`);
      process.exit(1);
    }
    throw e;
  }
}

export const config = loadConfigOrExit();
