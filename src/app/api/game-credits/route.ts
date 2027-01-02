import { and, eq, getTableColumns, inArray } from "drizzle-orm";
import { db } from "@/db";
import { gameCredits, players } from "@/db/schema";
import { authErrorResponse, requireUser } from "@/lib/auth";
import { jsonError } from "@/lib/api-helpers";

/** Most players one call may ask for — the same cap as hydrating members. */
const MAX_PLAYERS = 500;

/**
 * GET /api/game-credits?players=1,2,3 — the last known game balances of exactly
 * these players.
 *
 * Every balance in scope used to ride in /api/state: 7,900 rows, over half of a
 * payload every open tab re-reads each ten seconds, for the few screens that
 * show a balance. They ask for the players they are showing instead.
 */
export async function GET(request: Request) {
  try {
    const user = await requireUser();
    const ids = [
      ...new Set(
        (new URL(request.url).searchParams.get("players") ?? "")
          .split(",")
          .map((v) => Number(v.trim()))
          .filter((n) => Number.isInteger(n) && n > 0),
      ),
    ];
    if (ids.length > MAX_PLAYERS) return jsonError(`Too many players — ${MAX_PLAYERS} at a time`);
    if (!ids.length || user.companyIds?.length === 0) return Response.json({ game_credits: [] });

    const rows = await db
      .select(getTableColumns(gameCredits))
      .from(gameCredits)
      .innerJoin(players, eq(players.player_id, gameCredits.player_id))
      .where(
        and(
          inArray(gameCredits.player_id, ids),
          user.companyIds === null ? undefined : inArray(players.company_entity_id, user.companyIds),
        ),
      );
    return Response.json({ game_credits: rows });
  } catch (e) {
    return authErrorResponse(e) ?? (console.error(e), jsonError("Server error", 500));
  }
}
