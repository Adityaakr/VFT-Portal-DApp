import { EntitiesService } from "../entities.service";
import { randomUUID } from "node:crypto";
import { ICoinEventHandler } from "./coin.handler";
import { EventInfo } from "../event-info.type";
import { Coin, Transfer } from "../../model";
import { NullAddress } from "../../consts";
import { TransferredToUsersEvent } from "../../types/coin.events";
import { countsAsHolder, deductBalance } from "../../types/balance.utils";
import { config } from "../../config";

export class TransferredToUsersHandler implements ICoinEventHandler {
  async handle(
    event: TransferredToUsersEvent,
    { source: address, timestamp, blockNumber, txHash, messageId }: EventInfo,
    storage: EntitiesService
  ): Promise<void> {
    const { from, to, amount } = event;
    const coin = await storage.getCoin(address);

    if (coin === undefined) {
      console.warn(`[TransferredToUsersHandler] ${address}: coin is not found`);
      return;
    }

    // The contract credits `amount` once per list entry, so an address listed twice gets it
    // twice: entries are folded into one row per address with a multiplier. The zero address
    // is never a holder, and a credit to the sender itself is overwritten by its debit in
    // the contract, so both are left out.
    const entries = new Map<string, bigint>();
    for (const toAddress of to) {
      if (toAddress === NullAddress || toAddress === from) continue;
      entries.set(toAddress, (entries.get(toAddress) ?? 0n) + 1n);
    }

    let recipients = [...entries.keys()];
    const limit = config.maxTransferRecipients;
    if (recipients.length > limit) {
      // The balances of the skipped addresses are now behind the chain: say so loudly.
      console.error(
        `[TransferredToUsersHandler] ${blockNumber}-${messageId}: ${address} sent to ` +
          `${recipients.length} addresses, only the first ${limit} are indexed ` +
          `(MAX_TRANSFER_RECIPIENTS); ${recipients.length - limit} balances are skipped`
      );
      recipients = recipients.slice(0, limit);
    }

    const fromBalance = await storage.getAccountBalance(from, coin);
    const toBalances = await storage.getAccountBalances(recipients, coin);

    const isFromAdmin = coin.admins.includes(from);
    const wasHolder = fromBalance.balance > BigInt(0);

    let distributed = coin.distributed;
    let holders = coin.holders;

    // The sender pays for every entry of the list, whatever is indexed of it.
    deductBalance(fromBalance, amount * BigInt(to.length));

    for (const toAddress of recipients) {
      const total = amount * entries.get(toAddress)!;
      const isToAdmin = coin.admins.includes(toAddress);
      const toBalance = toBalances.get(toAddress)!;

      if (toBalance.balance === BigInt(0) && countsAsHolder(coin, toAddress)) {
        holders += 1;
      }

      toBalance.balance += total;

      await storage.setAccountBalance(toBalance);

      if (isFromAdmin && !isToAdmin) {
        distributed += total;
      } else if (!isFromAdmin && isToAdmin) {
        distributed -= total;
      }

      storage.addTransfer(
        new Transfer({
          id: randomUUID(),
          coin: coin,
          from,
          to: toAddress,
          amount: total,
          blockNumber,
          timestamp,
          extrinsicHash: txHash,
        })
      );
    }

    if (
      wasHolder &&
      fromBalance.balance === BigInt(0) &&
      countsAsHolder(coin, from)
    ) {
      holders -= 1;
    }

    await storage.setAccountBalance(fromBalance);
    await storage.setCoin(new Coin({ ...coin, distributed, holders }));
  }
}
