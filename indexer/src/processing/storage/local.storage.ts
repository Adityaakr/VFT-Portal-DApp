import { AccountBalance, AdminChange, Coin, CurveCandle, CurveLaunch, Factory } from "../../model";
import { Store } from "@subsquid/typeorm-store";
import { In } from "typeorm";
import { IStorage } from "./storage.inteface";
import { readFileSync } from "fs";
import { config } from "../../config";

let storage: LocalStorage | undefined;

/** Resolves the factory address when FACTORY_PROGRAM is not set (opt-in DNS lookup). */
export type FactoryResolver = () => Promise<string | undefined>;

// Addresses per query, well under the Postgres limit of 65535 bind parameters.
const BALANCES_CHUNK = 1000;

export async function getLocalStorage(
  store: Store,
  resolveFactory?: FactoryResolver
): Promise<LocalStorage> {
  if (storage === undefined) {
    storage = new LocalStorage(store, resolveFactory);
  }
  storage.setStore(store);
  // A failed init (no factory address yet, a changed launchpad id) is retried, never skipped.
  await storage.waitInit();
  return storage;
}

const factoryMeta = readFileSync("./assets/factory.meta.txt", "utf8");
const coinMeta = readFileSync("./assets/coin.meta.txt", "utf8");

export class LocalStorage implements IStorage {
  private initialized = false;
  private factory: Factory | undefined;
  // address -> Coin (per batch)
  private coins: Record<string, Coin> = {};
  // Every coin id this process has seen, for good: a superset of the coin table (a coin is never
  // taken out, so a rolled-back removal cannot hide it). Any program on the chain can send events
  // to the zero address; a source outside this set costs no query.
  private knownCoins = new Set<string>();
  // Coins removed in this batch: the row is still in the database until the batch is saved.
  private removedCoins = new Set<string>();
  // address-coin -> AccountBalance
  private accounts: Record<string, AccountBalance> = {};
  // token -> CurveLaunch, candle id -> CurveCandle (per batch, like `accounts`)
  private launches: Record<string, CurveLaunch> = {};
  private candles: Record<string, CurveCandle> = {};
  // change id -> AdminChange (per batch)
  private adminChanges: Record<string, AdminChange> = {};

  constructor(
    private store: Store,
    private readonly resolveFactory?: FactoryResolver
  ) {}

  async waitInit() {
    if (this.initialized) {
      return;
    }
    await this.loadEntities();
    this.initialized = true;
  }

  getFactory(): Factory {
    return this.factory!;
  }

  setFactory(factory: Factory) {
    this.factory = factory;
  }

  setStore(store: Store) {
    this.store = store;
    this.coins = {};
    this.removedCoins = new Set();
    this.accounts = {};
    this.launches = {};
    this.candles = {};
    this.adminChanges = {};
  }

  async getCoin(address: string): Promise<Coin | undefined> {
    if (this.coins[address] !== undefined) {
      return this.coins[address];
    }
    if (this.removedCoins.has(address) || !this.knownCoins.has(address)) {
      return undefined;
    }
    return this.store.findOne(Coin, { where: { id: address } });
  }

  async getByMemeId(memeId: string, factoryProgram: string): Promise<Coin | undefined> {
    // A coin created earlier in this batch is not stored yet.
    const pending = Object.values(this.coins).find(
      (c) => c.memeId === memeId && c.factoryProgram === factoryProgram
    );
    if (pending) return pending;
    const stored = await this.store.findOne(Coin, { where: { memeId, factoryProgram } });
    return stored && !this.removedCoins.has(stored.id) ? stored : undefined;
  }

  async updateCoin(coin: Coin): Promise<void> {
    this.coins[coin.id] = coin;
    this.knownCoins.add(coin.id);
    this.removedCoins.delete(coin.id);
  }

  async removeCoin(coin: Coin): Promise<void> {
    delete this.coins[coin.id];
    this.removedCoins.add(coin.id);
  }

  async getAccountBalance(
    address: string,
    contract: string
  ): Promise<AccountBalance | undefined> {
    const key = `${address}-${contract}`;
    if (this.accounts[key] !== undefined) {
      return this.accounts[key];
    }
    return this.store.findOne(AccountBalance, {
      where: { address, coin: { id: contract } },
    });
  }

  async getAccountBalances(
    addresses: string[],
    contract: string
  ): Promise<Map<string, AccountBalance>> {
    const found = new Map<string, AccountBalance>();
    const missing: string[] = [];
    for (const address of new Set(addresses)) {
      const cached = this.accounts[`${address}-${contract}`];
      if (cached !== undefined) {
        found.set(address, cached);
      } else {
        missing.push(address);
      }
    }
    for (let i = 0; i < missing.length; i += BALANCES_CHUNK) {
      const rows = await this.store.find(AccountBalance, {
        where: {
          address: In(missing.slice(i, i + BALANCES_CHUNK)),
          coin: { id: contract },
        },
      });
      for (const row of rows) {
        found.set(row.address, row);
      }
    }
    return found;
  }

  async updateAccountBalance(balance: AccountBalance): Promise<void> {
    const key = `${balance.address}-${balance.coin.id}`;
    this.accounts[key] = balance;
  }

