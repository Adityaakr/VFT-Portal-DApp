import { safeUnwrapToBigInt } from "./event.utils";
import { getFnNamePrefix, getServiceNamePrefix, Sails } from "sails-js";
import { readFileSync } from "fs";
import { HexString } from ".";
import { SailsIdlParser } from "sails-js-parser";
import {
  sanitizeDescription,
  sanitizeOptionalUrl,
  sanitizeUrl,
} from "../sanitize";

interface ExternalLinks {
  image: string;
  website: string | null;
  telegram: string | null;
  twitter: string | null;
  discord: string | null;
  tokenomics: string | null;
}

let instance: CoinEventsParser | undefined;

export async function getCoinEventsParser(): Promise<CoinEventsParser> {
  if (!instance) {
    instance = new CoinEventsParser();
    await instance.init();
  }
  return instance;
}

/**
 * Token events the index reads. `Approval` (no balance change) is ignored. The last four come
 * from the curve token only (contracts/launchpad/vft, P3-14) and are decoded from
 * CURVE_TOKEN_EVENTS_IDL: Initialized and TransfersUnlocked are recorded in the event log and
 * change nothing (Launched or MemeCreated books the supply); RoleGranted and RoleRevoked keep
 * Coin.admins current for the Admin role, and are recorded in the event log for every role.
 */
export enum CoinEventType {
  Transferred = "Transferred",
  TransferredToUsers = "TransferredToUsers",
  Minted = "Minted",
  Burned = "Burned",
  DescriptionChanged = "DescriptionChanged",
  ImageLinkChanged = "ImageLinkChanged",
  ExternalLinksChanged = "ExternalLinksChanged",
  Killed = "Killed",
  Initialized = "Initialized",
  TransfersUnlocked = "TransfersUnlocked",
  RoleGranted = "RoleGranted",
  RoleRevoked = "RoleRevoked",
}

/**
 * The events the curve token (contracts/launchpad/idl/tokenator_vft.idl) adds to the Classic
 * interface of assets/coin.idl, which stays as it is. A test checks each declaration here
 * against the contract's IDL.
 */
export const CURVE_TOKEN_EVENTS_IDL = `
type Role = enum {
  Admin,
  Minter,
  Burner,
};

service Vft {
  events {
    TransfersUnlocked;
    Initialized: struct {
      admin: actor_id,
      initial_supply: u256,
      max_supply: u256,
      transfers_locked: bool,
    };
    RoleGranted: struct {
      role: Role,
      account: actor_id,
    };
    RoleRevoked: struct {
      role: Role,
      account: actor_id,
    };
  }
};
`;

/** Curve-token events: the event log names their token, which the event body does not. */
export const CURVE_TOKEN_EVENTS: ReadonlySet<string> = new Set([
  CoinEventType.Initialized,
  CoinEventType.TransfersUnlocked,
  CoinEventType.RoleGranted,
  CoinEventType.RoleRevoked,
]);

export type TransferEvent = {
  type: CoinEventType.Transferred;
  from: string;
  to: string;
  amount: bigint;
};

export type MintedEvent = {
  type: CoinEventType.Minted;
  to: string;
  amount: bigint;
};

export type BurnedEvent = {
  type: CoinEventType.Burned;
  from: string;
  amount: bigint;
};

export type TransferredToUsersEvent = {
  type: CoinEventType.TransferredToUsers;
  from: string;
  to: string[];
  amount: bigint;
};

export type DescriptionChangedEvent = {
  type: CoinEventType.DescriptionChanged;
  description: string;
};

export type ImageLinkChangedEvent = {
  type: CoinEventType.ImageLinkChanged;
  image: string;
};

/** Links are already sanitized: `null` for an absent or refused optional link. */
export type ExternalLinksChangedEvent = {
  type: CoinEventType.ExternalLinksChanged;
  image: string;
  website: string | null;
  telegram: string | null;
  twitter: string | null;
  discord: string | null;
  tokenomics: string | null;
};

export type KilledEvent = {
  type: CoinEventType.Killed;
  inheritor: string;
};

/** The token's constructor ran; supply is booked from Launched or MemeCreated, never from here. */
export type InitializedEvent = {
  type: CoinEventType.Initialized;
  admin: string;
  initialSupply: bigint;
  maxSupply: bigint;
  transfersLocked: boolean;
};

export type TransfersUnlockedEvent = { type: CoinEventType.TransfersUnlocked };

/** `role` is Admin, Minter or Burner. */
export type RoleChangedEvent = {
  type: CoinEventType.RoleGranted | CoinEventType.RoleRevoked;
  role: string;
  account: string;
};

export type CoinEvent =
  | TransferEvent
  | TransferredToUsersEvent
  | MintedEvent
  | BurnedEvent
  | DescriptionChangedEvent
  | ImageLinkChangedEvent
  | ExternalLinksChangedEvent
  | KilledEvent
  | InitializedEvent
  | TransfersUnlockedEvent
  | RoleChangedEvent;

