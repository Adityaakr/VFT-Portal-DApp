import { Sails, getFnNamePrefix, getServiceNamePrefix } from "sails-js";
import { SailsIdlParser } from "sails-js-parser";
import { readFileSync } from "fs";
import { HexString } from ".";
import { safeUnwrapToBigInt } from "./event.utils";
import {
  MAX_NAME_LENGTH,
  cleanText,
  sanitizeDescription,
  sanitizeName,
  sanitizeReason,
  sanitizeSymbol,
  sanitizeUrl,
} from "../sanitize";

/**
 * Decodes events emitted by the Curve Launch program (service "Launchpad").
 * Every event carries post-trade state, so handlers never recompute curve math.
 */
export enum LaunchpadEventType {
  Launched = "Launched",
  Bought = "Bought",
  Sold = "Sold",
  Ready = "Ready",
  TradeStuck = "TradeStuck",
  Reconciled = "Reconciled",
  GraduationStep = "GraduationStep",
  GraduationFailed = "GraduationFailed",
  /**
   * Re-check 2026-12-04, RCA-11 (stream S2's events, in the IDL since the S1+S2 interface
   * batch): a graduation step was answered `Retry` (nothing left the launchpad), and the
   * launch's state changed without another event saying so.
   */
  GraduationRetry = "GraduationRetry",
  GraduationStateChanged = "GraduationStateChanged",
  Graduated = "Graduated",
  LpBurnDeferred = "LpBurnDeferred",
  LpBurned = "LpBurned",
  Unwound = "Unwound",
  FeesClaimed = "FeesClaimed",
  PayoutClaimed = "PayoutClaimed",
  // RCA-04: a written-off pool that RivrDEX returned, booked for the holders, and each holder's
  // share paid (G3E-04).
  Reclaimed = "Reclaimed",
  ReclaimedPaid = "ReclaimedPaid",
  // Program-wide events: they name no token.
  ConfigUpdated = "ConfigUpdated",
  AdminNominated = "AdminNominated",
  AdminAccepted = "AdminAccepted",
  BuysPausedSet = "BuysPausedSet",
  ChangeQueued = "ChangeQueued",
  ChangeCancelled = "ChangeCancelled",
  ChangeApplied = "ChangeApplied",
}

export type LaunchedEvent = {
  type: LaunchpadEventType.Launched;
  token: string;
  creator: string;
  name: string;
  symbol: string;
  decimals: number;
  description: string;
  image: string;
  v0: bigint;
  t0: bigint;
  curveSupply: bigint;
  poolTokens: bigint;
  raiseTargetVara: bigint;
  /** M-05 */
  launchFeeVara: bigint;
  /** M-09 */
  snipeWindowBlocks: number;
  snipeMaxBuyBps: number;
  creatorMaxBps: number;
};

export type TradeEvent = {
  type: LaunchpadEventType.Bought | LaunchpadEventType.Sold;
  token: string;
  seq: number;
  trader: string;
  vara: bigint;
  tokens: bigint;
  fee: bigint;
  soldAfter: bigint;
  escrowAfter: bigint;
  priceAfterE18: bigint;
};

