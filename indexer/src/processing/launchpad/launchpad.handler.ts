import { EntitiesService } from "../entities.service";
import { EventInfo } from "../event-info.type";
import {
  AdminChange,
  AdminChangeStatus,
  Coin,
  CoinKind,
  CurveCandle,
  CurveLaunch,
  CurveStatus,
  CurveTrade,
} from "../../model";
import {
  AdminAcceptedEvent,
  ChangeQueuedEvent,
  ChangeResolvedEvent,
  GraduatedEvent,
  GraduationFailedEvent,
  GraduationRetryEvent,
  GraduationStateChangedEvent,
  GraduationStepEvent,
  LaunchedEvent,
  LaunchpadEvent,
  LaunchpadEventType,
  LpBurnDeferredEvent,
  LpBurnedEvent,
  ReadyEvent,
  ReclaimedEvent,
  ReclaimedPaidEvent,
  TradeEvent,
} from "../../types/launchpad.events";
import {
  sanitizeDescription,
  sanitizeName,
  sanitizeReason,
  sanitizeSymbol,
  sanitizeUrl,
  toRawJson,
} from "../../sanitize";

/** The program's LaunchState variants and the status each is indexed as (RCA-11). */
export const LAUNCH_STATE_STATUS: Record<string, CurveStatus> = {
  Trading: CurveStatus.TRADING,
  Ready: CurveStatus.READY,
  Graduating: CurveStatus.GRADUATING,
  Graduated: CurveStatus.GRADUATED,
  Failed: CurveStatus.FAILED,
  Aborted: CurveStatus.ABORTED,
  Stuck: CurveStatus.POOL_STUCK,
};

/** Candle bucket sizes in seconds. */
export const CANDLE_INTERVALS = [60, 300, 3600, 86400];

/** Deterministic ids so a replayed block overwrites instead of duplicating. */
export const tradeId = (token: string, seq: number) => `${token}-${seq}`;
export const candleId = (token: string, interval: number, bucketStartMs: number) =>
  `${token}-${interval}-${bucketStartMs}`;

export const bucketStart = (timestamp: Date, intervalSeconds: number) => {
  const size = intervalSeconds * 1000;
  return new Date(Math.floor(timestamp.getTime() / size) * size);
};

export const progressBps = (sold: bigint, curveSupply: bigint) =>
  curveSupply === 0n ? 0 : Number((sold * 10_000n) / curveSupply);

/**
 * The launchpad's timelock (service.rs): a change queued at block b has eta = b + ADMIN_DELAY_BLOCKS
 * and can be applied while eta <= block < eta + ADMIN_GRACE_BLOCKS (14 days of 28 800 blocks).
 */
export const ADMIN_GRACE_BLOCKS = 14 * 28_800;
/** Longest AdminChange.change stored; the largest variant (Gas) is about 300 characters. */
export const MAX_CHANGE_JSON_LENGTH = 512;
const U32_MAX = 2 ** 32 - 1;
const saturatingAddU32 = (a: number, b: number) => Math.min(a + b, U32_MAX);

/** The program's bps_of: `supply * bps / 10_000`, rounded down. */
export const bpsOf = (supply: bigint, bps: number) => (supply * BigInt(bps)) / 10_000n;

/**
 * The launch terms of Launched (M-05, M-09) and the caps the program derives from them at the
 * same block (service.rs, launch): snipe_until = created_at + snipe_window_blocks (saturating),
 * the window's end if buys are never paused (its clock stops while they are, so the program's
 * `LaunchInfo` may give a later end, G3 N-4), snipe_max_tokens (each wallet's total in the
 * window) and creator_max_tokens = bps_of(curve_supply, bps). Launched is emitted in the
 * execution that reads created_at, so its block is created_at. Terms an event lacks stay null.
 */
