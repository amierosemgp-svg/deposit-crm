import { sql } from "drizzle-orm";
import {
  SupportError, botEventsFor, editsFor, ledgerFor, myt, support, syncsAround, toId,
} from "@/lib/support-api";
import { WITHDRAWAL_ROWS } from "@/lib/support-rows";

/** GET /api/support/withdrawals/:id — the whole story of one withdrawal. */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return support(request, async ({ casinoId, q }) => {
    const withdrawalId = toId(id);
    const [withdrawal] = await q<{ player_id: number }>(sql`${WITHDRAWAL_ROWS}
      where w.withdrawal_id = ${withdrawalId}
        ${casinoId ? sql`and p.company_entity_id = ${casinoId}` : sql``}`);
    if (!withdrawal) {
      const [gone] = await q(sql`
        select a.summary, ${myt(sql`a.occurred_at`)} as at from activity_log a
         where a.target_type = 'withdrawal' and a.target_id = ${withdrawalId} and a.action = 'withdrawal.deleted'
           ${casinoId ? sql`and a.company_entity_id = ${casinoId}` : sql``} limit 1`);
      throw new SupportError(404, gone ? `Deleted at ${gone.at}: ${gone.summary}` : "Withdrawal not found");
    }
    const playerId = withdrawal.player_id;
    return {
      withdrawal,
      ledger: await ledgerFor(q, {
        types: ["withdrawal", "credit_pull"], referenceId: withdrawalId, playerId,
      }),
      edits: await editsFor(q, "withdrawal", withdrawalId),
      bot_events: await botEventsFor(q, "withdrawal_id", withdrawalId),
      balance_syncs: await syncsAround(q, {
        playerId,
        from: sql`(select created_at - interval '10 minutes' from withdrawals where withdrawal_id = ${withdrawalId})`,
        to: sql`(select updated_at + interval '10 minutes' from withdrawals where withdrawal_id = ${withdrawalId})`,
      }),
    };
  });
}
