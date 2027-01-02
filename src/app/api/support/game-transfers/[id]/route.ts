import { sql } from "drizzle-orm";
import { SupportError, botEventsFor, editsFor, ledgerFor, support, syncsAround, toId } from "@/lib/support-api";
import { TRANSFER_ROWS } from "@/lib/support-rows";

/** GET /api/support/game-transfers/:id — the whole story of one game transfer. */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return support(request, async ({ casinoId, q }) => {
    const transferId = toId(id);
    const [transfer] = await q<{ player_id: number }>(sql`${TRANSFER_ROWS}
      where g.transfer_id = ${transferId}
        ${casinoId ? sql`and p.company_entity_id = ${casinoId}` : sql``}`);
    if (!transfer) throw new SupportError(404, "Game transfer not found");
    const playerId = transfer.player_id;
    return {
      game_transfer: transfer,
      ledger: await ledgerFor(q, { types: ["game_transfer", "recommend_bonus"], referenceId: transferId, playerId }),
      edits: await editsFor(q, "game_transfer", transferId),
      bot_events: await botEventsFor(q, "game_transfer_id", transferId),
      balance_syncs: await syncsAround(q, {
        playerId,
        from: sql`(select created_at - interval '2 minutes' from game_transfers where transfer_id = ${transferId})`,
        to: sql`(select coalesce(completed_at, created_at) + interval '10 minutes' from game_transfers where transfer_id = ${transferId})`,
      }),
    };
  });
}
