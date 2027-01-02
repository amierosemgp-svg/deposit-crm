import { sql, type SQL } from "drizzle-orm";
import { db } from "@/db";
import { authErrorResponse, requireUser } from "@/lib/auth";
import { csViewWhere } from "@/lib/cs-limits";
import { jsonError, leaderTransferReadFilter, visibleEntityIds } from "@/lib/api-helpers";
import {
  all,
  inBusinessDays,
  inList,
  parseReportParams,
  scopeDeposits,
  scopeByPlayer,
} from "@/lib/report-sql";

/**
 * GET /api/worksheet/rows?sheet=deposit|withdrawal&from=&to=&limit=&offset=&totals=0
 *
 * The worksheet's own rows, for the range it is showing.
 *
 * /api/state carries a fixed slice — the newest 500 deposits — because it is one
 * payload polled every ten seconds by every open tab. At ~120 deposits a day
 * that slice reached back four days, so opening the month showed a fortnight of
 * nothing: 1,970 of Pokercity's 2,593 rows were in the database and never sent.
 * The cap also tightens as the house grows busier, which is the wrong direction.
 *
 * So the sheet asks for what it is displaying instead. Same shape as the reports:
 * a page of rows plus the totals for the *whole* range, so the figures above the
 * sheet describe the period rather than the page. `totals=0` skips them — the
 * later pages of one range need them only once.
 *
 * What narrows the rows but never the totals:
 *   before=<date>|<id>  only rows older than this one, in sheet order. A cursor
 *                       rather than an offset, so rows arriving at the top while
 *                       someone scrolls neither repeat a row nor skip one.
 *   ids=1,2             exactly these — what the sheet re-reads after an edit.
 *   after_id=9          rows made since — what it reads after a save.
 * And `companies=1,2` narrows both, for a leader picked with no one casino.
 */

/** `ids=1,2,3` as numbers; null when the parameter is absent. */
const idList = (raw: string | null): number[] | null =>
  raw === null
    ? null
    : raw
        .split(",")
        .map(Number)
        .filter((n) => Number.isInteger(n) && n > 0);

/**
 * A row as the client's types expect it.
 *
 * `db.execute` returns raw pg rows, and pg hands back `numeric` as a *string* —
 * "50.00", not 50. The sheet formats and sums these, so every amount would read
 * as text and every total as NaN. to_jsonb keeps the whole row without naming
 * thirty columns, and the merge re-types just the money.
 */
const asRow = (table: string, numerics: string[]) =>
  sql.raw(
    `to_jsonb(${table}) || jsonb_build_object(${numerics
      .map((c) => `'${c}', ${table}.${c}::float8`)
      .join(", ")}) AS row`,
  );

