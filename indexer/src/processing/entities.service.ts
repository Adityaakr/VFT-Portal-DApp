import {
  AccountBalance,
  AdminChange,
  BridgeEvent,
  Coin,
  CurveCandle,
  CurveLaunch,
  CurveTrade,
  Factory,
  MemcoinFactoryEvent,
  Transfer,
} from "../model";
import { randomUUID } from "node:crypto";
import { IStorage } from "./storage/storage.inteface";
import { BatchService } from "./batch.service";
import { NullAddress } from "../consts";
import { DnsService } from "../dns/dns.service";
import { config } from "../config";
import { toRawJson } from "../sanitize";

// A refused DNS answer is reported once per process, not once per batch.
const dnsChangeReported = new Set<string>();

export class EntitiesService {
  constructor(
    private readonly storage: IStorage,
    private readonly batchService: BatchService,
    private readonly dnsService: DnsService
  ) {}

  async init() {
    // FACTORY_PROGRAM: the listed factories are checked against the database at startup
    // (LocalStorage.checkFactoryPrograms); DNS is not asked.
    if (config.factoryProgram || !this.dnsService.enabled) return;
    const factory = this.storage.getFactory();
    try {
      const dnsAddress = await this.dnsService.getAddressByName(
        config.dnsProgramName
      );
      // DNS mode: the factory learnt on the first run is pinned. A different answer later is
      // never applied (a compromised or spoofed DNS service would otherwise choose which
      // program may create coins); switching factories takes FACTORY_PROGRAM.
      if (dnsAddress && !this.isFactory(dnsAddress) && !dnsChangeReported.has(dnsAddress)) {
        dnsChangeReported.add(dnsAddress);
        console.error(
          `[entities] DNS names factory ${dnsAddress}, but this database is pinned to ` +
            `${factory.address}; the DNS answer is ignored. To index another factory, set ` +
            `FACTORY_PROGRAM=${[...new Set([factory.id, factory.address, dnsAddress])].join(",")}`
        );
      }
    } catch (e) {
      // An unreachable DNS API must not stop indexing; keep the known address.
      console.warn(`[entities] DNS lookup failed, keeping ${factory.address}`, e);
    }
  }

  /** Whether `source` is a factory this indexer accepts events from. */
  isFactory(source: string): boolean {
    if (config.factoryProgram) {
      return config.factoryPrograms.includes(source);
    }
    const factory = this.storage.getFactory();
    return factory.address === source || factory.id === source;
  }

  async saveAll() {
    await this.batchService.saveAll();
  }

  getFactory(): Factory {
    return this.storage.getFactory();
  }

  setFactory(factory: Factory) {
    this.storage.setFactory(factory);
    this.batchService.addFactory(factory);
  }

  async getCoin(contract: string) {
    return this.storage.getCoin(contract);
  }

  /** The coin `factoryProgram` created as `memeId` (RCE-05). */
  async getCoinByMemeId(memeId: string, factoryProgram: string) {
    return this.storage.getByMemeId(memeId, factoryProgram);
  }

  async removeCoin(coin: Coin) {
    await this.storage.removeCoin(coin);
    this.batchService.removeCoin(coin);
  }

  async getAccountBalance(
    address: string,
    coin: Coin
  ): Promise<AccountBalance> {
    const accountBalance = await this.storage.getAccountBalance(
      address,
      coin.id
    );
    if (accountBalance === undefined) {
      return new AccountBalance({
        id: randomUUID(),
        address,
        coin,
        balance: BigInt(0),
      });
    }
    console.log(
      `[getAccountBalance] ${address} ${coin.id} ${accountBalance.balance}`
    );
    return new AccountBalance({ ...accountBalance, coin });
  }

  /**
   * The balances of many addresses with one query. Addresses without a stored balance get a
   * new zero one, as in `getAccountBalance`.
   */
  async getAccountBalances(
    addresses: string[],
    coin: Coin
  ): Promise<Map<string, AccountBalance>> {
    const stored = await this.storage.getAccountBalances(addresses, coin.id);
    const balances = new Map<string, AccountBalance>();
    for (const address of addresses) {
      const accountBalance = stored.get(address);
      balances.set(
        address,
        accountBalance === undefined
          ? new AccountBalance({
              id: randomUUID(),
              address,
              coin,
              balance: BigInt(0),
            })
          : new AccountBalance({ ...accountBalance, coin })
      );
    }
    return balances;
  }

  async setCoin(coin: Coin) {
    await this.storage.updateCoin(coin);
    this.batchService.addCoinUpdate(coin);
  }

  addTransfer(transfer: Transfer) {
    this.batchService.addTransfer(transfer);
  }

  async setAccountBalance(balance: AccountBalance) {
    if (balance.address !== NullAddress) {
      console.log(
        `[setAccountBalance] ${balance.address} ${balance.coin.id} ${balance.balance}`
      );
      await this.storage.updateAccountBalance(balance);
      this.batchService.addBalanceUpdate(balance);
    }
  }

  async getCurveLaunch(token: string): Promise<CurveLaunch | undefined> {
    return this.storage.getCurveLaunch(token);
  }

  setCurveLaunch(launch: CurveLaunch) {
    this.storage.updateCurveLaunch(launch);
    this.batchService.addCurveLaunch(launch);
  }

  addCurveTrade(trade: CurveTrade) {
    this.batchService.addCurveTrade(trade);
  }

  async getCurveCandle(id: string): Promise<CurveCandle | undefined> {
    return this.storage.getCurveCandle(id);
  }

  setCurveCandle(candle: CurveCandle) {
    this.storage.updateCurveCandle(candle);
    this.batchService.addCurveCandle(candle);
  }

  /** A launchpad admin change (H-03), keyed by the program's change id. */
  async getAdminChange(id: string): Promise<AdminChange | undefined> {
    return this.storage.getAdminChange(id);
  }

  setAdminChange(change: AdminChange) {
    this.storage.updateAdminChange(change);
    this.batchService.addAdminChange(change);
  }

  /** A wVARA pause, exit or role change (H-04); its id makes a replayed block overwrite it. */
  addBridgeEvent(event: BridgeEvent) {
    this.batchService.addBridgeEvent(event);
  }

  /** `raw` is the decoded event itself; it is serialized, stripped and capped here. */
  async addEvent(
    event: Omit<MemcoinFactoryEvent, "factory" | "id" | "raw"> & { raw: unknown }
  ) {
    const entity = new MemcoinFactoryEvent({
      ...event,
      raw: toRawJson(event.raw),
      id: randomUUID(),
      factory: this.storage.getFactory(),
    } as MemcoinFactoryEvent);
    this.batchService.addEvent(entity);
  }
}