export function launchTerms(event: LaunchedEvent, block: number) {
  const known = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v);
  const terms = {
    launchFeeVara: typeof event.launchFeeVara === "bigint" ? event.launchFeeVara : null,
    createdAtBlock: block,
    snipeWindowBlocks: null as number | null,
    snipeMaxBuyBps: null as number | null,
    creatorMaxBps: null as number | null,
    snipeUntilBlock: null as number | null,
    snipeMaxTokens: null as bigint | null,
    creatorMaxTokens: null as bigint | null,
  };
  if (known(event.snipeWindowBlocks) && known(event.snipeMaxBuyBps) && known(event.creatorMaxBps)) {
    terms.snipeWindowBlocks = event.snipeWindowBlocks;
    terms.snipeMaxBuyBps = event.snipeMaxBuyBps;
    terms.creatorMaxBps = event.creatorMaxBps;
    terms.snipeUntilBlock = saturatingAddU32(block, event.snipeWindowBlocks);
    terms.snipeMaxTokens = bpsOf(event.curveSupply, event.snipeMaxBuyBps);
    terms.creatorMaxTokens = bpsOf(event.curveSupply, event.creatorMaxBps);
  }
  return terms;
}

/** Folds one trade into an existing candle (or opens a new one). Pure, for testing. */
export function foldCandle(
  candle: Pick<CurveCandle, "open" | "high" | "low" | "close" | "volumeVara" | "trades"> | undefined,
  price: bigint,
  vara: bigint
) {
  if (!candle) {
    return { open: price, high: price, low: price, close: price, volumeVara: vara, trades: 1 };
  }
  return {
    open: candle.open,
    high: price > candle.high ? price : candle.high,
    low: price < candle.low ? price : candle.low,
    close: price,
    volumeVara: candle.volumeVara + vara,
    trades: candle.trades + 1,
  };
}

export class LaunchpadHandler {
  /**
   * The ChangeCancelled events of the current block with no other launchpad event after them.
   * AcceptAdmin emits one ChangeCancelled per change it drops, then AdminAccepted, in one
   * execution: those are the changes marked DROPPED. A handler lives for one batch, and a batch
   * holds whole blocks.
   */
  private cancelRun: { block: number; ids: string[] } | undefined;

  constructor(private readonly launchpadAddress: string) {}

  async handle(event: LaunchpadEvent, info: EventInfo, store: EntitiesService) {
    if (event.type !== LaunchpadEventType.ChangeCancelled && event.type !== LaunchpadEventType.AdminAccepted) {
      this.cancelRun = undefined;
    }
    switch (event.type) {
      case LaunchpadEventType.Launched:
        return this.onLaunched(event, info, store);
      case LaunchpadEventType.Bought:
      case LaunchpadEventType.Sold:
        return this.onTrade(event, info, store);
      case LaunchpadEventType.Ready:
        return this.onReady(event, info, store);
      case LaunchpadEventType.TradeStuck:
        return this.setStatus(event.token, CurveStatus.STUCK, info, store, [CurveStatus.TRADING]);
      case LaunchpadEventType.Reconciled:
        // A reconciled completing buy has already emitted Ready; only undo STUCK.
        return this.setStatus(event.token, CurveStatus.TRADING, info, store, [CurveStatus.STUCK]);
      case LaunchpadEventType.GraduationStep:
        return this.onStep(event, info, store);
      case LaunchpadEventType.GraduationFailed:
        return this.onFailed(event, info, store);
      case LaunchpadEventType.GraduationRetry:
        return this.onRetry(event, info, store);
      case LaunchpadEventType.GraduationStateChanged:
        return this.onStateChanged(event, info, store);
      case LaunchpadEventType.Graduated:
        return this.onGraduated(event, info, store);
      case LaunchpadEventType.LpBurnDeferred:
        return this.onLpBurnDeferred(event, info, store);
      case LaunchpadEventType.LpBurned:
        return this.onLpBurned(event, info, store);
      case LaunchpadEventType.Unwound:
        return this.setStatus(event.token, CurveStatus.ABORTED, info, store);
      case LaunchpadEventType.Reclaimed:
        return this.onReclaimed(event, info, store);
      case LaunchpadEventType.ReclaimedPaid:
        return this.onReclaimedPaid(event, info, store);
      case LaunchpadEventType.ChangeQueued:
        return this.onChangeQueued(event, info, store);
      case LaunchpadEventType.ChangeApplied:
        return this.resolveChange(event, AdminChangeStatus.APPLIED, info, store);
      case LaunchpadEventType.ChangeCancelled:
        if (this.cancelRun?.block !== info.blockNumber) this.cancelRun = { block: info.blockNumber, ids: [] };
        this.cancelRun.ids.push(event.id);
        return this.resolveChange(event, AdminChangeStatus.CANCELLED, info, store);
      case LaunchpadEventType.AdminAccepted:
        return this.onAdminAccepted(event, info, store);
      default:
        // FeesClaimed, PayoutClaimed, ConfigUpdated, AdminNominated and BuysPausedSet are kept
        // in the raw event log (MemcoinFactoryEvent) only.
        return;
    }
  }

