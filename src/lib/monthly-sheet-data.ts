import { sql, type SQL } from "drizzle-orm";
import type { db as Db } from "@/db";
import {
  DEPOSIT_COUNTS,
  IS_FREE_CREDIT,
  IS_STAFF_ERROR,
  RB_AT,
  WITHDRAWAL_COUNTS,
  inBusinessDays,
  inList,
} from "@/lib/report-sql";
import {
  FOUR_D_GAME,
  INCENTIVE_MONTHS,
  LEADER_BONUS_READY,
  PROFIT_SHARE_PARTNERS,
  costingOf,
  monthBounds,
  monthMinus,
  nettOf,
  sum,
  type GameFigures,
  type LineCompany,
  type MonthlySheetData,
} from "@/lib/monthly-sheet";

type Runner = Pick<typeof Db, "execute">;
type GameMap = Record<number, Record<string, GameFigures>>;

const and = (parts: SQL[]) => sql.join(parts, sql` AND `);

/**
 * Per company and game: deposits, bonus given away (deposit bonus, free
 * credit, staff error, recommend), withdrawals and credit moved in or out by
 * game transfers, for the given companies. Same counting rules as the Win / Loss report
 * (failed deposits and points-only adjustments out, only paid withdrawals).
 */
async function loadGames(runner: Runner, ids: number[], from: string, to: string) {
  if (!ids.length) return {};
  const only = (col: SQL) => [inList(col, ids)];
  const res = await runner.execute(sql`
    WITH dep AS (
      SELECT d.company_entity_id                          AS casino,
             coalesce(d.selected_game, '')                AS game,
             coalesce(sum(d.deposit_amount), 0)::float8   AS deposits,
             coalesce(sum(d.bonus_amount), 0)::float8     AS bonus
        FROM deposits d
       WHERE ${and([DEPOSIT_COUNTS, ...only(sql`d.company_entity_id`), ...inBusinessDays(sql`d.deposit_date`, from, to)])}
       GROUP BY 1, 2
    ), wdr AS (
      SELECT pl.company_entity_id                              AS casino,
             coalesce(wd.game_name, '')                        AS game,
             coalesce(sum(wd.credit_pulled_amount), 0)::float8 AS withdrawals
        FROM withdrawals wd
        JOIN players pl ON pl.player_id = wd.player_id
       WHERE ${and([WITHDRAWAL_COUNTS, ...only(sql`pl.company_entity_id`), ...inBusinessDays(sql`wd.created_at`, from, to)])}
       GROUP BY 1, 2
    ), given AS (
      -- Free credit and staff-error credit: given away like a bonus.
      SELECT t.entity_id                        AS casino,
             coalesce(t.game_name, '')          AS game,
             coalesce(sum(t.amount), 0)::float8 AS bonus
        FROM transactions t
       WHERE ${and([sql`((${IS_FREE_CREDIT}) OR (${IS_STAFF_ERROR}))`, ...only(sql`t.entity_id`), ...inBusinessDays(sql`t.created_at`, from, to)])}
       GROUP BY 1, 2
    ), rec AS (
      -- Recommend bonuses: given away like a bonus, filed under the upline's casino.
      SELECT up.company_entity_id                       AS casino,
             coalesce(nullif(rb.game_name, ''), '')     AS game,
             coalesce(sum(rb.bonus_amount), 0)::float8  AS bonus
        FROM referral_bonuses rb
        JOIN players up ON up.player_id = rb.upline_player_id
       WHERE ${and([sql`rb.status = 'assigned'`, ...only(sql`up.company_entity_id`), ...inBusinessDays(RB_AT, from, to)])}
       GROUP BY 1, 2
    ), moved AS (
      -- Credit a member moved from one game to another: out of one, into the other.
      SELECT casino, game, sum(amount)::float8 AS moved FROM (
        SELECT pl.company_entity_id AS casino, gt.to_game AS game, gt.transfer_amount AS amount,
               gt.player_id, gt.created_at, gt.status
          FROM game_transfers gt JOIN players pl ON pl.player_id = gt.player_id
        UNION ALL
        SELECT pl.company_entity_id, gt.from_game, -gt.transfer_amount,
               gt.player_id, gt.created_at, gt.status
          FROM game_transfers gt JOIN players pl ON pl.player_id = gt.player_id
      ) m
       WHERE ${and([sql`m.status = 'completed'`, ...only(sql`m.casino`), ...inBusinessDays(sql`m.created_at`, from, to)])}
       GROUP BY 1, 2
    ), keys AS (
      SELECT casino, game FROM dep
      UNION SELECT casino, game FROM wdr
      UNION SELECT casino, game FROM given
      UNION SELECT casino, game FROM rec
      UNION SELECT casino, game FROM moved
    )
    SELECT k.casino, k.game,
           coalesce(dep.deposits, 0)                          AS deposits,
           coalesce(dep.bonus, 0) + coalesce(given.bonus, 0)
             + coalesce(rec.bonus, 0)                         AS bonus,
           coalesce(wdr.withdrawals, 0)                       AS withdrawals,
           coalesce(moved.moved, 0)                           AS moved
      FROM keys k
      LEFT JOIN dep   ON dep.casino = k.casino   AND dep.game = k.game
      LEFT JOIN wdr   ON wdr.casino = k.casino   AND wdr.game = k.game
      LEFT JOIN given ON given.casino = k.casino AND given.game = k.game
      LEFT JOIN rec   ON rec.casino = k.casino   AND rec.game = k.game
      LEFT JOIN moved ON moved.casino = k.casino AND moved.game = k.game
     WHERE k.casino IS NOT NULL`);

  const games: GameMap = {};
  for (const r of res.rows as (GameFigures & { casino: number; game: string })[]) {
    (games[r.casino] ??= {})[r.game] = {
      deposits: Number(r.deposits),
      bonus: Number(r.bonus),
      withdrawals: Number(r.withdrawals),
      moved: Number(r.moved),
    };
  }
  return games;
}