export async function GET(request: Request) {
  try {
    const user = await requireUser();
    const p = parseReportParams(request.url);
    if ("error" in p) return jsonError(p.error);

    const sp = new URL(request.url).searchParams;
    const sheet = sp.get("sheet") ?? "deposit";
    const SHEETS = [
      "deposit",
      "withdrawal",
      "transfer",
      "freecredit",
      "leaderwithdrawal",
      "leadertransfer",
      "expense",
    ] as const;
    if (!(SHEETS as readonly string[]).includes(sheet)) {
      return jsonError(`sheet must be one of ${SHEETS.join(", ")}`);
    }
    // Generous, because a sheet is meant to be scrolled; still bounded, so one
    // request cannot ask for a year of a busy house in one go.
    const limit = Math.min(Number(sp.get("limit") ?? 2000) || 2000, 5000);
    const offset = Math.max(Number(sp.get("offset") ?? 0) || 0, 0);
    const wantTotals = sp.get("totals") !== "0";
    const ids = idList(sp.get("ids"));
    if (ids && ids.length > 1000) return jsonError("Too many ids — 1000 at a time");
    const companies = idList(sp.get("companies"));
    const afterId = Number(sp.get("after_id") ?? "") || 0;
    const before = sp.get("before")?.match(/^([\dT:.+Z -]{10,40})\|(\d+)$/) ?? null;
    if (sp.has("before") && (!before || Number.isNaN(Date.parse(before[1])))) {
      return jsonError("Bad 'before'");
    }
    /** The rows asked for, out of the range the totals describe. */
    const only = (date: SQL, id: SQL): SQL[] => [
      ...(before ? [sql`(${date}, ${id}) < (${before[1]}::timestamptz, ${Number(before[2])}::int)`] : []),
      ...(ids ? [ids.length ? inList(id, ids) : sql`false`] : []),
      ...(afterId ? [sql`${id} > ${afterId}`] : []),
    ];

    /**
     * A CS agent sees their look-back window, whatever range they ask for.
     *
     * The sheet's date filter is theirs to move, and without this a CS could
     * simply widen it and read the month — the row cap that used to hide older
     * rows was never the rule, just a side effect of the payload size. The same
     * 24 hours /api/state has always applied, now enforced where the rows are.
     */
    // Each casino keeps its own window (lib/cs-limits); null for leaders.
    const csView = (company: SQL, date: SQL) => csViewWhere(user, company, date);
    const visible = await visibleEntityIds(user);
    // The same settlements the Leader Transfer list shows this reader.
    const settlementScope = await leaderTransferReadFilter(user, {
      from: sql`t.from_leader_user_id`,
      to: sql`t.to_leader_user_id`,
      createdBy: sql`t.created_by_user_id`,
      fromCompany: sql`t.from_company_entity_id`,
      toCompany: sql`t.to_company_entity_id`,
    });

    /**
     * A worksheet shows every row, whatever state it is in.
     *
     * These two queries used to carry the REPORTS' predicates — DEPOSIT_COUNTS
     * ("not failed") and WITHDRAWAL_COUNTS ("paid only"). Those say what counts
     * as money moved, which is right for a report and wrong here: the sheet is
     * the desk's working list. Carrying them meant the Withdrawal tab showed
     * only paid rows, so a withdrawal CS had just entered — requested, or
     * credits pulled — was invisible the moment it was saved, and the tab's own
     * Requested / Credits pulled / Failed filters could never match anything.
     * The status pills do the filtering, client-side, on the full set.
     */
    if (sheet === "deposit") {
      const w = [...scopeDeposits(user)];
      w.push(...inBusinessDays(sql`d.deposit_date`, p.from, p.to));
      if (p.companyId !== null) w.push(sql`d.company_entity_id = ${p.companyId}`);
      else if (companies) {
        // A deposit nobody has matched yet belongs to every leader's sheet.
        w.push(
          companies.length
            ? sql`(${inList(sql`d.company_entity_id`, companies)} OR d.company_entity_id IS NULL)`
            : sql`d.company_entity_id IS NULL`,
        );
      }
      const view = await csView(sql`d.company_entity_id`, sql`d.created_at`);
      if (view) w.push(view);

      const rows = await db.execute(sql`
        SELECT ${asRow("d", [
          "deposit_amount",
          "bonus_amount",
          "bonus_percentage",
          "bonus_basis_amount",
          "total_amount",
        ])}
          FROM deposits d
         WHERE ${all([...w, ...only(sql`d.deposit_date`, sql`d.deposit_id`)])}
         ORDER BY d.deposit_date DESC, d.deposit_id DESC
         LIMIT ${limit} OFFSET ${offset}`);

      const [totals] = wantTotals
        ? ((await db.execute(sql`
            SELECT count(*)::int AS rows,
                   count(*) FILTER (WHERE d.status = 'failed')::int AS excluded,
                   coalesce(sum(d.deposit_amount) FILTER (WHERE d.status <> 'failed'), 0)::float8 AS amount,
                   coalesce(sum(d.bonus_amount) FILTER (WHERE d.status <> 'failed'), 0)::float8   AS bonus,
                   coalesce(sum(d.total_amount) FILTER (WHERE d.status <> 'failed'), 0)::float8   AS total
              FROM deposits d
             WHERE ${all(w)}`)).rows as unknown as Record<string, number>[])
        : [undefined];

      return Response.json({
        rows: rows.rows.map((r) => (r as { row: unknown }).row),
        totals,
        limit,
        offset,
      });
    }

    if (sheet === "withdrawal") {
      const w = [...scopeByPlayer(user)];
      w.push(...inBusinessDays(sql`wd.created_at`, p.from, p.to));
      if (p.companyId !== null) w.push(sql`pl.company_entity_id = ${p.companyId}`);
      else if (companies) {
        w.push(companies.length ? inList(sql`pl.company_entity_id`, companies) : sql`false`);
      }
      const view = await csView(sql`pl.company_entity_id`, sql`wd.created_at`);
      if (view) w.push(view);

      const rows = await db.execute(sql`
        SELECT ${asRow("wd", ["requested_amount", "credit_pulled_amount"])}
          FROM withdrawals wd
          JOIN players pl ON pl.player_id = wd.player_id
         WHERE ${all([...w, ...only(sql`wd.created_at`, sql`wd.withdrawal_id`)])}
         ORDER BY wd.created_at DESC, wd.withdrawal_id DESC
         LIMIT ${limit} OFFSET ${offset}`);

      const [totals] = wantTotals
        ? ((await db.execute(sql`
            SELECT count(*)::int AS rows,
                   count(*) FILTER (WHERE wd.status = 'failed')::int AS excluded,
                   -- The figure the row shows: what was pulled once it has
                   -- been, what was asked for until then.
                   coalesce(sum(CASE WHEN wd.status IN ('paid', 'credits_pulled')
                                     THEN coalesce(nullif(wd.credit_pulled_amount, 0), wd.requested_amount)
                                     ELSE wd.requested_amount END)
                            FILTER (WHERE wd.status <> 'failed'), 0)::float8 AS amount
              FROM withdrawals wd
              JOIN players pl ON pl.player_id = wd.player_id
             WHERE ${all(w)}`)).rows as unknown as Record<string, number>[])
        : [undefined];

      return Response.json({
        rows: rows.rows.map((r) => (r as { row: unknown }).row),
        totals,
        limit,
        offset,
      });
    }

    /**
     * The rest of the sheets.
     *
     * Each was reading a fixed slice of its own — game transfers were capped at
     * 200 rows inside /api/state, expenses at 500 — so the same blind spot
     * existed on every tab, just at a different depth. They are scoped through
     * the player or the entity as the reports scope them, and windowed on the
     * column the sheet sorts by.
     */
    const company = user.companyIds;
    const inCompanies = (col: SQL) =>
      company === null
        ? sql`true`
        : company.length
          ? sql`${col} IN (${sql.join(company.map((id) => sql`${id}`), sql`, `)})`
          : sql`false`;

    const spec: Record<string, { from: SQL; scope: SQL; date: SQL; company: SQL; numerics: string[]; alias: string; id: SQL }> = {
      transfer: {
        from: sql`game_transfers t JOIN players pl ON pl.player_id = t.player_id`,
        scope: inCompanies(sql`pl.company_entity_id`),
        date: sql`t.created_at`,
        company: sql`pl.company_entity_id`,
        numerics: ["transfer_amount", "from_game_balance_before"],
        alias: "t",
        id: sql`t.transfer_id`,
      },
      freecredit: {
        from: sql`transactions t`,
        scope: sql`t.type = 'game_topup' AND t.details->>'action' = 'free_credit' AND ${inCompanies(sql`t.entity_id`)}`,
        id: sql`t.transaction_id`,
        date: sql`t.created_at`,
        company: sql`t.entity_id`,
        numerics: ["amount"],
        alias: "t",
      },
      leaderwithdrawal: {
        from: sql`bank_cash_outs t`,
        scope: inCompanies(sql`t.entity_id`),
        date: sql`t.occurred_at`,
        id: sql`t.cash_out_id`,
        company: sql`t.entity_id`,
        numerics: ["amount"],
        alias: "t",
      },
      leadertransfer: {
        from: sql`leader_transfers t`,
        // One end in the caller's tree. The sheet is open to the desk now, and
        // an unscoped ledger would show them every organisation's settlements.
        scope: settlementScope,
        date: sql`t.created_at`,
        company: sql`t.from_company_entity_id`,
        id: sql`t.transfer_id`,
        numerics: ["amount"],
        alias: "t",
      },
      expense: {
        from: sql`expenses t`,
        scope: inCompanies(sql`t.company_entity_id`),
        date: sql`t.expense_date`,
        id: sql`t.expense_id`,
        company: sql`t.company_entity_id`,
        numerics: ["amount"],
        alias: "t",
      },
    };

    const cfg = spec[sheet];
    const where: SQL[] = [cfg.scope];
    const view = await csView(cfg.company, cfg.date);
    if (view) where.push(view);
    where.push(...inBusinessDays(cfg.date, p.from, p.to));

    // The Free Credit sheet reads a flattened row — reason, source and the
    // transfer it queued — which live inside `details` on the ledger. Raw rows
    // left every one of them undefined, and a free credit with no source reads
    // as "queued for the agent".
    const shape =
      sheet === "freecredit"
        ? sql`jsonb_build_object(
              'transaction_id', t.transaction_id, 'created_at', t.created_at,
              'player_id', t.player_id, 'entity_id', t.entity_id,
              'game_name', t.game_name, 'amount', t.amount::float8,
              'user_id', t.user_id,
              'reason', t.details->>'reason',
              'source', coalesce(t.details->>'source', 'manual'),
              'game_transfer_id', (t.details->>'game_transfer_id')::int,
              'failed', coalesce((t.details->>'failed')::boolean, false)) AS row`
        : asRow(cfg.alias, cfg.numerics);

    const other = await db.execute(sql`
      SELECT ${shape}
        FROM ${cfg.from}
       WHERE ${all([...where, ...only(cfg.date, cfg.id)])}
       ORDER BY ${cfg.date} DESC, ${cfg.id} DESC
       LIMIT ${limit} OFFSET ${offset}`);
    const [otherTotals] = wantTotals
      ? ((await db.execute(sql`
          SELECT count(*)::int AS rows,
                 coalesce(sum(${sql.raw(`${cfg.alias}.${cfg.numerics[0]}`)}), 0)::float8 AS amount
            FROM ${cfg.from}
           WHERE ${all(where)}`)).rows as unknown as Record<string, number>[])
      : [undefined];

    return Response.json({
      rows: other.rows.map((r) => (r as { row: unknown }).row),
      totals: otherTotals,
      limit,
      offset,
    });
  } catch (e) {
    return (
      authErrorResponse(e) ?? (console.error(e), jsonError("Server error", 500))
    );
  }
}
