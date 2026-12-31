import { sql } from "drizzle-orm";
import { myt, scrub, support } from "@/lib/support-api";

/**
 * GET /api/support/bots?casino_id= — is the bot up, what is waiting for it, and
 * what went wrong lately.
 *
 * Bot health is per program, not per casino, so every key sees the same list;
 * the waiting jobs are the casino's own.
 */
export async function GET(request: Request) {
  return support(request, async ({ casinoId, keyCasinoId, q }) => {
    const mine = casinoId ? sql`and casino_id = ${casinoId}` : sql``;
    const errors = await q(sql`
      select e.bot_id, e.event, e.level::text as level, e.message, e.context,
             ${myt(sql`e.created_at`)} as at
        from (select * from bot_events order by event_id desc limit 20000) e
       where e.level::text in ('warn', 'error')
         ${
           // An event names no casino unless its context does. A one-casino key
           // gets only the ones known to be its own.
           keyCasinoId || casinoId ? sql`and e.context->>'entity_id' = ${String(casinoId)}` : sql``
         }
       order by e.event_id desc limit 50`);
    const bots = await q(sql`
        select b.bot_id, b.last_heartbeat_at > now() - interval '90 seconds' as online,
               b.state::text as state, b.step, b.error,
               ${myt(sql`b.last_heartbeat_at`)} as last_seen,
               ${myt(sql`b.last_transaction_at`)} as last_job_at
          from bot_health b order by b.last_heartbeat_at desc`);
    return {
      bots: bots.map((b) => ({ ...b, step: scrub(b.step), error: scrub(b.error) })),
      waiting_jobs: await q(sql`
        select casino_id, job, game, status, count(*)::int as count, ${myt(sql`min(at)`)} as oldest
          from (
            select d.company_entity_id as casino_id, 'deposit' as job, d.selected_game as game,
                   d.status::text as status, d.created_at as at
              from deposits d
             where not d.skip_bot and d.status::text in ('pending', 'approved', 'processing')
               and d.created_at > now() - interval '30 days'
            union all
            select p.company_entity_id, 'withdrawal', w.game_name, w.status::text, w.created_at
              from withdrawals w join players p on p.player_id = w.player_id
             where not w.skip_bot and w.status = 'requested' and w.created_at > now() - interval '30 days'
            union all
            select p.company_entity_id, 'game_transfer', g.from_game, g.status::text, g.created_at
              from game_transfers g join players p on p.player_id = g.player_id
             where not g.skip_bot and g.status::text in ('pending', 'solving', 'processing')
          ) j where true ${mine}
         group by 1, 2, 3, 4 order by min(at)`),
      recent_problems: errors.map((r) => ({
        ...r, message: scrub(r.message), context: scrub(r.context),
      })),
    };
  });
}
