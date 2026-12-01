import { sql } from "drizzle-orm";
import type { db as Db } from "@/db";
import {
  DEPOSIT_COUNTS,
  IS_FREE_CREDIT,
  IS_STAFF_ERROR,
  WITHDRAWAL_COUNTS,
  inBusinessDays,
  inList,
} from "@/lib/report-sql";
import { monthBounds, type GameFigures, type MonthlySheetData } from "@/lib/monthly-sheet";

/**
 * The figures behind the monthly sheet for one leader and month: per casino
 * and game, deposits, bonus given away and withdrawals, plus the month's
 * expenses and salaries. Null when the leader doesn't exist.
 *
 * Same counting rules as the Win / Loss report (failed deposits and
 * points-only adjustments out, only paid withdrawals), so the two agree.
 * Takes the db handle so it can be run by hand against any database.
 */
export async function loadMonthlySheet(
  runner: Pick<typeof Db, "execute">,
  leaderId: number,
  month: string,
): Promise<MonthlySheetData | null> {
  const leaderRes = await runner.execute(sql`
    SELECT entity_id, name FROM entities
     WHERE entity_id = ${leaderId} AND entity_type = 'leader'`);
  const leader = leaderRes.rows[0] as { entity_id: number; name: string } | undefined;
  if (!leader) return null;

  const casinoRes = await runner.execute(sql`
    SELECT entity_id, name FROM entities
     WHERE parent_entity_id = ${leaderId} AND entity_type = 'company'
     ORDER BY entity_id`);
  const casinos = casinoRes.rows as { entity_id: number; name: string }[];

  const empty: MonthlySheetData = {
    month,
    leader,
    casinos,
    games: {},
    expenses: {},
    salaries: {},
  };
  if (!casinos.length) return empty;

  const ids = casinos.map((c) => c.entity_id);
  const [from, to] = monthBounds(month);

  const gameRes = await runner.execute(sql`
    WITH dep AS (
      SELECT d.company_entity_id                          AS casino,
             coalesce(d.selected_game, '')                AS game,
             coalesce(sum(d.deposit_amount), 0)::float8   AS deposits,
             coalesce(sum(d.bonus_amount), 0)::float8     AS bonus
        FROM deposits d
       WHERE ${DEPOSIT_COUNTS}
         AND ${inList(sql`d.company_entity_id`, ids)}
         AND ${sql.join(inBusinessDays(sql`d.deposit_date`, from, to), sql` AND `)}
       GROUP BY 1, 2
    ), wdr AS (
      SELECT pl.company_entity_id                              AS casino,
             coalesce(wd.game_name, '')                        AS game,
             coalesce(sum(wd.credit_pulled_amount), 0)::float8 AS withdrawals
        FROM withdrawals wd
        JOIN players pl ON pl.player_id = wd.player_id
       WHERE ${WITHDRAWAL_COUNTS}
         AND ${inList(sql`pl.company_entity_id`, ids)}
         AND ${sql.join(inBusinessDays(sql`wd.created_at`, from, to), sql` AND `)}
       GROUP BY 1, 2
    ), given AS (
      -- Free credit and staff-error credit: given away like a bonus.
      SELECT t.entity_id                        AS casino,
             coalesce(t.game_name, '')          AS game,
             coalesce(sum(t.amount), 0)::float8 AS bonus
        FROM transactions t
       WHERE ((${IS_FREE_CREDIT}) OR (${IS_STAFF_ERROR}))
         AND ${inList(sql`t.entity_id`, ids)}
         AND ${sql.join(inBusinessDays(sql`t.created_at`, from, to), sql` AND `)}
       GROUP BY 1, 2
    ), keys AS (
      SELECT casino, game FROM dep
      UNION SELECT casino, game FROM wdr
      UNION SELECT casino, game FROM given
    )
    SELECT k.casino, k.game,
           coalesce(dep.deposits, 0)                          AS deposits,
           coalesce(dep.bonus, 0) + coalesce(given.bonus, 0)  AS bonus,
           coalesce(wdr.withdrawals, 0)                       AS withdrawals
      FROM keys k
      LEFT JOIN dep   ON dep.casino = k.casino   AND dep.game = k.game
      LEFT JOIN wdr   ON wdr.casino = k.casino   AND wdr.game = k.game
      LEFT JOIN given ON given.casino = k.casino AND given.game = k.game`);

  const games: MonthlySheetData["games"] = {};
  for (const r of gameRes.rows as (GameFigures & { casino: number; game: string })[]) {
    (games[r.casino] ??= {})[r.game] = {
      deposits: Number(r.deposits),
      bonus: Number(r.bonus),
      withdrawals: Number(r.withdrawals),
    };
  }

  const expRes = await runner.execute(sql`
    SELECT e.company_entity_id AS casino, e.category::text AS category,
           coalesce(sum(e.amount), 0)::float8 AS amount
      FROM expenses e
     WHERE ${inList(sql`e.company_entity_id`, ids)}
       AND ${sql.join(inBusinessDays(sql`e.expense_date`, from, to), sql` AND `)}
     GROUP BY 1, 2`);
  const expenses: MonthlySheetData["expenses"] = {};
  for (const r of expRes.rows as { casino: number; category: string; amount: number }[]) {
    (expenses[r.casino] ??= {})[r.category] = Number(r.amount);
  }

  const salRes = await runner.execute(sql`
    SELECT s.company_entity_id AS casino, coalesce(sum(s.net_amount), 0)::float8 AS amount
      FROM salary_payments s
     WHERE s.status = 'paid' AND s.period_month = ${month}
       AND ${inList(sql`s.company_entity_id`, ids)}
     GROUP BY 1`);
  const salaries: MonthlySheetData["salaries"] = {};
  for (const r of salRes.rows as { casino: number; amount: number }[]) {
    salaries[r.casino] = Number(r.amount);
  }

  return { ...empty, games, expenses, salaries };
}