  private async onLaunched(event: LaunchedEvent, info: EventInfo, store: EntitiesService) {
    if (await store.getCoin(event.token)) {
      console.warn(`[launchpad] ${event.token}: coin already exists`);
      return;
    }
    const totalSupply = event.curveSupply + event.poolTokens;
    // The Coin row and the launchpad's balance come from here. The token's own Initialized comes
    // before Launched (from its constructor, while no Coin row exists) and is never booked: see
    // coin/token-events.handler.ts. Without the Coin row every later Transfer from this token
    // would be dropped by main.ts.
    const coin = new Coin({
      id: event.token,
      memeId: `curve-${event.token}`,
      factoryProgram: this.launchpadAddress,
      name: sanitizeName(event.name),
      symbol: sanitizeSymbol(event.symbol),
      decimals: event.decimals,
      description: sanitizeDescription(event.description),
      image: sanitizeUrl(event.image),
      initialSupply: totalSupply,
      maxSupply: totalSupply,
      circulatingSupply: totalSupply,
      minted: 0n,
      burned: 0n,
      holders: 0,
      distributed: 0n,
      admins: [this.launchpadAddress],
      adminCount: 1,
      screenshots: [],
      createdBy: event.creator,
      timestamp: info.timestamp,
      kind: CoinKind.CURVE,
      excludedHolders: [this.launchpadAddress],
      factory: store.getFactory(),
    });
    const launch = new CurveLaunch({
      id: event.token,
      coin,
      creator: event.creator,
      status: CurveStatus.TRADING,
      v0: event.v0,
      t0: event.t0,
      curveSupply: event.curveSupply,
      poolTokens: event.poolTokens,
      raiseTargetVara: event.raiseTargetVara,
      sold: 0n,
      escrow: 0n,
      priceE18: event.t0 === 0n ? 0n : (event.v0 * 10n ** 18n) / event.t0,
      progressBps: 0,
      volumeVara: 0n,
      feesVara: 0n,
      tradeCount: 0,
      lastSeq: 0,
      ...launchTerms(event, info.blockNumber),
      createdAt: info.timestamp,
      updatedAt: info.timestamp,
    });
    await store.setCoin(coin);
    store.setCurveLaunch(launch);
    const balance = await store.getAccountBalance(this.launchpadAddress, coin);
    balance.balance = totalSupply;
    await store.setAccountBalance(balance);
  }

