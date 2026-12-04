import { AccountBalance, Coin } from "../model";

/** Curve tokens: the launchpad and the pool hold supply but are not holders. */
export function countsAsHolder(
  coin: Pick<Coin, "excludedHolders">,
  address: string
): boolean {
  return !(coin.excludedHolders ?? []).includes(address);
}

export function deductBalance(balance: AccountBalance, amount: bigint): void {
  balance.balance -= amount;
  if (balance.balance < BigInt(0)) {
    balance.balance = BigInt(0);
  }
}

/** A credit that turns an empty (indexed) balance into a positive one adds a holder. */
export function becameHolder(before: bigint, credit: bigint): boolean {
  return before <= BigInt(0) && before + credit > BigInt(0);
}

/**
 * Only a balance that was positive before the debit can leave the holders. A sender the index
 * already shows at zero (behind the chain, or a zero-amount event) never decrements the count.
 */
export function leftHolders(before: bigint, after: bigint): boolean {
  return before > BigInt(0) && after <= BigInt(0);
}
