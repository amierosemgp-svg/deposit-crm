import { sql, type SQL } from "drizzle-orm";
import {
  dayRange, inDays, intParam, numParam, oneOf, paging, support, textParam, where,
} from "@/lib/support-api";
import { WITHDRAWAL_ROWS } from "@/lib/support-rows";

const STATUSES = ["requested", "credits_pulled", "paid", "failed"] as const;

/** GET /api/support/withdrawals — search withdrawals, newest first. */
export async function GET(request: Request) {
  return support(request, async ({ sp, casinoId, q }) => {
    const { limit, beforeId } = paging(sp);
    const parts: SQL[] = inDays(sql`w.created_at`, dayRange(sp));
    if (casinoId) parts.push(sql`p.company_entity_id = ${casinoId}`);
    if (beforeId) parts.push(sql`w.withdrawal_id < ${beforeId}`);
    const playerId = intParam(sp, "player_id");
    if (playerId) parts.push(sql`w.player_id = ${playerId}`);
    const player = textParam(sp, "player");
    if (player) parts.push(sql`lower(p.username) = lower(${player})`);
    const status = oneOf(sp, "status", STATUSES);
    if (status) parts.push(sql`w.status::text = ${status}`);
    const mode = oneOf(sp, "mode", ["auto", "manual"]);
    if (mode) parts.push(sql`w.skip_bot = ${mode === "manual"}`);
    const amount = numParam(sp, "amount");
    if (amount !== null) parts.push(sql`(w.requested_amount = ${amount} or w.credit_pulled_amount = ${amount})`);
    const bank = intParam(sp, "bank_account_id");
    if (bank) parts.push(sql`w.paid_from_account_id = ${bank}`);
    const game = textParam(sp, "game");
    if (game) parts.push(sql`lower(w.game_name) = lower(${game})`);

    const rows = await q(sql`${WITHDRAWAL_ROWS} ${where(parts)} order by w.withdrawal_id desc limit ${limit}`);
    return {
      count: rows.length,
      withdrawals: rows,
      next_before_id: rows.length === limit ? rows[rows.length - 1].withdrawal_id : null,
    };
  });
}
