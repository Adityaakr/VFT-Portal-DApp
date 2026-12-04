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
 * RoleGranted / RoleRevoked (curve token, P3-14). Admin changes keep Coin.admins current (a
 * curve token's launchpad gives up the role at RevokeAdmin, before Graduated does the same).
 * Minter and burner changes are not modelled on Coin: the event log records them, with the token.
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
    if (event.type === CoinEventType.RoleGranted) admins.push(event.account);
    await storage.setCoin(new Coin({ ...coin, admins }));
  }
}
