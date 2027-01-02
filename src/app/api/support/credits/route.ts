import { sql, type SQL } from "drizzle-orm";
import { dayRange, inDays, intParam, support, textParam, paging, scrub, myt, where } from "@/lib/support-api";

/**
 * GET /api/support/credits — free credits and recommend bonuses, newest first.
 * A free credit sent to the bot is also in /game-transfers, with kind "credit".
 */
export async function GET(request: Request) {
  return support(request, async ({ sp, casinoId, q }) => {
    const { limit } = paging(sp);
    const range = dayRange(sp);
    const playerId = intParam(sp, "player_id");
    const player = textParam(sp, "player");

    const free: SQL[] = [
      sql`t.type = 'game_topup'`,
      sql`t.details->>'action' in ('free_credit', 'free_credit_deleted')`,
      ...inDays(sql`t.created_at`, range),
    ];
    const bonus: SQL[] = inDays(sql`r.created_at`, range);
    if (casinoId) {
      free.push(sql`t.entity_id = ${casinoId}`);
      bonus.push(sql`up.company_entity_id = ${casinoId}`);
    }
    if (playerId) {
      free.push(sql`t.player_id = ${playerId}`);
      bonus.push(sql`(r.upline_player_id = ${playerId} or r.downline_player_id = ${playerId})`);
    }
    if (player) {
      free.push(sql`lower(p.username) = lower(${player})`);
      bonus.push(sql`(lower(up.username) = lower(${player}) or lower(dn.username) = lower(${player}))`);
    }
    const freeRows = await q(sql`
      select t.transaction_id, t.details->>'action' as action, t.entity_id as casino_id, t.player_id,
             p.username as player, t.amount::float8 as amount, t.game_name as game, t.details,
             u.username as by_user, ${myt(sql`t.created_at`)} as at
        from transactions t join players p on p.player_id = t.player_id
        left join users u on u.user_id = t.user_id
        ${where(free)} order by t.created_at desc limit ${limit}`);
    return {
      free_credits: freeRows.map((r) => ({ ...r, details: scrub(r.details) })),
      recommend_bonuses: await q(sql`
        select r.bonus_id, r.status::text as status, up.company_entity_id as casino_id,
               up.username as given_to, dn.username as earned_from, r.deposit_id,
               r.deposit_amount::float8 as deposit_amount, r.bonus_percentage::float8 as bonus_percentage,
               r.bonus_amount::float8 as amount, r.game_name as game, not r.skip_bot as auto,
               r.game_transfer_id, u.username as assigned_by, r.note,
               ${myt(sql`r.assigned_at`)} as assigned_at, ${myt(sql`r.created_at`)} as created_at
          from referral_bonuses r
          join players up on up.player_id = r.upline_player_id
          join players dn on dn.player_id = r.downline_player_id
          left join users u on u.user_id = r.assigned_by_user_id
          ${where(bonus)} order by r.bonus_id desc limit ${limit}`),
    };
  });
}
