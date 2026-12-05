import { EntitiesService } from "../entities.service";
import { EventInfo } from "../event-info.type";
import { MemeCreatedEvent } from "../../types/factory.events";
import { IFactoryEventHandler } from "./factory.handler";
import { Coin, CoinKind } from "../../model";
import {
  sanitizeDescription,
  sanitizeName,
  sanitizeOptionalUrl,
  sanitizeSymbol,
} from "../../sanitize";

export class MemeCreatedHandler implements IFactoryEventHandler {
  async handle(
    event: MemeCreatedEvent,
    eventInfo: EventInfo,
    storage: EntitiesService
  ): Promise<void> {
    const {
      address,
      memeId,
      config: {
        name,
        symbol,
        decimals,
        description,
        initialCapacity,
        initialSupply,
        maxSupply,
        admin,
        image,
        twitter,
        telegram,
        discord,
        website,
        tokenomics,
      },
    } = event;
    const existed = await storage.getCoin(address);
    if (existed !== undefined) {
      console.warn(`[MemeCreatedHandler] ${address}: coin already exists`);
      return;
    }
    const coin = new Coin({
      id: address,
      memeId,
      // MemeRemoved is matched on the emitting factory and memeId (RCE-05).
      factoryProgram: eventInfo.source,
      name: sanitizeName(name),
      symbol: sanitizeSymbol(symbol),
      decimals,
      description: sanitizeDescription(description),
      initialSupply,
      image: sanitizeOptionalUrl(image),
      twitter: sanitizeOptionalUrl(twitter),
      telegram: sanitizeOptionalUrl(telegram),
      discord: sanitizeOptionalUrl(discord),
      website: sanitizeOptionalUrl(website),
      tokenomics: sanitizeOptionalUrl(tokenomics),
      circulatingSupply: initialSupply,
      // Initialised here: a Minted event in the same batch adds to it before the row is saved.
      minted: 0n,
      burned: 0n,
      holders: 1,
      distributed: 0n,
      admins: [admin],
      adminCount: 1,
      screenshots: [],
      maxSupply,
      createdBy: admin || eventInfo.destination,
      timestamp: eventInfo.timestamp,
      kind: CoinKind.CLASSIC,
      excludedHolders: [],
    });
    await storage.setCoin(coin);
    const balance = await storage.getAccountBalance(admin, coin);
    balance.balance = initialSupply;
    await storage.setAccountBalance(balance);
  }
}
