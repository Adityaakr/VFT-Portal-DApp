import { Event } from "../processor";
import { DnsEventsParser } from "./dns.events";
import { isProgramId } from "../config";

const FETCH_INTERVAL = 1000 * 60 * 5; // 5 minutes
const FETCH_TIMEOUT = 5000;
// After a failed lookup the name is not asked for again this long, so an outage costs one
// timeout, not one per batch.
const RETRY_COOLDOWN = 1000 * 60;

export class DnsService {
  private dnsContract: string | null = null;
  private nameToAddressMap: Map<string, string> = new Map();
  private failedAt: Map<string, number> = new Map();
  private parser = new DnsEventsParser();

  /** `dnsApiUrl` undefined: the service is disabled and never touches the network. */
  constructor(private readonly dnsApiUrl: string | undefined) {}

  get enabled(): boolean {
    return Boolean(this.dnsApiUrl);
  }

  async init() {
    console.log(`[dns] init`);
    await this.parser.init();
    console.log(`[dns] init: parser initialized`);
    await this.fetchContractAddress();
    // The timer must not keep the process alive, and a failed refresh must not reject.
    setInterval(() => void this.fetchContractAddress(), FETCH_INTERVAL).unref();
  }

  private async fetchJson<T>(path: string): Promise<T> {
    const response = await fetch(`${this.dnsApiUrl}${path}`, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT),
    });
    if (!response.ok) {
      throw new Error(`[dns] ${path}: HTTP ${response.status}`);
    }
    return (await response.json()) as T;
  }

  /** Never throws: an outage keeps the last known contract address. */
  private async fetchContractAddress() {
    try {
      console.log(`[dns] fetching contract address`);
      const data = await this.fetchJson<{ contract?: unknown }>(
        `/api/dns/contract`
      );
      const contract = String(data?.contract ?? "").toLowerCase();
      if (!isProgramId(contract)) {
        throw new Error(`[dns] invalid contract address in the response`);
      }
      this.dnsContract = contract;
      console.log(`[dns] contract address fetched: ${this.dnsContract}`);
    } catch (e) {
      console.warn(
        `[dns] contract address fetch failed, keeping ${this.dnsContract}`,
        e
      );
    }
  }

  /** Undefined when disabled or while a failed lookup is cooling down. */
  async getAddressByName(name: string): Promise<string | undefined> {
    if (!this.enabled) {
      return undefined;
    }
    const cachedAddress = this.nameToAddressMap.get(name);
    if (cachedAddress) {
      return cachedAddress;
    }
    const failedAt = this.failedAt.get(name);
    if (failedAt !== undefined && Date.now() - failedAt < RETRY_COOLDOWN) {
      return undefined;
    }
    console.log(`[dns] getAddressByName: fetching address for ${name}`);
    try {
      const data = await this.fetchJson<{ address?: unknown }>(
        `/api/dns/by_name/${encodeURIComponent(name)}`
      );
      const address = String(data?.address ?? "").toLowerCase();
      if (!isProgramId(address)) {
        throw new Error(`[dns] Address not found for ${name}`);
      }
      console.log(
        `[dns] getAddressByName: address for ${name} fetched: ${address}`
      );
      this.failedAt.delete(name);
      this.nameToAddressMap.set(name, address);
      return address;
    } catch (e) {
      this.failedAt.set(name, Date.now());
      throw e;
    }
  }

  async handleEvent(event: Event) {
    if (!this.dnsContract) {
      throw new Error("[dns] DNS contract not initialized");
    }
    const {
      message: { source, payload },
    } = event.args;
    if (source !== this.dnsContract) {
      return;
    }
    const dnsEvent = this.parser.getDnsEvent(payload);
    if (!dnsEvent) {
      return;
    }
    console.log(
      `[dns] ${dnsEvent.type} event detected, program id: ${dnsEvent.name} -> ${dnsEvent.program}`
    );
    this.nameToAddressMap.set(dnsEvent.name, dnsEvent.program);
    return {
      name: dnsEvent.name,
      address: dnsEvent.program,
    };
  }
}

let instance: DnsService | null = null;

export async function getDnsService(
  dnsApiUrl: string | undefined
): Promise<DnsService> {
  if (instance) {
    return instance;
  }
  instance = new DnsService(dnsApiUrl);
  if (!instance.enabled) return instance;
  try {
    await instance.init();
  } catch (e) {
    console.warn(`[dns] init failed, continuing without DNS`, e);
  }
  return instance;
}