  private async onTrade(event: TradeEvent, info: EventInfo, store: EntitiesService) {
    const launch = await store.getCurveLaunch(event.token);
    if (!launch) {
      console.warn(`[launchpad] trade for unknown launch ${event.token}`);
      return;
    }
    if (event.seq <= launch.lastSeq) {
      // Already applied (replayed range): trades and candles are keyed by seq, aggregates are not.
      return;
    }
    if (event.seq !== launch.lastSeq + 1) {
      // Gaps mean a missed event (or a reconcile that committed late); flag, never guess.
      console.warn(`[launchpad] ${event.token}: seq gap ${launch.lastSeq} -> ${event.seq}`);
    }
    store.addCurveTrade(
      new CurveTrade({
        id: tradeId(event.token, event.seq),
        launch,
        seq: event.seq,
        side: event.type === LaunchpadEventType.Bought ? "BUY" : "SELL",
        trader: event.trader,
        vara: event.vara,
        tokens: event.tokens,
        fee: event.fee,
        priceAfterE18: event.priceAfterE18,
        soldAfter: event.soldAfter,
        blockNumber: info.blockNumber,
        timestamp: info.timestamp,
      })
    );
    for (const interval of CANDLE_INTERVALS) {
      const start = bucketStart(info.timestamp, interval);
      const id = candleId(event.token, interval, start.getTime());
      const existing = await store.getCurveCandle(id);
      store.setCurveCandle(
        new CurveCandle({
          id,
          launch,
          interval,
          bucketStart: start,
          ...foldCandle(existing, event.priceAfterE18, event.vara),
        })
      );
    }
    launch.sold = event.soldAfter;
    launch.escrow = event.escrowAfter;
    launch.priceE18 = event.priceAfterE18;
    launch.progressBps = progressBps(event.soldAfter, launch.curveSupply);
    launch.volumeVara += event.vara;
    launch.feesVara += event.fee;
    launch.tradeCount += 1;
    launch.lastSeq = Math.max(launch.lastSeq, event.seq);
    launch.updatedAt = info.timestamp;
    store.setCurveLaunch(launch);
  }

  private async onReady(event: ReadyEvent, info: EventInfo, store: EntitiesService) {
    const launch = await store.getCurveLaunch(event.token);
    if (!launch) return;
    launch.status = CurveStatus.READY;
    launch.poolVara = event.poolVara;
    launch.escrow = event.escrow;
    launch.updatedAt = info.timestamp;
    store.setCurveLaunch(launch);
  }

  private async onStep(event: GraduationStepEvent, info: EventInfo, store: EntitiesService) {
    const launch = await store.getCurveLaunch(event.token);
    if (!launch) return;
    if (launch.status !== CurveStatus.GRADUATED) launch.status = CurveStatus.GRADUATING;
    launch.gradStep = event.step;
    launch.failReason = null;
    launch.updatedAt = info.timestamp;
    store.setCurveLaunch(launch);
  }

  private async onFailed(event: GraduationFailedEvent, info: EventInfo, store: EntitiesService) {
    const launch = await store.getCurveLaunch(event.token);
    if (!launch) return;
    // The launchpad emits retryable = false only when it parks the launch in LaunchState::Stuck
    // (the pair kept the pool); every other failure can be retried.
    launch.status = event.retryable ? CurveStatus.FAILED : CurveStatus.POOL_STUCK;
    launch.gradStep = event.step;
    launch.failReason = sanitizeReason(event.reason);
    launch.updatedAt = info.timestamp;
    store.setCurveLaunch(launch);
  }

  /**
   * RCA-11: the step was answered Retry: nothing left the launchpad and the launch is still
   * graduating. No failure is recorded and the unwind clock does not start, so a failure shown
   * before is cleared.
   */
  private async onRetry(event: GraduationRetryEvent, info: EventInfo, store: EntitiesService) {
    const launch = await store.getCurveLaunch(event.token);
    if (!launch) return;
    if (launch.status === CurveStatus.GRADUATED || launch.status === CurveStatus.ABORTED) return;
    launch.status = CurveStatus.GRADUATING;
    launch.gradStep = event.step;
    launch.failReason = null;
    launch.updatedAt = info.timestamp;
    store.setCurveLaunch(launch);
  }

