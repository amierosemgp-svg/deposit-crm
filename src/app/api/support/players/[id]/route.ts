import { sql } from "drizzle-orm";
import { SupportError, last4, myt, scrub, support, toId } from "@/lib/support-api";

/** GET /api/support/players/:id — game IDs, balances, totals and recent activity. */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return support(request, async ({ casinoId, q }) => {
    const playerId = toId(id);
    const [player] = await q(sql`
      select p.player_id, p.username, p.company_entity_id as casino_id, c.name as casino,
             p.status::text as status, ${last4(sql`p.contact_number`)} as phone,
             p.total_deposits::float8 as total_deposits, p.total_withdrawals::float8 as total_withdrawals,
             p.game_accounts, up.username as upline, ${myt(sql`p.registration_date`)} as registered_at
        from players p
        left join entities c on c.entity_id = p.company_entity_id
        left join players up on up.player_id = p.upline_player_id
       where p.player_id = ${playerId}
         ${casinoId ? sql`and p.company_entity_id = ${casinoId}` : sql``}`);
    if (!player) throw new SupportError(404, "Player not found");
    const recent = await q(sql`
      select t.transaction_id, t.type::text as type, t.details->>'action' as action,
             t.amount::float8 as amount, t.game_name, t.reference_id, u.username as by_user,
             t.details, ${myt(sql`t.created_at`)} as at
        from transactions t left join users u on u.user_id = t.user_id
       where t.player_id = ${playerId} order by t.transaction_id desc limit 60`);
    return {
      player,
      game_balances: await q(sql`
        select g.game_name, g.game_username, g.current_balance::float8 as balance,
               ${myt(sql`g.last_updated_at`)} as updated_at
          from game_credits g where g.player_id = ${playerId} order by 1, 2`),
      game_id_changes: await q(sql`
        select a.game_name, a.action::text as action, a.old_game_username, a.new_game_username,
               a.source::text as source, u.username as by_user, ${myt(sql`a.created_at`)} as at
          from game_account_audit a left join users u on u.user_id = a.changed_by_user_id
         where a.player_id = ${playerId} order by a.audit_id desc limit 20`),
      recent_activity: recent.map((r) => ({ ...r, details: scrub(r.details) })),
    };
  });
}
