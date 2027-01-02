import { and, asc, eq } from "drizzle-orm";
import { db } from "@/db";
import { gameCredits, gameTransfers, transactions } from "@/db/schema";
import {
  adjustGameCredit,
  applyCreditRebook,
  cappedDebit,
  creditWhere,
  type CreditLeg,
} from "@/lib/game-credits";

type Txn = Parameters<Parameters<typeof db.transaction>[0]>[0];
type TransferRow = typeof gameTransfers.$inferSelect;

/** One booked manual transfer: who, between which wallets, how much. */
export type TransferBooking = {
  playerId: number;
  companyEntityId: number | null;
  from: string;
  fromLogin: string;
  to: string;
  toLogin: string;
  amount: number;
};

/**
 * How much the source wallet is currently down for a booked manual transfer.
 *
 * Not always the amount: a player who won since the CRM last saw the wallet
 * moves more than it held, and the source only ever empties to 0. Giving the
 * whole amount back would invent the win as credit. Every booking records the
 * figure as `from_debited`. One from before that did record the balance it
 * met, which gives the same answer as long as nothing has re-booked the row
 * since; failing both, the amount.
 */
export async function transferDebited(txn: Txn, row: TransferRow): Promise<number> {
  const ledger = await txn
    .select({ amount: transactions.amount, details: transactions.details })
    .from(transactions)
    .where(
      and(
        eq(transactions.reference_id, row.transfer_id),
        eq(transactions.type, "game_transfer"),
        eq(transactions.player_id, row.player_id),
      ),
    )
    .orderBy(asc(transactions.transaction_id));

  let debited: number | null = null;
  for (const entry of ledger) {
    const d = (entry.details ?? {}) as {
      action?: string;
      from_debited?: number;
      cached_from_balance?: number;
      rebooked?: boolean;
    };
    if (d.from_debited !== undefined) debited = Number(d.from_debited);
    else if (d.action === "completed_manually" && d.cached_from_balance !== undefined)
      debited = cappedDebit(Number(d.cached_from_balance), entry.amount);
    else if (d.rebooked) debited = null;
  }
  return debited ?? row.transfer_amount;
}

/**
 * Take a manual transfer's old booking out and lay the new one down. Either
 * half may be absent: no `next` undoes it, no `prev` books it afresh.
 *
 * Floats and the destination wallet are netted, so a small correction is a
 * small move. The source wallet is done in order — give back what was taken,
 * then take the new figure from what that leaves, never below 0 — which is how
 * POST books it. Returns what the source is now down, for the ledger.
 */
export async function rebookTransfer(
  txn: Txn,
  input: {
    prev: (TransferBooking & { debited: number }) | null;
    next: TransferBooking | null;
    nowIso: string;
  },
): Promise<{
  fromDebited: number;
  negativeWallets: Array<{ game: string; login: string; balance: number }>;
}> {
  const { prev, next, nowIso } = input;
  const legs: CreditLeg[] = [];
  const book = (b: TransferBooking, sign: 1 | -1) =>
    legs.push(
      { kind: "wallet", playerId: b.playerId, gameName: b.to, login: b.toLogin, delta: sign * b.amount },
      { kind: "kiosk", companyEntityId: b.companyEntityId, gameName: b.from, delta: sign * b.amount },
      { kind: "kiosk", companyEntityId: b.companyEntityId, gameName: b.to, delta: -sign * b.amount },
    );
  if (prev) {
    legs.push({
      kind: "wallet",
      playerId: prev.playerId,
      gameName: prev.from,
      login: prev.fromLogin,
      delta: prev.debited,
    });
    book(prev, -1);
  }
  if (next) book(next, 1);
  const { negativeWallets } = await applyCreditRebook(txn, legs, nowIso);

  let fromDebited = 0;
  if (next) {
    const [source] = await txn
      .select({ balance: gameCredits.current_balance })
      .from(gameCredits)
      .where(creditWhere(next.playerId, next.from, next.fromLogin))
      .for("update");
    fromDebited = cappedDebit(source?.balance ?? 0, next.amount);
    await adjustGameCredit(txn, {
      playerId: next.playerId,
      gameName: next.from,
      gameUsername: next.fromLogin,
      delta: -fromDebited,
      nowIso,
    });
  }
  return { fromDebited, negativeWallets };
}
