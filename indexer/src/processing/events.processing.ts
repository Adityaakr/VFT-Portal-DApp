import { ICoinEventHandler } from "./coin/coin.handler";
import { EventInfo } from "./event-info.type";
import { EntitiesService } from "./entities.service";
import { IStorage } from "./storage/storage.inteface";
import {
  FactoryEvent,
  FactoryEventType,
  MemeFactoryEventsParser,
} from "../types/factory.events";
import {
  CoinEvent,
  CoinEventsParser,
  CoinEventType,
  CURVE_TOKEN_EVENTS,
} from "../types/coin.events";
import { MemeCreatedHandler } from "./factory/meme-created.handler";
import { IFactoryEventHandler } from "./factory/factory.handler";
import { MemeRemovedHandler } from "./factory/meme-removed.handler";
import {
  DescriptionChangedHandler,
  ExternalLinksChangedHandler,
  ImageLinkChangedHandler,
  KilledHandler,
} from "./coin/metadata.handler";
import { TransferredHandler } from "./coin/transferred.handler";
import { TransferredToUsersHandler } from "./coin/transferred-to-users.handler";
import { BurnedHandler } from "./coin/burned.handler";
import { MintedHandler } from "./coin/minted.handler";
import { RecordedOnlyHandler, RoleChangedHandler } from "./coin/token-events.handler";
import { HexString } from "../types";
import { LaunchpadEvent, LaunchpadEventsParser } from "../types/launchpad.events";
import { LaunchpadHandler } from "./launchpad/launchpad.handler";
import { toRawJson } from "../sanitize";
import { BridgeEvent } from "../model";
import { BridgeEventData, describeBridgeEvent, parseBridgeEvent } from "../types/wvara.events";

const factoryEventsToHandler: Partial<
  Record<FactoryEventType, IFactoryEventHandler>
> = {
  [FactoryEventType.MemeCreated]: new MemeCreatedHandler(),
  // The factory admin took the token off the factory's list: the explorer drops it too.
  [FactoryEventType.MemeRemoved]: new MemeRemovedHandler(),
};

const coinEventsToHandler: Record<
  CoinEventType,
  ICoinEventHandler | undefined
> = {
  [CoinEventType.Transferred]: new TransferredHandler(),
  [CoinEventType.TransferredToUsers]: new TransferredToUsersHandler(),
  [CoinEventType.Burned]: new BurnedHandler(),
  [CoinEventType.Minted]: new MintedHandler(),
  [CoinEventType.DescriptionChanged]: new DescriptionChangedHandler(),
  [CoinEventType.ImageLinkChanged]: new ImageLinkChangedHandler(),
  [CoinEventType.ExternalLinksChanged]: new ExternalLinksChangedHandler(),
  [CoinEventType.Killed]: new KilledHandler(),
  [CoinEventType.Initialized]: new RecordedOnlyHandler(),
  [CoinEventType.TransfersUnlocked]: new RecordedOnlyHandler(),
  [CoinEventType.RoleGranted]: new RoleChangedHandler(),
  [CoinEventType.RoleRevoked]: new RoleChangedHandler(),
};

type EventKind = "factory" | "coin" | "launchpad" | "wvara";

const newCounts = (): Record<EventKind, number> => ({
  factory: 0,
  coin: 0,
  launchpad: 0,
  wvara: 0,
});

const formatCounts = (counts: Record<EventKind, number>) =>
  (Object.keys(counts) as EventKind[])
    .filter((kind) => counts[kind] > 0)
    .map((kind) => `${kind} ${counts[kind]}`)
    .join(", ");

/** A launchpad event the IDL names did not decode: the IDL and the program have drifted. */
export class LaunchpadDecodeError extends Error {}

export class EventsProcessing {
  // Per batch: events dropped because their handler threw, and events nothing here decodes.
  private dropped = newCounts();
  private unknown = newCounts();
  // wVARA events stored with a body of an unexpected size (its IDL is not known for sure).
  private bridgeMalformed = 0;

