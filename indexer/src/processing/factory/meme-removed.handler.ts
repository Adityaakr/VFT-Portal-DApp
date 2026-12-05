import { EntitiesService } from "../entities.service";
import { EventInfo } from "../event-info.type";
import { MemeRemovedEvent } from "../../types/factory.events";
import { IFactoryEventHandler } from "./factory.handler";

export class MemeRemovedHandler implements IFactoryEventHandler {
  async handle(
    event: MemeRemovedEvent,
    eventInfo: EventInfo,
    storage: EntitiesService
  ): Promise<void> {
    const { memeId } = event;
    // Every factory counts memeId from 1: only the emitting factory's coin is removed (re-check
    // 2026-12-04, RCE-05; it removed the other factory's coin with the same number).
    const coin = await storage.getCoinByMemeId(memeId, eventInfo.source);
    if (coin === undefined) {
      console.warn(`[MemeRemovedHandler] ${eventInfo.source} ${memeId}: coin not found`);
      return;
    }
    await storage.removeCoin(coin);
  }
}
