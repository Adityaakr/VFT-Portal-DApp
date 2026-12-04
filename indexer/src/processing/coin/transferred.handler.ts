import { EntitiesService } from "../entities.service";
import { randomUUID } from "node:crypto";
import { ICoinEventHandler } from "./coin.handler";
import { EventInfo } from "../event-info.type";
import { Coin, Transfer } from "../../model";
import { NullAddress } from "../../consts";
import { TransferEvent } from "../../types/coin.events";
import {
  becameHolder,
  countsAsHolder,
  deductBalance,
  leftHolders,
} from "../../types/balance.utils";

export class TransferredHandler implements ICoinEventHandler {
  async handle(
    event: TransferEvent,
    { source: address, timestamp, blockNumber, txHash }: EventInfo,
    storage: EntitiesService
  ): Promise<void> {
    const { from, to, amount } = event;
    const coin = await storage.getCoin(address);

    if (coin === undefined) {
      console.warn(`[TransferredHandler] ${address}: coin is not found`);
      return;
    }

    const counts = (address: string) => countsAsHolder(coin, address);

    storage.addTransfer(
      new Transfer({
        id: randomUUID(),
        coin: coin,
        from,
        to,
        amount,
        blockNumber,
        timestamp,
        extrinsicHash: txHash,
      })
    );

    // A transfer to oneself moves nothing; only the Transfer row is kept.
    if (from === to) return;

    if (from === NullAddress) {
      console.log(
        `from is NullAddress and amount is added to to account balance ${amount}`
      );

      const toBalance = await storage.getAccountBalance(to, coin);
      if (becameHolder(toBalance.balance, amount) && counts(to)) {
        coin.holders += 1;
      }
      toBalance.balance += amount;
      await storage.setAccountBalance(toBalance);

      coin.circulatingSupply = coin.circulatingSupply + amount;
    } else {
      const fromBalance = await storage.getAccountBalance(from, coin);
      const before = fromBalance.balance;
      // Floored: an index that is behind the chain must never show a negative balance.
      deductBalance(fromBalance, amount);

      if (to === NullAddress) {
        coin.circulatingSupply = coin.circulatingSupply - amount;
        coin.burned = coin.burned + amount;
      } else {
        const toBalance = await storage.getAccountBalance(to, coin);
        if (becameHolder(toBalance.balance, amount) && counts(to)) {
          coin.holders += 1;
        }
        toBalance.balance += amount;
        await storage.setAccountBalance(toBalance);

        const isFromAdmin = coin.admins.includes(from);
        const isToAdmin = coin.admins.includes(to);

        if (isFromAdmin && !isToAdmin) {
          coin.distributed += amount;
        } else if (!isFromAdmin && isToAdmin) {
          coin.distributed -= amount;
        }
      }

      // Only a sender that held tokens (in the index) can stop being a holder.
      if (leftHolders(before, fromBalance.balance) && counts(from)) {
        coin.holders -= 1;
      }
      await storage.setAccountBalance(fromBalance);
    }

    coin.holders = Math.max(coin.holders, 0);
    await storage.setCoin(new Coin({ ...coin }));
  }
}