export type ReadyEvent = { type: LaunchpadEventType.Ready; token: string; escrow: bigint; poolVara: bigint };
export type StuckEvent = { type: LaunchpadEventType.TradeStuck; token: string; seq: number };
export type ReconciledEvent = { type: LaunchpadEventType.Reconciled; token: string; seq: number; committed: boolean };
export type GraduationStepEvent = { type: LaunchpadEventType.GraduationStep; token: string; step: string };
export type GraduationFailedEvent = {
  type: LaunchpadEventType.GraduationFailed;
  token: string;
  step: string;
  reason: string;
  retryable: boolean;
};
export type GraduationRetryEvent = { type: LaunchpadEventType.GraduationRetry; token: string; step: string };
/** `state` is the program's LaunchState variant name (Trading, Ready, Graduating, ...). */
export type GraduationStateChangedEvent = {
  type: LaunchpadEventType.GraduationStateChanged;
  token: string;
  state: string;
  step: string | null;
};
export type GraduatedEvent = {
  type: LaunchpadEventType.Graduated;
  token: string;
  pair: string;
  wvaraInPool: bigint;
  tokensInPool: bigint;
  lpBurned: bigint;
  rolesRenounced: boolean;
  /** P3-04: the LP token was paused at BurnLp; BurnDeferredLp burns it later (LpBurned). */
  lpBurnDeferred: boolean;
};
export type LpBurnDeferredEvent = { type: LaunchpadEventType.LpBurnDeferred; token: string; pair: string };
/** `lp` is what this BurnDeferredLp added to the launch's burned LP. */
export type LpBurnedEvent = { type: LaunchpadEventType.LpBurned; token: string; lp: bigint };
export type UnwoundEvent = { type: LaunchpadEventType.Unwound; token: string; escrow: bigint };
export type ReclaimedEvent = { type: LaunchpadEventType.Reclaimed; token: string; amount: bigint };
export type ReclaimedPaidEvent = {
  type: LaunchpadEventType.ReclaimedPaid;
  token: string;
  to: string;
  amount: bigint;
};
export type ClaimEvent = {
  type: LaunchpadEventType.FeesClaimed | LaunchpadEventType.PayoutClaimed;
  token: string;
  to: string;
  amount: bigint;
};

/** `setter` names the AdminChange variant applied ("Fees", "AntiSnipe", ...); `config` is the new Config. */
export type ConfigUpdatedEvent = {
  type: LaunchpadEventType.ConfigUpdated;
  setter: string;
  config: unknown;
};
/** `admin` null: the nomination was withdrawn (ClearAdminNomination). */
export type AdminNominatedEvent = { type: LaunchpadEventType.AdminNominated; admin: string | null };
export type AdminAcceptedEvent = { type: LaunchpadEventType.AdminAccepted; admin: string };
export type BuysPausedSetEvent = { type: LaunchpadEventType.BuysPausedSet; paused: boolean };
/**
 * H-03. `id` is the u64 in decimal; `kind` the AdminChange variant; `change` its value with
 * integers above u32 as decimal strings and addresses as hex (see `scaleJson`).
 */
export type ChangeQueuedEvent = {
  type: LaunchpadEventType.ChangeQueued;
  id: string;
  kind: string;
  change: unknown;
  eta: number;
};
export type ChangeResolvedEvent = {
  type: LaunchpadEventType.ChangeCancelled | LaunchpadEventType.ChangeApplied;
  id: string;
};

/** Events about one launch: each names its token. */
export type LaunchpadTokenEvent =
  | LaunchedEvent
  | TradeEvent
  | ReadyEvent
  | StuckEvent
  | ReconciledEvent
  | GraduationStepEvent
  | GraduationFailedEvent
  | GraduationRetryEvent
  | GraduationStateChangedEvent
  | GraduatedEvent
  | LpBurnDeferredEvent
  | LpBurnedEvent
  | UnwoundEvent
  | ReclaimedEvent
  | ReclaimedPaidEvent
  | ClaimEvent;

/** Program-wide events (configuration, admin, pause, timelock): no token. */
export type LaunchpadAdminEvent =
  | ConfigUpdatedEvent
  | AdminNominatedEvent
  | AdminAcceptedEvent
  | BuysPausedSetEvent
  | ChangeQueuedEvent
  | ChangeResolvedEvent;

export type LaunchpadEvent = LaunchpadTokenEvent | LaunchpadAdminEvent;

const b = (v: unknown) => safeUnwrapToBigInt(v as string | number | bigint | null) ?? 0n;
const n = (v: unknown) => Number(v);
const s = (v: unknown) => String(v);
/**
 * Unit enum variants decode as a bare string in sails-js; data variants as `{ Name: ... }`.
 * The name is stored as it is, so a step the contract adds or renames needs no change here.
 */
const variant = (v: unknown) =>
  cleanText(typeof v === "string" ? v : Object.keys(v as object)[0], MAX_NAME_LENGTH);

/** A type as sails-js registers it from the IDL (polkadot type-definition JSON). */
export type ScaleDef = string | { _enum: string[] | Record<string, ScaleDef | null> } | { [field: string]: ScaleDef };