  async getCurveLaunch(token: string): Promise<CurveLaunch | undefined> {
    if (this.launches[token] !== undefined) return this.launches[token];
    const found = await this.store.findOne(CurveLaunch, { where: { id: token }, relations: { coin: true } });
    if (found) this.launches[token] = found;
    return found;
  }

  updateCurveLaunch(launch: CurveLaunch): void {
    this.launches[launch.id] = launch;
  }

  async getCurveCandle(id: string): Promise<CurveCandle | undefined> {
    if (this.candles[id] !== undefined) return this.candles[id];
    const found = await this.store.findOne(CurveCandle, { where: { id } });
    if (found) this.candles[id] = found;
    return found;
  }

  updateCurveCandle(candle: CurveCandle): void {
    this.candles[candle.id] = candle;
  }

  async getAdminChange(id: string): Promise<AdminChange | undefined> {
    if (this.adminChanges[id] !== undefined) return this.adminChanges[id];
    const found = await this.store.findOne(AdminChange, { where: { id } });
    if (found) this.adminChanges[id] = found;
    return found;
  }

  updateAdminChange(change: AdminChange): void {
    this.adminChanges[change.id] = change;
  }

  private async loadEntities() {
    await Promise.all([this.loadFactory(), this.loadCoins()]);
  }

  private async loadFactory() {
    let factory = await this.store.findOne(Factory, { where: {} });
    const existed = factory !== undefined;

    if (!factory) {
      const address = config.factoryProgram ?? (await this.resolveFactory?.());
      if (!address) {
        throw new Error(
          `[storage] no factory address: set FACTORY_PROGRAM (the DNS lookup of "${config.dnsProgramName}" returned nothing)`
        );
      }
      factory = new Factory({
        id: address,
        address,
        meta: factoryMeta,
        coinMeta: coinMeta,
      });
      await this.store.save(factory);
    }

    await this.checkFactoryPrograms(factory);
    await this.checkLaunchpadProgram(factory, existed);
    this.factory = factory;
  }

  /**
   * With FACTORY_PROGRAM set, only the factories it lists are indexed. A database also records
   * the factory it was first indexed with (`id`) and the last address an earlier version took
   * from DNS (`address`); dropping either one silently would stop indexing the Classic tokens
   * that factory still creates. So every recorded factory must be listed in FACTORY_PROGRAM, or
   * in FACTORY_PROGRAM_RETIRED when it is dropped on purpose; otherwise refuse to start.
   */
  private async checkFactoryPrograms(factory: Factory) {
    const listed = config.factoryPrograms;
    if (listed.length === 0) return; // DNS mode: the first answer is pinned (EntitiesService)
    const retired = config.retiredFactoryPrograms;
    const recorded = [...new Set([factory.id, factory.address])];
    const missing = recorded.filter((id) => !listed.includes(id) && !retired.includes(id));
    if (missing.length > 0) {
      const message =
        `[storage] this database has indexed factory ${missing.join(" and ")}, which ` +
        `FACTORY_PROGRAM (${listed.join(",")}) does not list: its new Classic tokens would no ` +
        `longer be indexed. If it is still live, add it: ` +
        `FACTORY_PROGRAM=${[...listed, ...missing].join(",")}. If it is retired on purpose, ` +
        `set FACTORY_PROGRAM_RETIRED=${[...retired, ...missing].join(",")}.`;
      console.error(message);
      throw new Error(message);
    }
    if (!listed.includes(factory.address)) {
      console.warn(
        `[storage] factory address ${factory.address} is retired (FACTORY_PROGRAM_RETIRED); ` +
          `the factory row now names ${listed[0]}`
      );
      factory.address = listed[0];
      await this.store.save(factory);
    }
  }

  /**
   * The launchpad id this database was first indexed with is kept on the factory row. Blocks
   * already processed are never read again, so with another id (or none) the launchpad events
   * of those blocks would be missing for good: refuse to run instead.
   */
  private async checkLaunchpadProgram(factory: Factory, existed: boolean) {
    const configured = config.launchpadProgram;
    const recorded = factory.launchpadProgram;
    if (recorded) {
      if (recorded !== configured) {
        const message =
          `[storage] LAUNCHPAD_PROGRAM changed: this database was indexed with ${recorded}, ` +
          `now it is ${configured ?? "not set"}. Events of the new program in blocks already ` +
          `processed would be missing. Set LAUNCHPAD_PROGRAM=${recorded} again, or index the ` +
          `new program into an empty database.`;
        console.error(message);
        throw new Error(message);
      }
      return;
    }
    if (!configured) {
      return;
    }
    if (existed) {
      console.warn(
        `[storage] LAUNCHPAD_PROGRAM ${configured} is recorded on a database that already has ` +
          `indexed blocks: launchpad events before the current block are not indexed.`
      );
    }
    factory.launchpadProgram = configured;
    await this.store.save(factory);
  }

  private async loadCoins() {
    const coins = await this.store.find(Coin, { where: {} });
    for (const entity of coins) {
      this.coins[entity.id] = entity;
      this.knownCoins.add(entity.id);
    }
  }
}