  constructor(
    private readonly entitiesService: EntitiesService,
    private readonly memeFactoryParser: MemeFactoryEventsParser,
    private readonly coinParser: CoinEventsParser,
    private readonly launchpadParser?: LaunchpadEventsParser,
    private readonly launchpadHandler?: LaunchpadHandler
  ) {}

  async handleLaunchpadEvent(
    payload: HexString,
    eventInfo: EventInfo
  ): Promise<LaunchpadEvent | null> {
    const { blockNumber, messageId } = eventInfo;
    if (!this.launchpadParser || !this.launchpadHandler) return null;
    let event: LaunchpadEvent | undefined;
    try {
      event = this.launchpadParser.getEvent(payload);
    } catch (e) {
      // Not isolated on purpose: skipping an event of the configured launchpad that the IDL
      // names but cannot decode would let the index diverge from the chain without a sign.
      console.error(`${blockNumber}-${messageId}: launchpad event decode failed`, e);
      throw new LaunchpadDecodeError(
        `${blockNumber}-${messageId}: cannot decode a launchpad event ` +
          `(is assets/launchpad.idl the IDL of the deployed program?): ` +
          `${e instanceof Error ? e.message : String(e)}; payload ${payload.slice(0, 258)}`
      );
    }
    if (!event) {
      // An event name the IDL does not have (removed or not yet known) is skipped.
      this.unknown.launchpad += 1;
      console.warn(
        `${blockNumber}-${messageId}: unknown launchpad event`,
        payload.slice(0, 258)
      );
      return null;
    }
    try {
      await this.entitiesService.addEvent({
        blockNumber,
        timestamp: eventInfo.timestamp,
        type: event.type,
        raw: event,
        txHash: eventInfo.txHash,
      });
      console.log(
        `${blockNumber}-${messageId}: launchpad ${event.type}${"token" in event ? ` ${event.token}` : ""}`
      );
      await this.launchpadHandler.handle(event, eventInfo, this.entitiesService);
      return event;
    } catch (e) {
      this.dropped.launchpad += 1;
      console.error(`${blockNumber}-${messageId}: error handling launchpad event`, e);
      return null;
    }
  }

  /**
   * An event of the wVARA program (WVARA_PROGRAM). Pause, resume, exit and role changes are
   * stored as BridgeEvent and logged as ALERT (H-04); every other wVARA event is ignored
   * without a log line. A third party's program: nothing it emits stops the batch.
   */
  async handleBridgeEvent(
    payload: HexString,
    eventInfo: EventInfo
  ): Promise<BridgeEventData | null> {
    const { blockNumber, messageId } = eventInfo;
    const event = parseBridgeEvent(payload);
    if (!event) return null;
    try {
      if (!event.wellFormed) this.bridgeMalformed += 1;
      console.error(
        `[wvara] ALERT ${blockNumber}-${messageId}: ${describeBridgeEvent(eventInfo.source, event)}`
      );
      this.entitiesService.addBridgeEvent(
        new BridgeEvent({
          id: `${blockNumber}-${messageId}`,
          program: eventInfo.source,
          kind: event.kind,
          role: event.role,
          account: event.account,
          sender: event.sender,
          detail: event.detail,
          payload: event.payload,
          blockNumber,
          timestamp: eventInfo.timestamp,
          txHash: eventInfo.txHash,
        })
      );
      return event;
    } catch (e) {
      this.dropped.wvara += 1;
      console.error(`${blockNumber}-${messageId}: error handling wVARA event`, e);
      return null;
    }
  }

  saveAll() {
    return this.entitiesService.saveAll();
  }