const SMALL_INT = /^[ui](8|16|32)$/;
const BIG_INT = /^[ui](64|128|256)$/i;
const MAX_SCALE_DEPTH = 8;

/**
 * Turns what sails-js decodes (polkadot `toJSON`: an integer as a number or as hex depending on
 * its size, an enum variant in camelCase) into stable JSON, guided by the IDL type: integers of
 * 32 bits or less as numbers, wider ones as decimal strings, enum variants under their IDL name,
 * text cleaned and capped. Byte arrays (addresses, code ids) stay hex.
 */
export function scaleJson(
  value: unknown,
  def: ScaleDef,
  types: Record<string, ScaleDef>,
  depth = 0
): unknown {
  if (depth > MAX_SCALE_DEPTH) throw new Error("type nesting deeper than expected");
  if (typeof def === "string") {
    const t = def.replace(/\s/g, "");
    if (SMALL_INT.test(t)) return Number(value);
    if (BIG_INT.test(t)) return b(value).toString();
    if (t === "bool") return Boolean(value);
    if (t === "String" || t === "Text" || t === "str") return cleanText(value, MAX_NAME_LENGTH);
    const option = /^Option<(.+)>$/.exec(t);
    if (option) return value == null ? null : scaleJson(value, option[1], types, depth + 1);
    if (t in types) return scaleJson(value, types[t], types, depth + 1);
    return value;
  }
  if ("_enum" in def) {
    if (typeof value === "string") return cleanText(value, MAX_NAME_LENGTH);
    const variants: Record<string, ScaleDef | null> = Array.isArray(def._enum)
      ? Object.fromEntries(def._enum.map((name) => [name, null]))
      : (def._enum as Record<string, ScaleDef | null>);
    const [key] = Object.keys(value as object);
    const name =
      Object.keys(variants).find((v) => v === key || v[0].toLowerCase() + v.slice(1) === key) ?? key;
    const inner = variants[name];
    const data = (value as Record<string, unknown>)[key];
    return { [cleanText(name, MAX_NAME_LENGTH)]: inner == null ? null : scaleJson(data, inner, types, depth + 1) };
  }
  const fields = def as Record<string, ScaleDef>;
  return Object.fromEntries(
    Object.keys(fields).map((k) => [k, scaleJson((value as Record<string, unknown>)?.[k], fields[k], types, depth + 1)])
  );
}

/** SCALE compact integer at `offset`: its value and the offset after it. */
function readCompact(bytes: Buffer, offset: number): [number, number] {
  if (offset >= bytes.length) throw new Error(`the payload ends at byte ${offset}, inside a length`);
  const mode = bytes[offset] & 3;
  if (mode === 0) return [bytes[offset] >> 2, offset + 1];
  if (mode === 1) {
    if (offset + 2 > bytes.length) throw new Error("the payload ends inside a length");
    return [bytes.readUInt16LE(offset) >> 2, offset + 2];
  }
  if (mode === 2) {
    if (offset + 4 > bytes.length) throw new Error("the payload ends inside a length");
    return [bytes.readUInt32LE(offset) >>> 2, offset + 4];
  }
  // A length of 2^30 or more: no event of ours is that large.
  throw new Error(`a length at byte ${offset} is larger than any event`);
}

const FIXED_INT = /^[ui](8|16|32|64|128|256)$/i;
const BYTE_ARRAY = /^\[u8;(\d+)\]$/;

/**
 * The offset after one value of type `def` that starts at `offset` in `bytes`, read from the
 * bytes themselves (lengths, option and enum tags), never from a decoded and re-encoded value
 * (RCE-08). Throws when the payload ends first or holds a tag the type does not have.
 */
