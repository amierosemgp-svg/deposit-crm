import { sql } from "drizzle-orm";
import {
  SupportError, botEventsFor, editsFor, ledgerFor, myt, support, syncsAround, toId,
} from "@/lib/support-api";
import { DEPOSIT_ROWS } from "@/lib/support-rows";

/**
 * GET /api/support/deposits/:id — the whole story of one deposit: the row, what
 * it moved, who edited it, what the bot did, and lookalikes that may be the
 * same deposit keyed twice.
 */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return support(request, async ({ casinoId, q }) => {
    const depositId = toId(id);
    const [deposit] = await q<{ player_id: number }>(sql`${DEPOSIT_ROWS}
      where d.deposit_id = ${depositId}
        ${casinoId ? sql`and d.company_entity_id = ${casinoId}` : sql``}`);
    if (!deposit) {
      // A deleted one leaves its trail behind; say so rather than "never was".
      const [gone] = await q(sql`
        select a.summary, ${myt(sql`a.occurred_at`)} as at from activity_log a
         where a.target_type = 'deposit' and a.target_id = ${depositId} and a.action = 'deposit.deleted'
           ${casinoId ? sql`and a.company_entity_id = ${casinoId}` : sql``} limit 1`);
      throw new SupportError(404, gone ? `Deleted at ${gone.at}: ${gone.summary}` : "Deposit not found");
    }
    const playerId = deposit.player_id;
    return {
      deposit,
      ledger: await ledgerFor(q, {
        types: ["deposit", "game_topup", "bonus"], referenceId: depositId, playerId,
      }),
      edits: await editsFor(q, "deposit", depositId),
      bot_events: await botEventsFor(q, "deposit_id", depositId),
      balance_syncs: await syncsAround(q, {
        playerId,
        from: sql`(select created_at - interval '2 minutes' from deposits where deposit_id = ${depositId})`,
        to: sql`(select updated_at + interval '10 minutes' from deposits where deposit_id = ${depositId})`,
      }),
      similar_deposits: await q(sql`${DEPOSIT_ROWS}
        join deposits me on me.deposit_id = ${depositId}
        where d.player_id = me.player_id and d.deposit_id <> me.deposit_id
          and d.deposit_amount = me.deposit_amount
          and d.deposit_date between me.deposit_date - interval '24 hours' and me.deposit_date + interval '24 hours'
        order by d.deposit_id limit 20`),
    };
  });
}
