import { sql } from "drizzle-orm";
import { last4, myt } from "@/lib/support-api";

/** Column lists shared by the support API's list and detail views. */

export const DEPOSIT_ROWS = sql`
  select d.deposit_id, d.status::text as status, d.company_entity_id as casino_id, c.name as casino,
         d.player_id, d.player_username as player, d.deposit_amount::float8 as amount,
         d.bonus_amount::float8 as bonus, d.bonus_percentage::float8 as bonus_percentage,
         d.total_amount::float8 as total, d.selected_game as game,
         d.selected_game_username as game_username, not d.skip_bot as auto,
         d.received_into_account_id as bank_account_id, coalesce(b.label, b.bank_name) as bank,
         h.username as handled_by, s.username as assigned_to, d.edit_note, d.remark,
         ${myt(sql`d.deposit_date`)} as deposit_date, ${myt(sql`d.approved_at`)} as approved_at,
         ${myt(sql`d.created_at`)} as created_at, ${myt(sql`d.updated_at`)} as updated_at
    from deposits d
    left join entities c on c.entity_id = d.company_entity_id
    left join bank_accounts b on b.account_id = d.received_into_account_id
    left join users h on h.user_id = d.handled_by_user_id
    left join users s on s.user_id = d.assigned_to_user_id`;

export const WITHDRAWAL_ROWS = sql`
  select w.withdrawal_id, w.status::text as status, p.company_entity_id as casino_id, c.name as casino,
         w.player_id, p.username as player, w.requested_amount::float8 as requested,
         w.credit_pulled_amount::float8 as pulled, w.withdraw_all, w.game_name as game,
         w.game_username, not w.skip_bot as auto, w.bank_name as player_bank,
         ${last4(sql`w.bank_account_number`)} as player_bank_account,
         w.paid_from_account_id as bank_account_id, coalesce(b.label, b.bank_name) as paid_from,
         h.username as handled_by, s.username as assigned_to, w.edit_note, w.remark,
         ${myt(sql`w.created_at`)} as created_at, ${myt(sql`w.paid_at`)} as paid_at,
         ${myt(sql`w.updated_at`)} as updated_at
    from withdrawals w
    join players p on p.player_id = w.player_id
    left join entities c on c.entity_id = p.company_entity_id
    left join bank_accounts b on b.account_id = w.paid_from_account_id
    left join users h on h.user_id = w.handled_by_user_id
    left join users s on s.user_id = w.assigned_to_user_id`;

/** One game ID on both ends is not a move (see isCreditIn): it is a free credit / bonus sent to the bot. */
export const TRANSFER_ROWS = sql`
  select g.transfer_id, g.status::text as status, p.company_entity_id as casino_id, c.name as casino,
         g.player_id, p.username as player,
         case when lower(g.from_game) = lower(g.to_game)
               and (coalesce(g.from_game_username, '') = '' or coalesce(g.to_game_username, '') = ''
                    or lower(g.from_game_username) = lower(g.to_game_username)) then 'credit' else 'transfer' end as kind,
         g.from_game, g.from_game_username, g.to_game, g.to_game_username,
         g.transfer_amount::float8 as amount, g.transfer_all, not g.skip_bot as auto,
         g.attempt_count as attempts, g.note, h.username as handled_by,
         ${myt(sql`g.created_at`)} as created_at, ${myt(sql`g.started_at`)} as started_at,
         ${myt(sql`g.completed_at`)} as completed_at
    from game_transfers g
    join players p on p.player_id = g.player_id
    left join entities c on c.entity_id = p.company_entity_id
    left join users h on h.user_id = g.handled_by_user_id`;