export function scaleSpan(
  bytes: Buffer,
  offset: number,
  def: ScaleDef,
  types: Record<string, ScaleDef>,
  depth = 0
): number {
  if (depth > MAX_SCALE_DEPTH * 2) throw new Error("type nesting deeper than expected");
  const need = (n: number) => {
    if (offset + n > bytes.length) throw new Error(`the payload ends at byte ${bytes.length}, inside a value`);
    return offset + n;
  };
  if (typeof def === "string") {
    const t = def.replace(/\s/g, "");
    const int = FIXED_INT.exec(t);
    if (int) return need(Number(int[1]) / 8);
    if (t === "bool") {
      need(1);
      if (bytes[offset] > 1) throw new Error(`byte ${offset} is not a bool`);
      return offset + 1;
    }
    if (t === "Null" || t === "()") return offset;
    if (t === "String" || t === "Text" || t === "str" || t === "Bytes") {
      const [len, at] = readCompact(bytes, offset);
      offset = at;
      return need(len);
    }
    const array = BYTE_ARRAY.exec(t);
    if (array) return need(Number(array[1]));
    const option = /^Option<(.+)>$/.exec(t);
    if (option) {
      need(1);
      const tag = bytes[offset];
      if (tag === 0) return offset + 1;
      if (tag !== 1) throw new Error(`byte ${offset} is not an option tag`);
      return scaleSpan(bytes, offset + 1, option[1], types, depth + 1);
    }
    const vec = /^Vec<(.+)>$/.exec(t);
    if (vec) {
      const [len, at] = readCompact(bytes, offset);
      offset = at;
      for (let i = 0; i < len; i++) offset = scaleSpan(bytes, offset, vec[1], types, depth + 1);
      return offset;
    }
    const tuple = /^\((.*)\)$/.exec(t);
    if (tuple) {
      for (const item of splitTypes(tuple[1])) offset = scaleSpan(bytes, offset, item, types, depth + 1);
      return offset;
    }
    if (t in types) return scaleSpan(bytes, offset, types[t], types, depth + 1);
    throw new Error(`type ${t} is not known to the indexer`);
  }
  if ("_enum" in def) {
    need(1);
    const tag = bytes[offset];
    const variants = Array.isArray(def._enum)
      ? def._enum.map(() => null)
      : Object.values(def._enum as Record<string, ScaleDef | null>);
    if (tag >= variants.length) throw new Error(`byte ${offset} is not a variant of the enum`);
    const inner = variants[tag];
    return inner == null ? offset + 1 : scaleSpan(bytes, offset + 1, inner, types, depth + 1);
  }
  for (const field of Object.values(def as Record<string, ScaleDef>)) {
    offset = scaleSpan(bytes, offset, field, types, depth + 1);
  }
  return offset;
}

/** The comma-separated types of a tuple, at the top level only. */
function splitTypes(list: string): string[] {
  const out: string[] = [];
  let level = 0;
  let start = 0;
  for (let i = 0; i < list.length; i++) {
    const c = list[i];
    if (c === "<" || c === "(" || c === "[") level++;
    else if (c === ">" || c === ")" || c === "]") level--;
    else if (c === "," && level === 0) {
      out.push(list.slice(start, i));
      start = i + 1;
    }
  }
  if (list.slice(start).trim()) out.push(list.slice(start));
  return out;
}

/** Decoding error of an event the IDL names: the IDL and the program have drifted. */
export class LaunchpadEventDrift extends Error {}

let instance: LaunchpadEventsParser | undefined;

export async function getLaunchpadEventsParser(): Promise<LaunchpadEventsParser> {
  if (!instance) {
    instance = new LaunchpadEventsParser();
    await instance.init();
  }
  return instance;
}

export class LaunchpadEventsParser {
  private sails?: Sails;

  /** `idl`: the IDL text; the indexer's copy of the launchpad's IDL unless a test gives one. */
  async init(idl: string = readFileSync("./assets/launchpad.idl", "utf-8")) {
    const parser = await SailsIdlParser.new();
    this.sails = new Sails(parser);
    this.sails.parseIdl(idl);
  }

