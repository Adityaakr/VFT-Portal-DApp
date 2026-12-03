import { AccountBalance, Coin, CurveCandle, CurveLaunch, Factory } from "../../model";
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
  // address -> Coin
  private coins: Record<string, Coin> = {};
  // address-coin -> AccountBalance
  private accounts: Record<string, AccountBalance> = {};
  // token -> CurveLaunch, candle id -> CurveCandle (per batch, like `accounts`)
  private launches: Record<string, CurveLaunch> = {};
  private candles: Record<string, CurveCandle> = {};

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
    this.accounts = {};
    this.launches = {};
    this.candles = {};
  }

  async getCoin(address: string): Promise<Coin | undefined> {
    if (this.coins[address] !== undefined) {
      return this.coins[address];
    }
    return this.store.findOne(Coin, { where: { id: address } });
  }

  async getByMemeId(memeId: string): Promise<Coin | undefined> {
    return this.store.findOne(Coin, { where: { memeId } });
  }

  async updateCoin(coin: Coin): Promise<void> {
    this.coins[coin.id] = coin;
  }

  async removeCoin(coin: Coin): Promise<void> {
    delete this.coins[coin.id];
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

    await this.checkLaunchpadProgram(factory, existed);
    this.factory = factory;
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
    }
  }
}
