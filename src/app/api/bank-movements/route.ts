import { sql, type SQL } from "drizzle-orm";
import { db } from "@/db";
import { authErrorResponse, requireUser } from "@/lib/auth";
import { jsonError, visibleEntityIds } from "@/lib/api-helpers";
import { all, inBusinessDays, inList } from "@/lib/report-sql";

/**
 * GET /api/bank-movements?from=&to=&company= — what actually moved through each
 * bank account over a period.
 *
 * Six things move a bank balance, and the cards used to show none of them:
 *
 *   in    deposits received, leader transfers received, bank transfers received
 *   out   withdrawals paid, expenses paid, salaries paid, Clear Bank taken out,
 *         leader transfers sent, bank transfers sent
 *
 * Both cards previously showed `current_balance` filtered by the account's
 * collect/payout role. Every account at this operator is role `both`, so the
 * two filters selected the same accounts and the two cards printed the same
 * figure — and the figure was the balance, not the flow. The role flag cannot
 * answer this in principle: the account labelled "HLB Payout" has taken five
 * deposits and paid no withdrawals. So nothing here consults it. The
 * transaction knows which account it moved, and that is the only thing asked.
 *
 * Aggregated in SQL rather than in the browser because /api/state ships at most
 * 500 deposits. The card was counting from that slice and showing CIMB "33 dep"
 * against a real 1,393 for the month — a figure that was not wrong by a rounding
 * error but by a factor of forty, and that got worse as the desk got busier.
 *
 * Leaving out Clear Bank and expenses would understate outflow by about a
 * quarter (Clear Bank alone is ~31% of money leaving the banks), which is the
 * same class of unexplained difference the operator spent a week reconciling.
 */

/** Amounts a withdrawal really took: what was pulled, else what was asked. */
const WITHDRAWN = sql`coalesce(nullif(w.credit_pulled_amount, 0), w.requested_amount)`;

