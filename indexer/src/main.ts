import { TypeormDatabase } from "@subsquid/typeorm-store";

import { processor } from "./processor";
import { EventsProcessing } from "./processing/events.processing";
import { EventInfo } from "./processing/event-info.type";
import { Block } from "@subsquid/substrate-processor";
import { EntitiesService } from "./processing/entities.service";
import { getLocalStorage } from "./processing/storage/local.storage";
import { BatchService } from "./processing/batch.service";
import { getMemeFactoryEventsParser } from "./types/factory.events";
import { getCoinEventsParser } from "./types/coin.events";
import { isSailsEvent, isUserMessageSentEvent } from "./utils";
import { getDnsService } from "./dns/dns.service";
import { config, describeConfig } from "./config";
import { NullAddress } from "./consts";
import { getLaunchpadEventsParser } from "./types/launchpad.events";
import { LaunchpadHandler } from "./processing/launchpad/launchpad.handler";

// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore
BigInt.prototype["toJSON"] = function () {
  return this.toString();
};

/**
 * The block's own time, never the wall clock: a replay must store the same rows. Only called
 * for a block that has an event to index, so a block without a timestamp (genesis) is fine
 * as long as it is empty.
 */
function getBlockDate(
  block: Block<{ block: { timestamp: boolean }; event: { args: boolean } }>
) {
  const { timestamp, height } = block.header;
  if (timestamp === undefined || timestamp === null) {
    throw new Error(
      `[main] block ${height} has events to index but no timestamp; refusing to use the wall clock`
    );
  }
  return new Date(timestamp);
}

console.log(describeConfig(config));

processor.run(
  new TypeormDatabase({
    stateSchema: process.env.STATE_SCHEMA ?? "memecoin_processor",
    isolationLevel: "READ COMMITTED",
    supportHotBlocks: true,
  }),
  async (ctx) => {
  // FACTORY_PROGRAM is authoritative: with it set, DNS is not even contacted.
  const dnsService = await getDnsService(
    config.factoryProgram ? undefined : config.dnsApiUrl
  );
  const localStorage = await getLocalStorage(ctx.store, () =>
    dnsService.getAddressByName(config.dnsProgramName)
  );

  const entitiesService = new EntitiesService(
    localStorage,
    new BatchService(ctx.store),
    dnsService
  );

  await entitiesService.init();

  const memeFactoryParser = await getMemeFactoryEventsParser();
  const coinParser = await getCoinEventsParser();

  const launchpad = config.launchpadProgram;
  const wvara = config.wvaraProgram;
  const processing = new EventsProcessing(
    entitiesService,
    memeFactoryParser,
    coinParser,
    launchpad ? await getLaunchpadEventsParser() : undefined,
    launchpad ? new LaunchpadHandler(launchpad) : undefined
  );

  const fromBlock = ctx.blocks[0].header.height;
  const toBlock = ctx.blocks[ctx.blocks.length - 1].header.height;

  console.log(
    `[main] start processing ${ctx.blocks.length} blocks from ${fromBlock}.`
  );

  for (const block of ctx.blocks) {
    const { events } = block;
    let timestamp: Date | undefined;

    for (const event of events) {
      const {
        message: { source, payload, details, destination, id },
      } = event.args;

      if (payload === "0x") continue;
      if (!isUserMessageSentEvent(event) || !isSailsEvent(event)) continue;
      if (details && details.code.__kind !== "Success") continue;
      // Sails events are sent to the zero address; a message to anyone else is not an event.
      if (destination !== NullAddress) continue;

      timestamp ??= getBlockDate(block);

      const eventInfo: EventInfo = {
        blockNumber: block.header.height,
        destination,
        source,
        timestamp,
        messageId: id,
        txHash: id,
      };

      if (entitiesService.isFactory(source)) {
        await processing.handleFactoryEvent(payload, eventInfo);
      } else if (launchpad && source === launchpad) {
        await processing.handleLaunchpadEvent(payload, eventInfo);
      } else if (wvara && source === wvara) {
        // Bridge token: pause, exit and role changes only (H-04); no coin lookup for it.
        await processing.handleBridgeEvent(payload, eventInfo);
      } else {
        const coin = await localStorage.getCoin(source);

        if (coin) await processing.handleCoinEvent(payload, eventInfo);
      }
    }
  }

  processing.logSummary(fromBlock, toBlock);

  await processing.saveAll();
});