  /**
   * Decodes a known event and checks that the IDL type spans the whole payload: polkadot fills
   * a short payload with zeros and ignores trailing bytes, so a program whose event has more or
   * fewer fields than the IDL would otherwise decode into wrong values without an error.
   *
   * The span is read from the payload's own bytes (`scaleSpan`), never from re-encoding what
   * polkadot decoded: its text decoder drops a leading U+FEFF, so a well-formed event whose text
   * starts with one re-encoded 3 bytes short and stopped the processor as drift (re-check
   * 2026-12-04, RCE-08).
   */
  private decode(serviceName: string, fnName: string, payload: HexString) {
    const sails = this.sails!;
    const t = sails.services[serviceName].events[fnName].type as ScaleDef;
    const bytes = Buffer.from(payload.slice(2), "hex");
    const types = sails.scaleCodecTypes as Record<string, ScaleDef>;
    let span: number;
    try {
      span = scaleSpan(bytes, scaleSpan(bytes, scaleSpan(bytes, 0, "String", types), "String", types), t, types);
    } catch (e) {
      throw new LaunchpadEventDrift(`${serviceName}.${fnName}: ${(e as Error).message}`);
    }
    if (span !== bytes.length) {
      throw new LaunchpadEventDrift(
        `${serviceName}.${fnName}: the IDL type spans ${span} bytes, the payload has ${bytes.length}`
      );
    }
    const codec = sails.registry.createType(
      `(String, String, ${typeof t === "string" ? t : JSON.stringify(t)})`,
      payload
    ) as unknown as { [index: number]: { toJSON(): unknown } };
    return { e: codec[2].toJSON() as Record<string, unknown>, type: t };
  }