export async function GET(request: Request) {
  try {
    const user = await requireUser();
    const sp = new URL(request.url).searchParams;
    const from = (sp.get("from") ?? "").trim() || null;
    const to = (sp.get("to") ?? "").trim() || null;
    const companyRaw = (sp.get("company") ?? "").trim();
    const companyId = companyRaw ? Number(companyRaw) : null;
    if (companyRaw && !Number.isInteger(companyId)) {
      return jsonError("Bad company");
    }
    const isDay = (v: string | null) => v === null || /^\d{4}-\d{2}-\d{2}$/.test(v);
    if (!isDay(from) || !isDay(to)) return jsonError("Bad date, expected YYYY-MM-DD");

    // Which accounts this user may see at all.
    const visible = await visibleEntityIds(user);
    if (visible !== null && visible.length === 0) return Response.json({ accounts: [] });
    const scopeWhere: SQL[] = [];
    if (visible !== null) scopeWhere.push(inList(sql`a.entity_id`, visible));
    // A casino's view carries its leader's own accounts too: that is the
    // company the casino's float is topped up from and swept back to, and the
    // desk wants both balances in front of it.
    if (companyId !== null) {
      scopeWhere.push(sql`(a.entity_id = ${companyId} OR a.entity_id = (
        SELECT e.parent_entity_id FROM entities e
         WHERE e.entity_id = ${companyId} AND e.entity_type = 'company'))`);
    }

    /**
     * The accounts in view, first — a casino has a handful. Every source below
     * reads only their rows: summing every account in the house and keeping a
     * casino's at the end took 11s a card once the house reached 840k deposits.
     */
    const scoped = (
      await db.execute(sql`SELECT a.account_id::int AS id FROM bank_accounts a WHERE ${all(scopeWhere)}`)
    ).rows as unknown as { id: number }[];
    if (!scoped.length) return Response.json({ accounts: [], totals: [] });
    const ofAccounts = (column: SQL) => inList(column, scoped.map((r) => r.id));

    /**
     * One window clause per source, on the column that dates that movement in
     * the desk's own terms — a deposit by the day it is booked against, every-
     * thing else by when it happened. Read in Malaysia time so a row lands on
     * the same day here as it does on the sheet.
     */
    const window = (column: SQL) => all(inBusinessDays(column, from, to));

    /**
     * Every movement in the period, each tagged with where it came from, so
     * one pass answers both questions the panel asks: per account for the bank
     * cards, and per source for the Net card's breakdown.
     */
    /**
     * Each row carries a signed delta — what it did to the balance — and the
     * direction is read off that sign, not off the table it came from.
     *
     * This matters because the desk records a bank top-up as a Clear Bank row
     * with a NEGATIVE amount ("Backup From TTT", "Backup to from old ambb 2"):
     * 33 such rows, RM 63,187.72, money arriving through the outflow table. A
     * few expenses are negative too, for the same reason — a refund. Taking
     * "it is in bank_cash_outs, therefore it is money out" would print a
     * negative figure on a card that can only mean a positive amount, and the
     * two cards would each be wrong while the net stayed right.
     *
     * Reading the sign puts every one of them on the correct card with the
     * correct figure, and needs no cleanup of what the desk has already keyed.
     */
    /**
     * Each source is folded to one row per account, source and direction
     * before the union, so the union carries a few hundred rows rather than
     * every deposit in the month. A month at 840k deposits took two full scans
     * when the cards and the breakdown each read the movements; now one pass
     * answers both, and the split happens below.
     */
    const leg = (account: SQL, delta: SQL, source: string, bonus: SQL, table: SQL, where: SQL) => sql`
      SELECT ${account} AS account_id,
             (${delta}) >= 0 AS inward,
             ${source}::text AS source,
             count(*)::int AS n,
             coalesce(sum(abs(${delta})), 0)::float8 AS amount,
             coalesce(sum(${bonus}), 0)::float8 AS bonus
        FROM ${table}
       WHERE ${where} AND ${account} IS NOT NULL
       GROUP BY 1, 2`;

    const legs = [
      leg(sql`d.received_into_account_id`, sql`d.deposit_amount`, "deposit", sql`d.bonus_amount`, sql`deposits d`,
        sql`d.status = 'completed' AND ${ofAccounts(sql`d.received_into_account_id`)} AND ${window(sql`d.deposit_date`)}`),
      leg(sql`w.paid_from_account_id`, sql`-(${WITHDRAWN})`, "withdrawal", sql`0`, sql`withdrawals w`,
        sql`w.status = 'paid' AND ${ofAccounts(sql`w.paid_from_account_id`)} AND ${window(sql`w.created_at`)}`),
      leg(sql`e.paid_from_account_id`, sql`-e.amount`, "expense", sql`0`, sql`expenses e`,
        sql`${ofAccounts(sql`e.paid_from_account_id`)} AND ${window(sql`e.created_at`)}`),
      leg(sql`s.paid_from_account_id`, sql`-s.net_amount`, "salary", sql`0`, sql`salary_payments s`,
        sql`s.status = 'paid' AND ${ofAccounts(sql`s.paid_from_account_id`)} AND ${window(sql`s.paid_at`)}`),
      leg(sql`c.account_id`, sql`-c.amount`, "clear_bank", sql`0`, sql`bank_cash_outs c`,
        sql`c.reversed_at IS NULL AND ${ofAccounts(sql`c.account_id`)} AND ${window(sql`c.occurred_at`)}`),
      // A settlement or an internal move is two movements, one per end.
      leg(sql`t.from_account_id`, sql`-t.amount`, "leader_transfer", sql`0`, sql`leader_transfers t`,
        sql`${ofAccounts(sql`t.from_account_id`)} AND ${window(sql`t.created_at`)}`),
      leg(sql`t.to_account_id`, sql`t.amount`, "leader_transfer", sql`0`, sql`leader_transfers t`,
        sql`${ofAccounts(sql`t.to_account_id`)} AND ${window(sql`t.created_at`)}`),
      leg(sql`b.from_account_id`, sql`-b.amount`, "bank_transfer", sql`0`, sql`bank_transfers b`,
        sql`b.status = 'confirmed' AND ${ofAccounts(sql`b.from_account_id`)} AND ${window(sql`b.created_at`)}`),
      leg(sql`b.to_account_id`, sql`b.amount`, "bank_transfer", sql`0`, sql`bank_transfers b`,
        sql`b.status = 'confirmed' AND ${ofAccounts(sql`b.to_account_id`)} AND ${window(sql`b.created_at`)}`),
    ];

    const [moved, accounts] = await Promise.all([
      db.execute(sql.join(legs, sql` UNION ALL `)),
      db.execute(sql`
        SELECT a.account_id::int              AS account_id,
               a.entity_id::int               AS entity_id,
               a.bank_name                    AS bank_name,
               a.label                        AS label,
               a.role::text                   AS role,
               a.status::text                 AS status,
               a.current_balance::float8      AS balance,
               a.opening_balance::float8      AS opening_balance,
               a.opening_balance_at           AS opening_balance_at
          FROM bank_accounts a
         WHERE ${ofAccounts(sql`a.account_id`)}`),
    ]);

    type Moved = { account_id: number; inward: boolean; source: string; n: number; amount: number; bonus: number };
    type Account = {
      account_id: number; entity_id: number; bank_name: string; label: string; role: string; status: string;
      balance: number; opening_balance: number; opening_balance_at: string | null;
    };
    const movedRows = moved.rows as unknown as Moved[];

    const perAccount = new Map<number, { in_amount: number; out_amount: number; in_count: number; out_count: number }>();
    const bySource = new Map<string, { source: string; direction: "in" | "out"; count: number; amount: number; bonus: number }>();
    for (const m of movedRows) {
      const id = Number(m.account_id);
      const a = perAccount.get(id) ?? { in_amount: 0, out_amount: 0, in_count: 0, out_count: 0 };
      if (m.inward) { a.in_amount += m.amount; a.in_count += m.n; } else { a.out_amount += m.amount; a.out_count += m.n; }
      perAccount.set(id, a);
      const direction = m.inward ? "in" : "out";
      const key = `${m.source}|${direction}`;
      const t = bySource.get(key) ?? { source: m.source, direction, count: 0, amount: 0, bonus: 0 };
      t.count += m.n; t.amount += m.amount; t.bonus += m.bonus;
      bySource.set(key, t);
    }

    // Active accounts, plus any account that moved money in the period: one
    // switched off mid-day still took that day's deposits, and dropping it
    // left the cards short of what the sheet shows.
    const rows = (accounts.rows as unknown as Account[])
      .filter((a) => a.status === "active" || perAccount.has(a.account_id))
      .map((a) => ({
        ...a,
        ...(perAccount.get(a.account_id) ?? { in_amount: 0, out_amount: 0, in_count: 0, out_count: 0 }),
      }));

    return Response.json({ accounts: rows, totals: [...bySource.values()] });
  } catch (e) {
    return authErrorResponse(e) ?? (console.error(e), jsonError("Server error", 500));
  }
}