  /** RCA-11: the program's state for the launch, as it stands after this message. */
  private async onStateChanged(
    event: GraduationStateChangedEvent,
    info: EventInfo,
    store: EntitiesService
  ) {
    const launch = await store.getCurveLaunch(event.token);
    if (!launch) return;
    const status = LAUNCH_STATE_STATUS[event.state];
    if (status === undefined) {
      console.warn(`[launchpad] ${event.token}: GraduationStateChanged to unknown state ${event.state}`);
      return;
    }
    // STUCK is Trading with a trade in flight; the program's state does not say so.
    if (!(status === CurveStatus.TRADING && launch.status === CurveStatus.STUCK)) launch.status = status;
    if (event.step !== null) launch.gradStep = event.step;
    if (status !== CurveStatus.FAILED && status !== CurveStatus.POOL_STUCK) launch.failReason = null;
    launch.updatedAt = info.timestamp;
    store.setCurveLaunch(launch);
  }

  private async onGraduated(event: GraduatedEvent, info: EventInfo, store: EntitiesService) {
    const launch = await store.getCurveLaunch(event.token);
    if (!launch) return;
    // Status flips to GRADUATED only here, never from progress.
    launch.status = CurveStatus.GRADUATED;
    launch.pair = event.pair;
    launch.poolVara = event.wvaraInPool;
    launch.lpBurned = event.lpBurned;
    launch.rolesRenounced = event.rolesRenounced;
    // P3-04: Graduated carries the deferral as it stands: still waiting, or already burned by a
    // BurnDeferredLp that ran between two Graduate steps (LpBurned came first).
    launch.lpBurnDeferred = Boolean(event.lpBurnDeferred);
    if (launch.lpBurnDeferred) launch.lpBurnDeferredAt ??= info.timestamp;
    launch.escrow = 0n;
    launch.graduatedAt = info.timestamp;
    launch.updatedAt = info.timestamp;
    store.setCurveLaunch(launch);
    const coin = await store.getCoin(event.token);
    if (coin) {
      if (!coin.excludedHolders.includes(event.pair)) {
        // The pair received its tokens during AddLiquidity, before this event named it, so the
        // transfer handler already counted it as a holder. Undo that once.
        const pairBalance = await store.getAccountBalance(event.pair, coin);
        if (pairBalance.balance > 0n && coin.holders > 0) coin.holders -= 1;
        coin.excludedHolders = [...coin.excludedHolders, event.pair];
      }
      coin.admins = event.rolesRenounced ? [] : coin.admins;
      coin.adminCount = event.rolesRenounced ? 0 : coin.adminCount;
      await store.setCoin(new Coin({ ...coin }));
    }
  }

  /** P3-04: BurnLp found the pair's LP token paused; the LP stays with the launchpad for now. */
  private async onLpBurnDeferred(event: LpBurnDeferredEvent, info: EventInfo, store: EntitiesService) {
    const launch = await store.getCurveLaunch(event.token);
    if (!launch) return;
    launch.lpBurnDeferred = true;
    launch.lpBurnDeferredAt = info.timestamp;
    launch.updatedAt = info.timestamp;
    store.setCurveLaunch(launch);
    console.warn(
      `[launchpad] ${event.token}: LP burn deferred, the LP token of pair ${event.pair} is paused; ` +
        `BurnDeferredLp burns it once RivrDEX resumes it`
    );
  }

  /**
   * P3-04: BurnDeferredLp sent the LP to the dead address. The program emits it only while the
   * burn is deferred and then clears the deferral, so an LpBurned the index has no deferral for
   * is a repeat and is not added again.
   */
  private async onLpBurned(event: LpBurnedEvent, info: EventInfo, store: EntitiesService) {
    const launch = await store.getCurveLaunch(event.token);
    if (!launch) return;
    if (launch.lpBurnDeferred !== true) {
      console.warn(`[launchpad] ${event.token}: LpBurned without a deferred burn on record; not added`);
      return;
    }
    launch.lpBurned = (launch.lpBurned ?? 0n) + event.lp;
    launch.lpBurnDeferred = false;
    launch.lpBurnedAt = info.timestamp;
    launch.updatedAt = info.timestamp;
    store.setCurveLaunch(launch);
  }