/**
 * The figures behind the monthly sheet for one leader and month. With the
 * leader bonus on, also what that needs: every company's NETT (upline
 * commission runs across lines and leaders), three months of sales, and who
 * shares the profit. `visible` is the companies the reader may see, null for
 * all: nothing outside it is read. Null when the leader doesn't exist. Takes the db handle so it can be run by
 * hand against any database.
 */
export async function loadMonthlySheet(
  runner: Runner,
  leaderId: number,
  month: string,
  visible: number[] | null,
): Promise<MonthlySheetData | null> {
  const leaderRes = await runner.execute(sql`
    SELECT entity_id, name FROM entities
     WHERE entity_id = ${leaderId} AND entity_type = 'leader'`);
  const leader = leaderRes.rows[0] as { entity_id: number; name: string } | undefined;
  if (!leader) return null;

  const companyRes = await runner.execute(sql`
    SELECT entity_id, name, parent_entity_id,
           costing_pct::float8 AS costing_pct, upline_entity_id
      FROM entities
     WHERE entity_type = 'company'
     ORDER BY entity_id`);
  const companies = (
    companyRes.rows as {
      entity_id: number;
      name: string;
      parent_entity_id: number | null;
      costing_pct: number | null;
      upline_entity_id: number | null;
    }[]
  ).filter((c) => visible === null || visible.includes(c.entity_id));
  const casinos = companies
    .filter((c) => c.parent_entity_id === leaderId)
    .map(({ entity_id, name, costing_pct }) => ({ entity_id, name, costing_pct }));
  const ids = casinos.map((c) => c.entity_id);
  const readIds = LEADER_BONUS_READY ? companies.map((c) => c.entity_id) : ids;

  if (!ids.length) {
    return { month, leader, casinos, games: {}, expenses: {}, salaries: {}, sales3m: {}, line: [], shareholders: [] };
  }

  let shareholders: string[] = [];
  if (LEADER_BONUS_READY) {
    const peopleRes = await runner.execute(sql`
      SELECT full_name FROM users
       WHERE status = 'active'
         AND ((role = 'company_leader' AND entity_id = ${leaderId})
              OR lower(username) IN (${sql.join(PROFIT_SHARE_PARTNERS.map((u) => sql`${u}`), sql`, `)}))
       ORDER BY role <> 'company_leader', user_id`);
    shareholders = (peopleRes.rows as { full_name: string }[]).map((r) => r.full_name);
  }

  const [from, to] = monthBounds(month);
  const allGames = await loadGames(runner, readIds, from, to);

  const expRes = await runner.execute(sql`
    SELECT e.company_entity_id AS casino, e.category::text AS category,
           coalesce(sum(e.amount), 0)::float8 AS amount
      FROM expenses e
     WHERE ${and([inList(sql`e.company_entity_id`, readIds), ...inBusinessDays(sql`e.expense_date`, from, to)])}
     GROUP BY 1, 2`);
  const allExpenses: MonthlySheetData["expenses"] = {};
  for (const r of expRes.rows as { casino: number; category: string; amount: number }[]) {
    (allExpenses[r.casino] ??= {})[r.category] = Number(r.amount);
  }

  // What the month's work cost, not what was left to hand over: net_amount is
  // after advances already paid, so those (and any carried in) go back on, and
  // an advance this salary couldn't cover belongs to the next one.
  const salRes = await runner.execute(sql`
    SELECT s.company_entity_id AS casino,
           coalesce(sum(s.net_amount - s.carried_forward + coalesce(adv.taken, 0)), 0)::float8 AS amount
      FROM salary_payments s
      LEFT JOIN LATERAL (
        SELECT -sum(a.amount) AS taken FROM salary_adjustments a
         WHERE a.salary_id = s.salary_id AND a.kind IN ('advance', 'carry')
      ) adv ON true
     WHERE s.status = 'paid' AND s.period_month = ${month}
       AND ${inList(sql`s.company_entity_id`, readIds)}
     GROUP BY 1`);
  const allSalaries: MonthlySheetData["salaries"] = {};
  for (const r of salRes.rows as { casino: number; amount: number }[]) {
    allSalaries[r.casino] = Number(r.amount);
  }

  // Every company's NETT, by the same formula the sheet's last line uses.
  const line: LineCompany[] = (LEADER_BONUS_READY ? companies : []).map((c) => {
    const g = Object.entries(allGames[c.entity_id] ?? {});
    const slots = g.filter(([name]) => name !== FOUR_D_GAME).map(([, f]) => f);
    const fourD = allGames[c.entity_id]?.[FOUR_D_GAME];
    const exp = allExpenses[c.entity_id] ?? {};
    return {
      entity_id: c.entity_id,
      name: c.name,
      upline_entity_id: c.upline_entity_id,
      nett: nettOf({
        credit: sum(slots.map((f) => f.deposits + f.bonus + f.moved - f.withdrawals)),
        given: sum(slots.map((f) => f.bonus)),
        fourDCredit: (fourD?.deposits ?? 0) + (fourD?.moved ?? 0),
        fourDWin: fourD?.withdrawals ?? 0,
        bankCharge: exp.bank_charge ?? 0,
        costs:
          sum(Object.entries(exp).filter(([k]) => k !== "bank_charge").map(([, v]) => v)) +
          (allSalaries[c.entity_id] ?? 0),
        costing: costingOf(allGames[c.entity_id] ?? {}, c.costing_pct),
      }),
    };
  });

  const pick = <T,>(all: Record<number, T>) =>
    Object.fromEntries(ids.filter((id) => id in all).map((id) => [id, all[id]])) as Record<number, T>;

  // Sales over this month and the two before, for the incentive tier.
  const sales3m: MonthlySheetData["sales3m"] = {};
  if (LEADER_BONUS_READY) {
    const [from3] = monthBounds(monthMinus(month, INCENTIVE_MONTHS - 1));
    const g3 = await loadGames(runner, ids, from3, to);
    for (const id of ids) {
      sales3m[id] = sum(Object.values(g3[id] ?? {}).map((f) => f.deposits - f.withdrawals));
    }
  }

  return {
    month,
    leader,
    casinos,
    games: pick(allGames),
    expenses: pick(allExpenses),
    salaries: pick(allSalaries),
    sales3m,
    line,
    shareholders,
  };
}
