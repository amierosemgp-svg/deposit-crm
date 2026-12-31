import { sql, type SQL } from "drizzle-orm";
import { SupportError, support, textParam, where } from "@/lib/support-api";

/** GET /api/support/players?username= | ?game_username= — find a player. */
export async function GET(request: Request) {
  return support(request, async ({ sp, casinoId, q }) => {
    const username = textParam(sp, "username");
    const login = textParam(sp, "game_username");
    if (!username && !login) throw new SupportError(400, "Give username or game_username");
    const parts: SQL[] = [];
    if (casinoId) parts.push(sql`p.company_entity_id = ${casinoId}`);
    if (username) parts.push(sql`lower(p.username) = lower(${username})`);
    if (login) {
      parts.push(sql`p.game_accounts @> ${JSON.stringify([{ game_username: login }])}::jsonb`);
    }
    const players = await q(sql`
      select p.player_id, p.username, p.company_entity_id as casino_id, c.name as casino,
             p.status::text as status, p.game_accounts
        from players p left join entities c on c.entity_id = p.company_entity_id
        ${where(parts)} order by p.player_id limit 20`);
    return { count: players.length, players };
  });
}
