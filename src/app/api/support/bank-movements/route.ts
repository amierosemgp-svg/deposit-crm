import { sql } from "drizzle-orm";
import { SupportError, dayRange, inDays, intParam, myt, support } from "@/lib/support-api";

const MAX_DAYS = 31;
const MAX_ROWS = 1000;

/**
 * GET /api/support/bank-movements?bank_account_id=&from=&to= — every movement
 * of one bank account, signed (+ in, − out), with totals per source.
 *
 * The same sources and dates as the CRM's own bank cards (/api/bank-movements):
 * a deposit counts on the day it is booked against, the rest when they happened.
 */
export async function GET(request: Request) {
  return support(request, async ({ sp, casinoId, q }) => {
    const accountId = intParam(sp, "bank_account_id");
    if (!accountId) throw new SupportError(400, "bank_account_id is required (see /balances)");
    const { from, to } = dayRange(sp);
    if (!from || !to) throw new SupportError(400, "from and to are required");
    if ((Date.parse(to) - Date.parse(from)) / 86_400_000 >= MAX_DAYS) {
      throw new SupportError(400, `At most ${MAX_DAYS} days at a time`);
    }
    const [account] = await q(sql`
      select a.account_id as bank_account_id, a.bank_name, a.label, a.entity_id as casino_id,
             a.current_balance::float8 as balance_now
        from bank_accounts a where a.account_id = ${accountId}
         ${casinoId ? sql`and a.entity_id = ${casinoId}` : sql``}`);
    if (!account) throw new SupportError(404, "Bank account not found");

    const inWindow = (col: ReturnType<typeof sql>) => sql.join(inDays(col, { from, to }), sql` and `);
    const movement = sql`
      select 'deposit' as source, d.deposit_id as id, d.deposit_amount as delta, d.deposit_date as at,
             d.player_username::text as detail
        from deposits d where d.status = 'completed' and d.received_into_account_id = ${accountId}
         and ${inWindow(sql`d.deposit_date`)}
      union all
      select 'withdrawal', w.withdrawal_id,
             -coalesce(nullif(w.credit_pulled_amount, 0), w.requested_amount), w.created_at, p.username
        from withdrawals w join players p on p.player_id = w.player_id
       where w.status = 'paid' and w.paid_from_account_id = ${accountId} and ${inWindow(sql`w.created_at`)}
      union all
      select 'expense', e.expense_id, -e.amount, e.created_at, e.description
        from expenses e where e.paid_from_account_id = ${accountId} and ${inWindow(sql`e.created_at`)}
      union all
      select 'salary', null, -s.net_amount, s.paid_at, null
        from salary_payments s
       where s.status = 'paid' and s.paid_from_account_id = ${accountId} and ${inWindow(sql`s.paid_at`)}
      union all
      select 'clear_bank', c.cash_out_id, -c.amount, c.occurred_at, c.taken_by
        from bank_cash_outs c
       where c.reversed_at is null and c.account_id = ${accountId} and ${inWindow(sql`c.occurred_at`)}
      union all
      select 'leader_transfer', t.transfer_id,
             case when t.to_account_id = ${accountId} then t.amount else -t.amount end, t.created_at, null
        from leader_transfers t
       where ${accountId} in (t.from_account_id, t.to_account_id) and ${inWindow(sql`t.created_at`)}
      union all
      select 'bank_transfer', b.transfer_id,
             case when b.to_account_id = ${accountId} then b.amount else -b.amount end, b.created_at, b.reference
        from bank_transfers b
       where b.status = 'confirmed' and ${accountId} in (b.from_account_id, b.to_account_id)
         and ${inWindow(sql`b.created_at`)}`;

    const rows = await q(sql`
      select m.source, m.id, m.delta::float8 as amount, m.detail, ${myt(sql`m.at`)} as at
        from (${movement}) m order by m.at desc limit ${MAX_ROWS}`);
    const totals = await q<{ net: number }>(sql`
      select m.source, count(*)::int as count,
             coalesce(sum(m.delta) filter (where m.delta > 0), 0)::float8 as money_in,
             coalesce(sum(-m.delta) filter (where m.delta < 0), 0)::float8 as money_out,
             sum(m.delta)::float8 as net
        from (${movement}) m group by m.source order by m.source`);
    return {
      account,
      net: Math.round(totals.reduce((a, t) => a + t.net, 0) * 100) / 100,
      totals,
      movements: rows,
      truncated: rows.length === MAX_ROWS,
    };
  });
}
