import { eq } from "drizzle-orm";
import { db } from "@/db";
import { gameCredits, players, transactions, withdrawals } from "@/db/schema";
import { canActOnClaim } from "@/lib/claims";
import { AuthError, authErrorResponse, requireWriteUser } from "@/lib/auth";
import { creditWhere, resolveGameLogin } from "@/lib/game-credits";
import { moveKioskCredit } from "@/lib/kiosk-credit";
import { jsonError } from "@/lib/api-helpers";

/**
 * POST /api/withdrawals/:id/pull — auto pull-back.
 * Atomically books the requested amount as pulled (wallet debited up to its balance)
 * and moves the withdrawal to credits_pulled.
 */
export async function POST(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const user = await requireWriteUser();
    const { id } = await params;
    const withdrawalId = Number(id);

    const result = await db.transaction(async (txn) => {
      const [row] = await txn
        .select()
        .from(withdrawals)
        .where(eq(withdrawals.withdrawal_id, withdrawalId))
        .for("update");
      if (!row) throw new AuthError(404, "Withdrawal not found");
      if (row.status !== "requested") {
        throw new AuthError(409, `Withdrawal is "${row.status}", expected requested`);
      }
      // Same rule as approving a deposit: claim it, then act. Pulling moves
      // real credit under your name, so it needs an owner — a company leader
      // pulling a colleague's takes the claim with it.
      if (!canActOnClaim(user, row.assigned_to_user_id)) {
        throw new AuthError(
          409,
          row.assigned_to_user_id
            ? "That withdrawal is handled by someone else"
            : "Assign this withdrawal to yourself before pulling credits",
        );
      }

      const [player] = await txn
        .select()
        .from(players)
        .where(eq(players.player_id, row.player_id));
      if (
        user.companyIds !== null &&
        !user.companyIds.includes(player.company_entity_id)
      ) {
        throw new AuthError(403, "Withdrawal is outside your company scope");
      }

      const login = resolveGameLogin(
        player?.game_accounts ?? null,
        row.game_name,
        row.game_username,
      );
      const [credit] = await txn
        .select()
        .from(gameCredits)
        .where(creditWhere(row.player_id, row.game_name, login))
        .for("update");
      const balance = credit?.current_balance ?? 0;
      // A fixed request takes exactly what CS keyed. Our cached balance is
      // often behind the provider (a win since the last sync), so capping by
      // it booked 50.05 of a 410 pull. Only the wallet debit is capped — the
      // wallet never goes negative. A withdraw-all still takes the cache.
      const pulled = row.withdraw_all ? balance : row.requested_amount;
      const debited = Math.min(balance, pulled);
      if (pulled <= 0) {
        throw new AuthError(422, `No ${row.game_name} balance to pull for this player`);
      }

      const nowIso = new Date().toISOString();
      await txn
        .update(gameCredits)
        .set({
          current_balance: +(balance - debited).toFixed(2),
          last_updated_at: nowIso,
        })
        .where(creditWhere(row.player_id, row.game_name, login));


      // The credit is back in the kiosk the moment it leaves the player's
      // wallet, so the company's float goes up here — not at payment, which
      // moves cash out of a bank and never touches a kiosk.
      await moveKioskCredit(txn, {
        companyEntityId: player?.company_entity_id ?? null,
        gameName: row.game_name,
        delta: pulled,
      });

      const [updated] = await txn
        .update(withdrawals)
        .set({
          status: "credits_pulled",
          credit_pulled_amount: pulled,
          handled_by_user_id: user.user_id,
          assigned_to_user_id: user.user_id,
          updated_at: nowIso,
        })
        .where(eq(withdrawals.withdrawal_id, withdrawalId))
        .returning();

      await txn.insert(transactions).values({
        player_id: row.player_id,
        entity_id: player.company_entity_id,
        type: "credit_pull",
        amount: pulled,
        game_name: row.game_name,
        reference_id: row.withdrawal_id,
        user_id: user.user_id,
        details: {
          requested: row.requested_amount,
          // Which ID it came out of, for a later correction or delete.
          game_username: login,
          balance_before: balance,
          // What left the wallet — `pulled` capped at the balance. A
          // correction or delete reads this to know what to give back (see
          // walletDebitedByPull).
          wallet_debited: debited,
        },
      });

      return updated;
    });

    return Response.json({ withdrawal: result });
  } catch (e) {
    return (
      authErrorResponse(e) ?? (console.error(e), jsonError("Server error", 500))
    );
  }
}
