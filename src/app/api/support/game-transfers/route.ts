import { sql, type SQL } from "drizzle-orm";
import { dayRange, inDays, intParam, oneOf, paging, support, textParam, where } from "@/lib/support-api";
import { TRANSFER_ROWS } from "@/lib/support-rows";

const STATUSES = ["pending", "solving", "processing", "completed", "failed"] as const;

/** GET /api/support/game-transfers — game transfers and bot-given credits, newest first. */
export async function GET(request: Request) {
  return support(request, async ({ sp, casinoId, q }) => {
    const { limit, beforeId } = paging(sp);
    const parts: SQL[] = inDays(sql`g.created_at`, dayRange(sp));
    if (casinoId) parts.push(sql`p.company_entity_id = ${casinoId}`);
    if (beforeId) parts.push(sql`g.transfer_id < ${beforeId}`);
    const playerId = intParam(sp, "player_id");
    if (playerId) parts.push(sql`g.player_id = ${playerId}`);
    const player = textParam(sp, "player");
    if (player) parts.push(sql`lower(p.username) = lower(${player})`);
    const status = oneOf(sp, "status", STATUSES);
    if (status) parts.push(sql`g.status::text = ${status}`);
    const mode = oneOf(sp, "mode", ["auto", "manual"]);
    if (mode) parts.push(sql`g.skip_bot = ${mode === "manual"}`);

    const rows = await q(sql`${TRANSFER_ROWS} ${where(parts)} order by g.transfer_id desc limit ${limit}`);
    return {
      count: rows.length,
      game_transfers: rows,
      next_before_id: rows.length === limit ? rows[rows.length - 1].transfer_id : null,
    };
  });
}
