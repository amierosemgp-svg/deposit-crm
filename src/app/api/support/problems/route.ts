import { sql } from "drizzle-orm";
import { SupportError, intParam, myt, support } from "@/lib/support-api";

const MAX_DAYS = 14;

/**
 * GET /api/support/problems?casino_id=&days= — records that look wrong, each
 * kind one this desk has actually had. They are leads to check, not verdicts:
 * a player can truly deposit RM 20 twice in ten minutes.
 */
export async function GET(request: Request) {
  return support(request, async ({ sp, casinoId, q }) => {
    const days = intParam(sp, "days") ?? 2;
    if (days > MAX_DAYS) throw new SupportError(400, `days can be at most ${MAX_DAYS}`);
    const since = sql`now() - make_interval(days => ${days})`;
    const depCasino = casinoId ? sql`and d.company_entity_id = ${casinoId}` : sql``;
    const playerCasino = casinoId ? sql`and p.company_entity_id = ${casinoId}` : sql``;

    return {
      days,
      // Auto deposits the bot has not finished 10 minutes on.
      stuck_deposits: await q(sql`
        select d.deposit_id, d.company_entity_id as casino_id, d.player_username as player,
               d.status::text as status, d.total_amount::float8 as total, d.selected_game as game,
               ${myt(sql`d.created_at`)} as created_at
          from deposits d
         where not d.skip_bot and d.status::text in ('pending', 'approved', 'processing')
           and d.created_at between ${since} and now() - interval '10 minutes' ${depCasino}
         order by d.deposit_id desc limit 100`),
      stuck_withdrawals: await q(sql`
        select w.withdrawal_id, p.company_entity_id as casino_id, p.username as player,
               w.status::text as status, w.requested_amount::float8 as requested, w.game_name as game,
               ${myt(sql`w.created_at`)} as created_at
          from withdrawals w join players p on p.player_id = w.player_id
         where not w.skip_bot and w.status = 'requested'
           and w.created_at between ${since} and now() - interval '10 minutes' ${playerCasino}
         order by w.withdrawal_id desc limit 100`),
      stuck_game_transfers: await q(sql`
        select g.transfer_id, p.company_entity_id as casino_id, p.username as player,
               g.status::text as status, g.from_game, g.to_game, g.transfer_amount::float8 as amount,
               ${myt(sql`g.created_at`)} as created_at
          from game_transfers g join players p on p.player_id = g.player_id
         where not g.skip_bot and g.status::text in ('pending', 'solving', 'processing')
           and g.created_at between ${since} and now() - interval '10 minutes' ${playerCasino}
         order by g.transfer_id desc limit 100`),
      // CS keyed one amount and another was booked (104 saved as 0.26).
      wrong_pull_amounts: await q(sql`
        select w.withdrawal_id, p.company_entity_id as casino_id, p.username as player,
               w.requested_amount::float8 as requested, w.credit_pulled_amount::float8 as pulled,
               w.status::text as status, w.game_name as game, ${myt(sql`w.created_at`)} as created_at
          from withdrawals w join players p on p.player_id = w.player_id
         where not w.withdraw_all and w.status::text in ('credits_pulled', 'paid')
           and w.credit_pulled_amount is distinct from w.requested_amount
           and w.created_at > ${since} ${playerCasino}
         order by w.withdrawal_id desc limit 100`),
      // Same player, amount and bank: both done within 10 minutes with the bot in
      // on it, or one still open while its twin within a day is done. Two manual
      // rows are left out: the desk pastes a shift's deposits in one go, so real
      // repeat deposits land in the same second (900 pairs a week).
      possible_duplicates: await q(sql`
        select d.deposit_id, x.deposit_id as other_deposit_id, d.company_entity_id as casino_id,
               d.player_username as player, d.deposit_amount::float8 as amount,
               d.status::text as status, x.status::text as other_status,
               ${myt(sql`d.deposit_date`)} as deposit_date, ${myt(sql`x.deposit_date`)} as other_deposit_date
          from deposits d
          join deposits x on x.player_id = d.player_id and x.deposit_id > d.deposit_id
           and x.deposit_amount = d.deposit_amount
           and x.received_into_account_id is not distinct from d.received_into_account_id
           and x.status::text <> 'failed'
           and x.deposit_date between d.deposit_date - interval '1 day' and d.deposit_date + interval '1 day'
         where d.status::text <> 'failed' and d.deposit_date > ${since} ${depCasino}
           and case when d.status = 'completed' and x.status = 'completed'
                    then not (d.skip_bot and x.skip_bot)
                     and abs(extract(epoch from x.deposit_date - d.deposit_date)) < 600
                    else d.status = 'completed' or x.status = 'completed' end
         order by d.deposit_id desc limit 100`),
      // The bot read back a different login than the one CS chose, and never the
      // chosen one: the points probably went into the wrong ID.
      wrong_game_id: await q(sql`
        select d.deposit_id, d.company_entity_id as casino_id, d.player_username as player,
               d.selected_game as game, d.selected_game_username as chosen_id,
               string_agg(distinct s.login, ', ') as bot_used_id, d.total_amount::float8 as total,
               ${myt(sql`d.deposit_date`)} as deposit_date
          from deposits d
          join (select t.player_id, lower(t.game_name) as game, t.details->>'game_username' as login, t.created_at
                  from transactions t
                 where t.type = 'bo_adjustment' and t.details->>'action' = 'balance_sync'
                   and t.details->>'game_username' <> '' and t.created_at > ${since}) s
            on s.player_id = d.player_id and s.game = lower(d.selected_game)
           and s.created_at between d.created_at and d.created_at + interval '3 minutes'
         where not d.skip_bot and d.selected_game_username is not null
           and d.deposit_date > ${since} ${depCasino}
         group by d.deposit_id
        having bool_and(lower(s.login) <> lower(d.selected_game_username))
         order by d.deposit_id desc limit 100`),
      failed_bot_jobs: await q(sql`
        select * from (
          select 'deposit' as job, d.deposit_id as id, d.company_entity_id as casino_id,
                 d.player_username as player, d.total_amount::float8 as amount, d.selected_game as game,
                 d.edit_note as note, ${myt(sql`d.updated_at`)} as failed_at
            from deposits d
           where not d.skip_bot and d.status = 'failed' and d.deposit_date > ${since} ${depCasino}
          union all
          select 'game_transfer', g.transfer_id, p.company_entity_id, p.username,
                 g.transfer_amount::float8, g.to_game, g.note, ${myt(sql`g.completed_at`)}
            from game_transfers g join players p on p.player_id = g.player_id
           where not g.skip_bot and g.status = 'failed' and g.created_at > ${since} ${playerCasino}
        ) f order by failed_at desc nulls last limit 100`),
    };
  });
}