  /**
   * G3E-04: RCA-04's Reclaim booked pool VARA that RivrDEX returned after a write-off. The status
   * does not change here: the program emits GraduationStateChanged (or Unwound) for that.
   */
  private async onReclaimed(event: ReclaimedEvent, info: EventInfo, store: EntitiesService) {
    const launch = await store.getCurveLaunch(event.token);
    if (!launch) return;
    launch.reclaimedVara = (launch.reclaimedVara ?? 0n) + event.amount;
    launch.reclaimedAt = info.timestamp;
    launch.updatedAt = info.timestamp;
    store.setCurveLaunch(launch);
  }

  /** G3E-04: a holder's share of reclaimed VARA was paid (`ClaimReclaimed`). */
  private async onReclaimedPaid(event: ReclaimedPaidEvent, info: EventInfo, store: EntitiesService) {
    const launch = await store.getCurveLaunch(event.token);
    if (!launch) return;
    launch.reclaimedPaidVara = (launch.reclaimedPaidVara ?? 0n) + event.amount;
    launch.updatedAt = info.timestamp;
    store.setCurveLaunch(launch);
  }

  /** H-03: one row per queued change, and a log line for each. */
  private async onChangeQueued(event: ChangeQueuedEvent, info: EventInfo, store: EntitiesService) {
    const change = new AdminChange({
      id: event.id,
      kind: event.kind,
      change: toRawJson(event.change, MAX_CHANGE_JSON_LENGTH),
      eta: event.eta,
      expiresAt: saturatingAddU32(event.eta, ADMIN_GRACE_BLOCKS),
      status: AdminChangeStatus.QUEUED,
      queuedBlock: info.blockNumber,
      queuedAt: info.timestamp,
      queuedTx: info.txHash,
      resolvedBlock: null,
      resolvedAt: null,
      resolvedTx: null,
    });
    store.setAdminChange(change);
    console.warn(
      `[launchpad] ADMIN CHANGE QUEUED #${change.id} ${change.kind} ${change.change}: ` +
        `can be applied from block ${change.eta} to block ${change.expiresAt - 1} ` +
        `(queued at block ${info.blockNumber}, message ${info.txHash})`
    );
  }

  private async resolveChange(
    event: ChangeResolvedEvent,
    status: AdminChangeStatus,
    info: EventInfo,
    store: EntitiesService
  ) {
    const change = await store.getAdminChange(event.id);
    if (!change) {
      console.warn(`[launchpad] ${event.type} #${event.id}: no queued change with this id`);
      return;
    }
    change.status = status;
    change.resolvedBlock = info.blockNumber;
    change.resolvedAt = info.timestamp;
    change.resolvedTx = info.txHash;
    store.setAdminChange(change);
    console.warn(`[launchpad] admin change #${change.id} ${change.kind} ${status} at block ${info.blockNumber}`);
  }

  /** AcceptAdmin dropped every change still queued: the ChangeCancelled run just before it. */
  private async onAdminAccepted(event: AdminAcceptedEvent, info: EventInfo, store: EntitiesService) {
    const run = this.cancelRun;
    this.cancelRun = undefined;
    if (!run || run.block !== info.blockNumber) return;
    const dropped: string[] = [];
    for (const id of run.ids) {
      const change = await store.getAdminChange(id);
      if (!change || change.status !== AdminChangeStatus.CANCELLED || change.resolvedBlock !== info.blockNumber) continue;
      change.status = AdminChangeStatus.DROPPED;
      store.setAdminChange(change);
      dropped.push(`#${id}`);
    }
    if (dropped.length) {
      console.warn(`[launchpad] admin ${event.admin} accepted; queued change(s) dropped: ${dropped.join(", ")}`);
    }
  }

  private async setStatus(
    token: string,
    status: CurveStatus,
    info: EventInfo,
    store: EntitiesService,
    onlyFrom?: CurveStatus[]
  ) {
    const launch = await store.getCurveLaunch(token);
    if (!launch) return;
    if (onlyFrom && !onlyFrom.includes(launch.status)) return;
    launch.status = status;
    launch.updatedAt = info.timestamp;
    store.setCurveLaunch(launch);
  }
}
