import { EntitiesService } from "../entities.service";
import { randomUUID } from "node:crypto";
import { ICoinEventHandler } from "./coin.handler";
import { EventInfo } from "../event-info.type";
import { Coin, Transfer } from "../../model";
import { NullAddress } from "../../consts";
import { TransferredToUsersEvent } from "../../types/coin.events";
import {
  becameHolder,
  countsAsHolder,
  deductBalance,
  leftHolders,
} from "../../types/balance.utils";

/**
 * Recipients whose balances are read and written per step. Only bounds the size of one balance
 * query and of one round of updates: every recipient of the event is indexed, whatever the
 * list length (the token debits the sender for every entry, so a partial index would show
 * balances that do not add up).
 */
export const RECIPIENTS_PER_CHUNK = 1000;

export class TransferredToUsersHandler implements ICoinEventHandler {
  async handle(
    event: TransferredToUsersEvent,
    { source: address, timestamp, blockNumber, txHash }: EventInfo,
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
    const recipients = [...entries.keys()];

    const fromBalance = await storage.getAccountBalance(from, coin);

    const isFromAdmin = coin.admins.includes(from);
    const before = fromBalance.balance;

    let distributed = coin.distributed;
    let holders = coin.holders;

    // The sender pays for every entry of the list (the zero address and itself included).
    deductBalance(fromBalance, amount * BigInt(to.length));

    for (let i = 0; i < recipients.length; i += RECIPIENTS_PER_CHUNK) {
      const chunk = recipients.slice(i, i + RECIPIENTS_PER_CHUNK);
      const toBalances = await storage.getAccountBalances(chunk, coin);

      for (const toAddress of chunk) {
        const total = amount * entries.get(toAddress)!;
        const isToAdmin = coin.admins.includes(toAddress);
        const toBalance = toBalances.get(toAddress)!;

        if (becameHolder(toBalance.balance, total) && countsAsHolder(coin, toAddress)) {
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
    }

    if (leftHolders(before, fromBalance.balance) && countsAsHolder(coin, from)) {
      holders -= 1;
    }

    await storage.setAccountBalance(fromBalance);
    await storage.setCoin(
      new Coin({ ...coin, distributed, holders: Math.max(holders, 0) })
    );
  }
}