  /**
   * One line per batch for what was not indexed. Handler errors stay isolated per event, so
   * this line (error level) is what makes them visible; returns the number of dropped events.
   */
  logSummary(fromBlock: number, toBlock: number): number {
    const dropped = Object.values(this.dropped).reduce((a, b) => a + b, 0);
    const unknown = Object.values(this.unknown).reduce((a, b) => a + b, 0);
    if (dropped > 0) {
      console.error(
        `[events] blocks ${fromBlock}-${toBlock}: ${dropped} event(s) DROPPED after a handler error ` +
          `(${formatCounts(this.dropped)}); the index is missing them`
      );
    }
    if (unknown > 0) {
      console.warn(
        `[events] blocks ${fromBlock}-${toBlock}: ${unknown} unknown event(s) ignored ` +
          `(${formatCounts(this.unknown)})`
      );
    }
    if (this.bridgeMalformed > 0) {
      console.error(
        `[events] blocks ${fromBlock}-${toBlock}: ${this.bridgeMalformed} wVARA event(s) had an ` +
          `unexpected body and were stored raw (kind and payload only): check the wVARA IDL`
      );
    }
    this.dropped = newCounts();
    this.unknown = newCounts();
    this.bridgeMalformed = 0;
    return dropped;
  }

  async handleFactoryEvent(
    payload: HexString,
    eventInfo: EventInfo
  ): Promise<FactoryEvent | null> {
    const { blockNumber, messageId } = eventInfo;
    try {
      console.log(`${blockNumber}-${messageId}: handling memecoin event`);
      const event = this.memeFactoryParser.getFactoryEvent(payload);
      if (!event) {
        this.unknown.factory += 1;
        console.warn(
          `${blockNumber}-${messageId}: unknown event type`,
          payload
        );
        return null;
      }
      console.log(
        `${blockNumber}-${messageId}: detected event: ${
          event.type
        }\n${toRawJson(event)}`
      );
      await this.entitiesService
        .addEvent({
          blockNumber: eventInfo.blockNumber,
          timestamp: eventInfo.timestamp,
          type: event.type,
          raw: event,
          txHash: eventInfo.txHash,
        })
        .catch((err) =>
          console.error(`${blockNumber}-${messageId}: error adding event`, err)
        );
      const eventHandler = factoryEventsToHandler[event.type];
      if (!eventHandler) {
        console.warn(
          `${blockNumber}-${messageId}: no event handlers found for ${event.type}`
        );
        return null;
      }
      await eventHandler.handle(event, eventInfo, this.entitiesService);
      return event;
    } catch (e) {
      this.dropped.factory += 1;
      console.error(
        `${blockNumber}-${messageId}: error handling factory event`,
        e
      );
      return null;
    }
  }

  async handleCoinEvent(
    payload: HexString,
    eventInfo: EventInfo
  ): Promise<CoinEvent | null> {
    const { blockNumber, messageId } = eventInfo;
    try {
      const event = this.coinParser.getCoinEvent(payload);
      if (!event) {
        this.unknown.coin += 1;
        console.warn(
          `${blockNumber}-${messageId}: unknown event type`,
          payload
        );
        return null;
      }
      await this.entitiesService
        .addEvent({
          blockNumber: eventInfo.blockNumber,
          timestamp: eventInfo.timestamp,
          type: event.type,
          // A curve-token event's body does not name its token (P3-14).
          raw: CURVE_TOKEN_EVENTS.has(event.type) ? { ...event, token: eventInfo.source } : event,
          txHash: eventInfo.txHash,
        })
        .catch((err) =>
          console.error(`${blockNumber}-${messageId}: error adding event`, err)
        );
      console.log(
        `${blockNumber}-${messageId}: detected event: ${
          event.type
        }\n${toRawJson(event)}`
      );
      const eventHandler = coinEventsToHandler[event.type];
      if (!eventHandler) {
        console.warn(
          `${blockNumber}-${messageId}: no coin event handlers found for ${event.type}`
        );
        return null;
      }
      await eventHandler.handle(event, eventInfo, this.entitiesService);
      return event;
    } catch (e) {
      this.dropped.coin += 1;
      console.error(
        `${blockNumber}-${messageId}: error handling coin event`,
        e,
        payload
      );
      return null;
    }
  }
}
