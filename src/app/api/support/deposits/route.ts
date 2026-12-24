import { sql, type SQL } from "drizzle-orm";
import {
  dayRange, inDays, intParam, numParam, oneOf, paging, support, textParam, where,
} from "@/lib/support-api";
import { DEPOSIT_ROWS } from "@/lib/support-rows";

const STATUSES = ["pending_match", "pending", "matched", "approved", "processing", "completed", "failed"] as const;

/** GET /api/support/deposits — search deposits, newest first. */
export async function GET(request: Request) {
  return support(request, async ({ sp, casinoId, q }) => {
    const { limit, beforeId } = paging(sp);
    const parts: SQL[] = inDays(sql`d.deposit_date`, dayRange(sp));
    if (casinoId) parts.push(sql`d.company_entity_id = ${casinoId}`);
    if (beforeId) parts.push(sql`d.deposit_id < ${beforeId}`);
    const playerId = intParam(sp, "player_id");
    if (playerId) parts.push(sql`d.player_id = ${playerId}`);
    const player = textParam(sp, "player");
    if (player) parts.push(sql`lower(d.player_username) = lower(${player})`);
    const status = oneOf(sp, "status", STATUSES);
    if (status) parts.push(sql`d.status::text = ${status}`);
    const mode = oneOf(sp, "mode", ["auto", "manual"]);
    if (mode) parts.push(sql`d.skip_bot = ${mode === "manual"}`);
    const amount = numParam(sp, "amount");
    if (amount !== null) parts.push(sql`d.deposit_amount = ${amount}`);
    const bank = intParam(sp, "bank_account_id");
    if (bank) parts.push(sql`d.received_into_account_id = ${bank}`);
    const game = textParam(sp, "game");
    if (game) parts.push(sql`lower(d.selected_game) = lower(${game})`);

    const rows = await q(sql`${DEPOSIT_ROWS} ${where(parts)} order by d.deposit_id desc limit ${limit}`);
    return {
      count: rows.length,
      deposits: rows,
      next_before_id: rows.length === limit ? rows[rows.length - 1].deposit_id : null,
    };
  });
}
