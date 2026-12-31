import { sql } from "drizzle-orm";
import { SupportError, last4, myt, support } from "@/lib/support-api";

/** GET /api/support/balances?casino_id= — bank and kiosk balances right now. */
export async function GET(request: Request) {
  return support(request, async ({ casinoId, q }) => {
    if (!casinoId) throw new SupportError(400, "casino_id is required");
    return {
      banks: await q(sql`
        select a.account_id as bank_account_id, a.bank_name, a.label,
               ${last4(sql`a.account_number`)} as account_number, a.status::text as status,
               a.current_balance::float8 as balance
          from bank_accounts a where a.entity_id = ${casinoId} order by a.status, a.account_id`),
      kiosks: await q(sql`
        select k.bo_account_id as kiosk_id, k.game_name as game, k.bo_label as label,
               k.status::text as status, k.current_credit::float8 as credit
          from provider_bo_accounts k where k.company_entity_id = ${casinoId} order by k.status, k.game_name`),
      kiosk_adjustments: await q(sql`
        select j.adjustment_id, k.game_name as game, j.amount::float8 as amount, j.reason,
               u.username as by_user, ${myt(sql`j.created_at`)} as at
          from provider_bo_adjustments j
          join provider_bo_accounts k using (bo_account_id)
          left join users u on u.user_id = j.handled_by_user_id
         where k.company_entity_id = ${casinoId} order by j.adjustment_id desc limit 50`),
    };
  });
}
