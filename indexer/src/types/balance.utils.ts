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
