import type { PlayerBankAccount } from "@/lib/types";

/**
 * A member's saved accounts with this holder on this account number.
 *
 * A withdrawal stores a bank and a number but no name; the name lives on the
 * member's saved account. Matched by number only: going by the bank would
 * rename the holder of another account the member has there. Null when there is
 * nothing to change.
 */
export function withHolder(
  accounts: PlayerBankAccount[] | null | undefined,
  to: { bank?: string | null; number?: string | null; holder?: string | null },
): PlayerBankAccount[] | null {
  const number = to.number?.trim() ?? "";
  const holder = to.holder?.trim() ?? "";
  if (!number || !holder) return null;
  const list = accounts ?? [];
  const i = list.findIndex((a) => a.account_number.trim() === number);
  if (i < 0) {
    return [
      ...list,
      { bank_name: to.bank?.trim() ?? "", account_number: number, account_holder: holder },
    ];
  }
  if (list[i].account_holder.trim() === holder) return null;
  return list.map((a, at) => (at === i ? { ...a, account_holder: holder } : a));
}
