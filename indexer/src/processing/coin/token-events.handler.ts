import { EntitiesService } from "../entities.service";
import { ICoinEventHandler } from "./coin.handler";
import { EventInfo } from "../event-info.type";
import { Coin } from "../../model";
import { CoinEventType, RoleChangedEvent } from "../../types/coin.events";

/**
 * Initialized and TransfersUnlocked (curve token, P3-14): kept in the event log, nothing else.
 *
 * Initialized must never be booked as supply. The token's constructor emits it before the
 * launchpad's Launched (or the factory's MemeCreated) creates the Coin row, so main.ts normally
 * never hands it here; if it ever comes after, the supply and the launchpad's balance are
 * already booked from Launched and adding initial_supply again would count it twice.
 */
export class RecordedOnlyHandler implements ICoinEventHandler {
  async handle() {}
}

/**
 * Admins kept on a Coin row (re-check 2026-12-04, RCE-07): the creator of a Classic token of the
 * new factory may grant the role without limit, and the row (with every transfer that reads it)
 * grew by one address per grant. The earliest granted are kept; `adminCount` counts them all.
 */
export const MAX_STORED_ADMINS = 16;

/**
 * RoleGranted / RoleRevoked (curve token, P3-14; the new factory's Classic token too). Admin
 * changes keep Coin.admins and Coin.adminCount current (a curve token's launchpad gives up the
 * role at RevokeAdmin, before Graduated does the same). The token emits them only when the role
 * set changed, so the count is exact. Minter and burner changes are not modelled on Coin: the
 * event log records them, with the token.
 */
export class RoleChangedHandler implements ICoinEventHandler {
  async handle(event: RoleChangedEvent, { source }: EventInfo, storage: EntitiesService) {
    if (event.role !== "Admin") return;
    const coin = await storage.getCoin(source);
    if (coin === undefined) {
      console.warn(`[${event.type}] ${source}: coin is not found`);
      return;
    }
    const admins = coin.admins.filter((a) => a !== event.account);
    let adminCount = coin.adminCount ?? coin.admins.length;
    if (event.type === CoinEventType.RoleGranted) {
      adminCount += 1;
      if (admins.length < MAX_STORED_ADMINS) admins.push(event.account);
    } else {
      adminCount = Math.max(admins.length, adminCount - 1);
    }
    await storage.setCoin(new Coin({ ...coin, admins, adminCount }));
  }
}
