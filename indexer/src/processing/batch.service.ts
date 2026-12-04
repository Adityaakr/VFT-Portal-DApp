import { Store } from "@subsquid/typeorm-store";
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

/**
 * Rows to write at the end of a batch. Updated entities are keyed by id, so an entity touched
 * many times is written once with its last state, and recording an update costs O(1) whatever
 * the size of the batch (catch-up and re-index batches touch many thousands of rows).
 */
export class BatchService {
  private factory: Factory | null = null;
  private coins = new Map<string, Coin>();
  private transfers: Transfer[] = [];
  private events: MemcoinFactoryEvent[] = [];
  private bridgeEvents = new Map<string, BridgeEvent>();
  private accountBalances = new Map<string, AccountBalance>();
  private curveLaunches = new Map<string, CurveLaunch>();
  private curveTrades = new Map<string, CurveTrade>();
  private curveCandles = new Map<string, CurveCandle>();
  private adminChanges = new Map<string, AdminChange>();

  private coinsToRemove: Coin[] = [];

  constructor(private readonly store: Store) {}

  async saveAll() {
    await this.store.save([...this.coins.values()]);
    if (this.factory) {
      await this.store.save(this.factory);
    }
    // Launches reference coins; trades and candles reference launches.
    await this.store.save([...this.curveLaunches.values()]);
    await this.store.save([...this.curveTrades.values()]);
    await this.store.save([...this.curveCandles.values()]);
    await Promise.all([
      this.store.save([...this.accountBalances.values()]),
      this.store.save(this.transfers),
      this.store.save(this.events),
      this.store.save([...this.bridgeEvents.values()]),
      this.store.save([...this.adminChanges.values()]),
    ]);
    if (this.coinsToRemove.length) {
      await Promise.all(
        this.coinsToRemove.map(async (c) => {
          const transfers = await this.store.find(Transfer, {
            where: { coin: c },
          });
          const balances = await this.store.find(AccountBalance, {
            where: { coin: c },
          });
          await Promise.all([
            this.store.remove(transfers),
            this.store.remove(balances),
            this.store.remove(c),
          ]);
        })
      );
    }
    this.clearAll();
  }

  clearAll() {
    this.coins = new Map();
    this.transfers = [];
    this.events = [];
    this.bridgeEvents = new Map();
    this.accountBalances = new Map();
    this.coinsToRemove = [];
    this.curveLaunches = new Map();
    this.curveTrades = new Map();
    this.curveCandles = new Map();
    this.adminChanges = new Map();
    this.factory = null;
  }

  addCurveLaunch(launch: CurveLaunch) {
    this.curveLaunches.set(launch.id, launch);
  }

  addCurveTrade(trade: CurveTrade) {
    this.curveTrades.set(trade.id, trade);
  }

  addCurveCandle(candle: CurveCandle) {
    this.curveCandles.set(candle.id, candle);
  }

  addAdminChange(change: AdminChange) {
    this.adminChanges.set(change.id, change);
  }

  addCoinUpdate(coin: Coin) {
    this.coins.set(coin.id, coin);
  }

  addBalanceUpdate(balance: AccountBalance) {
    this.accountBalances.set(balance.id, balance);
  }

  addTransfer(transfer: Transfer) {
    this.transfers.push(transfer);
  }

  addEvent(event: MemcoinFactoryEvent) {
    this.events.push(event);
  }

  addBridgeEvent(event: BridgeEvent) {
    this.bridgeEvents.set(event.id, event);
  }

  addFactory(factory: Factory) {
    this.factory = factory;
  }

  removeCoin(coin: Coin) {
    this.coinsToRemove.push(coin);
  }
}