export class CoinEventsParser {
  private sails?: Sails;
  private curveToken?: Sails;

  async init() {
    const idl = readFileSync("./assets/coin.idl", "utf-8");

    const parser = await SailsIdlParser.new();
    this.sails = new Sails(parser);

    this.sails.parseIdl(idl);

    this.curveToken = new Sails(await SailsIdlParser.new());
    this.curveToken.parseIdl(CURVE_TOKEN_EVENTS_IDL);
  }

  getCoinEvent(payload: HexString): CoinEvent | undefined {
    if (!this.sails || !this.curveToken) {
      throw new Error(`sails is not initialized`);
    }
    const serviceName = getServiceNamePrefix(payload);
    const functionName = getFnNamePrefix(payload);
    if (!this.sails.services[serviceName]?.events?.[functionName]) {
      return this.getCurveTokenEvent(serviceName, functionName, payload);
    }
    const ev =
      this.sails.services[serviceName].events[functionName].decode(payload);
    switch (functionName) {
      case "Minted": {
        const event = ev as {
          to: `0x${string}` | Uint8Array;
          value: number | string;
        };
        return {
          type: CoinEventType.Minted,
          to: event.to.toString(),
          amount: safeUnwrapToBigInt(event.value)!,
        };
      }
      case "Burned": {
        const event = ev as {
          from: `0x${string}` | Uint8Array;
          value: number | string;
        };
        return {
          type: CoinEventType.Burned,
          from: event.from.toString(),
          amount: safeUnwrapToBigInt(event.value)!,
        };
      }
      case "Transfer": {
        const event = ev as {
          from: `0x${string}` | Uint8Array;
          to: `0x${string}` | Uint8Array;
          value: number | string;
        };
        return {
          type: CoinEventType.Transferred,
          from: event.from.toString(),
          to: event.to.toString(),
          amount: safeUnwrapToBigInt(event.value)!,
        };
      }
      case "TransferredToUsers": {
        const event = ev as {
          from: `0x${string}` | Uint8Array;
          to: Array<`0x${string}` | Uint8Array>;
          value: number | string;
        };
        return {
          type: CoinEventType.TransferredToUsers,
          from: event.from.toString(),
          to: event.to.map((t) => t.toString()),
          amount: safeUnwrapToBigInt(event.value)!,
        };
      }
      case "DescriptionChanged": {
        const event = ev as { new_description: string };
        return {
          type: CoinEventType.DescriptionChanged,
          description: sanitizeDescription(event.new_description),
        };
      }
      case "ImageLinkChanged": {
        const event = ev as { new_image_link: string };
        return {
          type: CoinEventType.ImageLinkChanged,
          image: sanitizeUrl(event.new_image_link),
        };
      }
      case "ExternalLinksChanged": {
        const links = (ev as { new_external_links: ExternalLinks })
          .new_external_links;
        return {
          type: CoinEventType.ExternalLinksChanged,
          image: sanitizeUrl(links.image),
          website: sanitizeOptionalUrl(links.website),
          telegram: sanitizeOptionalUrl(links.telegram),
          twitter: sanitizeOptionalUrl(links.twitter),
          discord: sanitizeOptionalUrl(links.discord),
          tokenomics: sanitizeOptionalUrl(links.tokenomics),
        };
      }
      case "Killed": {
        const event = ev as { inheritor: `0x${string}` | Uint8Array };
        return {
          type: CoinEventType.Killed,
          inheritor: event.inheritor.toString(),
        };
      }
    }

    return undefined;
  }

  /** A service or event neither IDL names (e.g. one a newer VFT adds) is skipped. */
  private getCurveTokenEvent(
    serviceName: string,
    functionName: string,
    payload: HexString
  ): CoinEvent | undefined {
    const event = this.curveToken!.services[serviceName]?.events?.[functionName];
    if (!event) return undefined;
    const ev = (event.decode(payload) ?? {}) as Record<string, unknown>;
    switch (functionName) {
      case CoinEventType.Initialized:
        return {
          type: CoinEventType.Initialized,
          admin: String(ev.admin),
          initialSupply: safeUnwrapToBigInt(ev.initial_supply as string)!,
          maxSupply: safeUnwrapToBigInt(ev.max_supply as string)!,
          transfersLocked: Boolean(ev.transfers_locked),
        };
      case CoinEventType.TransfersUnlocked:
        return { type: CoinEventType.TransfersUnlocked };
      case CoinEventType.RoleGranted:
      case CoinEventType.RoleRevoked:
        return {
          type: functionName as RoleChangedEvent["type"],
          // A unit variant decodes as its name.
          role: String(ev.role),
          account: String(ev.account),
        };
    }
    return undefined;
  }
}
