import { EntitiesService } from "../entities.service";
import { ICoinEventHandler } from "./coin.handler";
import { EventInfo } from "../event-info.type";
import { Coin } from "../../model";
import {
  DescriptionChangedEvent,
  ExternalLinksChangedEvent,
  ImageLinkChangedEvent,
  KilledEvent,
} from "../../types/coin.events";

/** Applies `change` to the coin that emitted the event; values are sanitized by the parser. */
async function updateCoin(
  name: string,
  address: string,
  storage: EntitiesService,
  change: (coin: Coin) => Partial<Coin>
) {
  const coin = await storage.getCoin(address);
  if (coin === undefined) {
    console.warn(`[${name}] ${address}: coin is not found`);
    return;
  }
  await storage.setCoin(new Coin({ ...coin, ...change(coin) }));
}

/** An admin changed the description (`Vft.ChangeDescription`). */
export class DescriptionChangedHandler implements ICoinEventHandler {
  async handle(event: DescriptionChangedEvent, { source }: EventInfo, storage: EntitiesService) {
    await updateCoin("DescriptionChanged", source, storage, () => ({
      description: event.description,
    }));
  }
}

/** An admin changed the image (`Vft.ChangeImageLink`); a refused link is stored as "". */
export class ImageLinkChangedHandler implements ICoinEventHandler {
  async handle(event: ImageLinkChangedEvent, { source }: EventInfo, storage: EntitiesService) {
    await updateCoin("ImageLinkChanged", source, storage, () => ({ image: event.image }));
  }
}

/** An admin replaced the image and all social links (`Vft.ChangeExternalLinks`). */
export class ExternalLinksChangedHandler implements ICoinEventHandler {
  async handle(event: ExternalLinksChangedEvent, { source }: EventInfo, storage: EntitiesService) {
    await updateCoin("ExternalLinksChanged", source, storage, () => ({
      image: event.image,
      website: event.website,
      telegram: event.telegram,
      twitter: event.twitter,
      discord: event.discord,
      tokenomics: event.tokenomics,
    }));
  }
}

/**
 * An admin killed the token (`Vft.Kill`): the program exits and its balances go with it. The
 * row is kept (its history stays visible) and marked, so clients can show the token as dead.
 */
export class KilledHandler implements ICoinEventHandler {
  async handle(event: KilledEvent, { source, timestamp }: EventInfo, storage: EntitiesService) {
    await updateCoin("Killed", source, storage, () => ({
      killedAt: timestamp,
      killedInheritor: event.inheritor,
    }));
  }
}