  /**
   * Returns undefined for anything the IDL does not name (a payload that is not a Sails event,
   * another service, an event the contract removed or added), so those are skipped. It throws
   * when a known event does not decode, or decodes from more or fewer bytes than it has: that is
   * IDL drift and the caller must not skip it.
   */
  getEvent(payload: HexString): LaunchpadEvent | undefined {
    if (!this.sails) throw new Error("sails is not initialized");
    let serviceName: string;
    let fnName: string;
    try {
      serviceName = getServiceNamePrefix(payload);
      fnName = getFnNamePrefix(payload);
    } catch {
      return undefined;
    }
    const service = this.sails.services[serviceName];
    if (!service || !service.events?.[fnName]) return undefined;
    const { e, type } = this.decode(serviceName, fnName, payload);
    const types = this.sails.scaleCodecTypes as Record<string, ScaleDef>;
    const field = (name: string) => (type as Record<string, ScaleDef>)[name];

    // Program-wide events (H-03, C-03): no token to check.
    switch (fnName) {
      case LaunchpadEventType.ConfigUpdated:
        return {
          type: LaunchpadEventType.ConfigUpdated,
          setter: cleanText(e.setter, MAX_NAME_LENGTH),
          config: scaleJson(e.config, field("config"), types),
        };
      case LaunchpadEventType.AdminNominated:
        return { type: LaunchpadEventType.AdminNominated, admin: e.admin == null ? null : s(e.admin) };
      case LaunchpadEventType.AdminAccepted:
        return { type: LaunchpadEventType.AdminAccepted, admin: s(e.admin) };
      case LaunchpadEventType.BuysPausedSet:
        return { type: LaunchpadEventType.BuysPausedSet, paused: Boolean(e.paused) };
      case LaunchpadEventType.ChangeQueued: {
        const change = scaleJson(e.change, field("change"), types) as Record<string, unknown> | string;
        // Every AdminChange variant carries data; a bare name would be a unit variant.
        const kind = typeof change === "string" ? change : Object.keys(change)[0];
        return {
          type: LaunchpadEventType.ChangeQueued,
          id: b(e.id).toString(),
          kind,
          change: typeof change === "string" ? null : change[kind],
          eta: n(e.eta),
        };
      }
      case LaunchpadEventType.ChangeCancelled:
      case LaunchpadEventType.ChangeApplied:
        return { type: fnName as ChangeResolvedEvent["type"], id: b(e.id).toString() };
    }

    const token = s(e.token);
    // Every other launchpad event names a real token; an empty or zeroed body is not one of ours.
    if (!e.token || /^0x0+$/.test(token)) return undefined;

    switch (fnName) {
      case LaunchpadEventType.Launched:
        return {
          type: LaunchpadEventType.Launched,
          token,
          creator: s(e.creator),
          name: sanitizeName(e.name),
          symbol: sanitizeSymbol(e.symbol),
          decimals: n(e.decimals),
          description: sanitizeDescription(e.description),
          image: sanitizeUrl(e.image),
          v0: b(e.v0),
          t0: b(e.t0),
          curveSupply: b(e.curve_supply),
          poolTokens: b(e.pool_tokens),
          raiseTargetVara: b(e.raise_target_vara),
          launchFeeVara: b(e.launch_fee_vara),
          snipeWindowBlocks: n(e.snipe_window_blocks),
          snipeMaxBuyBps: n(e.snipe_max_buy_bps),
          creatorMaxBps: n(e.creator_max_bps),
        };
      case LaunchpadEventType.Bought:
        return {
          type: LaunchpadEventType.Bought,
          token,
          seq: n(e.seq),
          trader: s(e.trader),
          vara: b(e.vara_in),
          tokens: b(e.tokens_out),
          fee: b(e.fee),
          soldAfter: b(e.sold_after),
          escrowAfter: b(e.escrow_after),
          priceAfterE18: b(e.price_after_e18),
        };
      case LaunchpadEventType.Sold:
        return {
          type: LaunchpadEventType.Sold,
          token,
          seq: n(e.seq),
          trader: s(e.trader),
          vara: b(e.vara_out),
          tokens: b(e.tokens_in),
          fee: b(e.fee),
          soldAfter: b(e.sold_after),
          escrowAfter: b(e.escrow_after),
          priceAfterE18: b(e.price_after_e18),
        };
      case LaunchpadEventType.Ready:
        return { type: LaunchpadEventType.Ready, token, escrow: b(e.escrow), poolVara: b(e.pool_vara) };
      case LaunchpadEventType.TradeStuck:
        return { type: LaunchpadEventType.TradeStuck, token, seq: n(e.seq) };
      case LaunchpadEventType.Reconciled:
        return { type: LaunchpadEventType.Reconciled, token, seq: n(e.seq), committed: Boolean(e.committed) };
      case LaunchpadEventType.GraduationStep:
        return { type: LaunchpadEventType.GraduationStep, token, step: variant(e.step) };
      case LaunchpadEventType.GraduationFailed:
        return {
          type: LaunchpadEventType.GraduationFailed,
          token,
          step: variant(e.step),
          reason: sanitizeReason(e.reason),
          retryable: Boolean(e.retryable),
        };
      case LaunchpadEventType.GraduationRetry:
        return { type: LaunchpadEventType.GraduationRetry, token, step: variant(e.step) };
      case LaunchpadEventType.GraduationStateChanged:
        return {
          type: LaunchpadEventType.GraduationStateChanged,
          token,
          // S2's event is `{ token, state }`; it names no step (the handler keeps the last one).
          state: variant(e.state ?? e.to),
          step: e.step == null ? null : variant(e.step),
        };
      case LaunchpadEventType.Graduated:
        return {
          type: LaunchpadEventType.Graduated,
          token,
          pair: s(e.pair),
          wvaraInPool: b(e.wvara_in_pool),
          tokensInPool: b(e.tokens_in_pool),
          lpBurned: b(e.lp_burned),
          rolesRenounced: Boolean(e.roles_renounced),
          lpBurnDeferred: Boolean(e.lp_burn_deferred),
        };
      case LaunchpadEventType.LpBurnDeferred:
        return { type: LaunchpadEventType.LpBurnDeferred, token, pair: s(e.pair) };
      case LaunchpadEventType.LpBurned:
        return { type: LaunchpadEventType.LpBurned, token, lp: b(e.lp) };
      case LaunchpadEventType.Unwound:
        return { type: LaunchpadEventType.Unwound, token, escrow: b(e.escrow) };
      case LaunchpadEventType.FeesClaimed:
      case LaunchpadEventType.PayoutClaimed:
        return { type: fnName as ClaimEvent["type"], token, to: s(e.to), amount: b(e.amount) };
      case LaunchpadEventType.Reclaimed:
        return { type: LaunchpadEventType.Reclaimed, token, amount: b(e.amount) };
      case LaunchpadEventType.ReclaimedPaid:
        return { type: LaunchpadEventType.ReclaimedPaid, token, to: s(e.to), amount: b(e.amount) };
    }
    return undefined;
  }
}
