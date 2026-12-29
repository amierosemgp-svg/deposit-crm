import { sql } from "drizzle-orm";
import type { db as Db } from "@/db";
import { BUSINESS_TZ } from "@/lib/report-sql";

/**
 * The daily check of each casino's own Google Sheet against the CRM.
 *
 * Each casino's staff keep every deposit and withdrawal in a sheet alongside
 * keying them into the CRM (which casinos, and where their sheets are, is
 * TALLY_COMPANIES in casino-tally.ts). The two drift: a row typed in one
 * place and not the other, a wrong member code, an amount mistyped, a deposit
 * left sitting at "processing". This finds those, row by row.
 *
 * Why row by row and not day totals: day totals are mostly noise. A deposit at
 * 23:40 is filed under tomorrow on the sheet and today in the CRM; a batch
 * keyed in late carries the time it was keyed. Totals then disagree on two days
 * that are both right. Matching each sheet row to the nearest CRM entry for the
 * same member and amount (within MATCH_WINDOW) absorbs all of that, and what's
 * left over is what actually disagrees.
 *
 * Everything here is pure except loadCrmRows, so it can be run against any
 * grid and any list of rows.
 */

/** How far apart the sheet's time and the CRM's can be and still be one entry. */
const MATCH_WINDOW_MIN = 36 * 60;

/** Bank movements, not a player's money — they live in bank_cash_outs, not here. */
const NON_GAME = new Set(["clear bank", "bank charge", "expenses"]);
/** Deposit-sheet "banks" that are internal credit, never a bank credit. */
const PSEUDO_BANKS = new Set(["rekemen", "id to id"]);

export type Kind = "deposit" | "withdrawal";

export type SheetRow = {
  kind: Kind;
  row: number; // 1-based sheet row, for "row 4101" in the report
  day: string; // YYYY-MM-DD
  time: string | null; // HH:MM, null when the cell isn't a readable time
  code: string;
  cents: number;
  // Deposits only; 0 on withdrawals and a blank cell. null when the tab has
  // no Bonus column at all, and then bonuses aren't compared.
  bonusCents: number | null;
  bank: string;
  product: string;
};

export type CrmRow = {
  kind: Kind;
  id: number;
  day: string;
  time: string | null;
  code: string;
  cents: number;
  bonusCents: number;
  bank: string;
  status: string;
};

export const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

// ── parsing the sheet ───────────────────────────────────────────────────────

const pad = (n: number) => String(n).padStart(2, "0");

/**
 * The sheet's date cell, as displayed, to a day of this month — or null.
 *
 * The column is a mix. Staff type "1/9/2026" meaning 1 September, into a sheet
 * whose locale reads m/d: days 1–12 become real dates in January…December that
 * DISPLAY as "1/9/2026", and 13 onwards stay text. Either way the display is
 * day/month, which is why this reads the display and not the value. A date
 * someone entered properly shows month/day, and is read that way.
 *
 * The other casinos' sheets may format dates their own way, so "1-9-2026",
 * "1.9.26", "2026/09/01", "1 Sep 2026" and "1-Sep-2026" are read too, and a
 * trailing time ("1/9/2026 14:05:00") is ignored. Robin Hood types only the
 * day ("1"); the file is one month's, so that's the day of `month`.
 */
export function parseSheetDay(cell: string, year: number, month: number): string | null {
  const s = cell.trim().replace(/[\sT]+\d{1,2}:\d{2}(:\d{2})?(\s*[ap]m)?$/i, "");
  const fullYear = (y: string) => (y.length === 2 ? 2000 + Number(y) : Number(y));
  let day: number | null = null;
  const bare = s.match(/^(\d{1,2})$/);
  const iso = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/);
  const num = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4}|\d{2})$/);
  const named = s.match(/^(\d{1,2})[\s-]+([a-z]{3,})[\s,-]+(\d{4}|\d{2})$/i);
  if (bare) {
    day = +bare[1];
  } else if (iso) {
    if (+iso[1] === year && +iso[2] === month) day = +iso[3];
  } else if (num) {
    if (fullYear(num[3]) !== year) return null;
    if (+num[2] === month) day = +num[1];
    else if (+num[1] === month) day = +num[2];
  } else if (named) {
    if (fullYear(named[3]) !== year) return null;
    const m = MONTHS.findIndex((x) => x.slice(0, 3).toLowerCase() === named[2].slice(0, 3).toLowerCase());
    if (m + 1 === month) day = +named[1];
  }
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (day == null || day < 1 || day > last) return null;
  return `${year}-${pad(month)}-${pad(day)}`;
}

/** "2355", "122", "23:55" → "23:55" / "01:22". */
export function parseSheetTime(cell: string): string | null {
  const s = cell.trim().replace(/[:.]/g, "");
  if (!/^\d{1,4}$/.test(s)) return null;
  const v = Number(s);
  const hh = Math.floor(v / 100);
  const mm = v % 100;
  return hh < 24 && mm < 60 ? `${pad(hh)}:${pad(mm)}` : null;
}

/** "1,250.00" / "RM 50" → cents; 0 when it isn't a number. */
export function parseCents(cell: string): number {
  const n = Number(cell.replace(/rm|,|\s/gi, ""));
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
}

const norm = (s: string) => s.trim().toLowerCase();

/**
 * A +Deposit or -Withdrawal tab to rows.
 *
 * The header is found by its labels, not a fixed row: this month it's row 15
 * on one tab and row 12 on the other, and the block above it (bank balances,
 * targets, a lookup box) grows and shrinks. Rows without a readable date are
 * the drag-filled padding at the bottom, or that block, and are skipped.
 *
 * Only Date, Member Code and Amount are required, each under any of the names
 * in HEADERS (the casinos don't all label them alike). Product and Bank filter
 * out non-player rows when the tab has them; Time sharpens matching when it
 * has that. Bonus is compared when the deposit tab has it, and `requireBonus`
 * makes its absence an error rather than a quietly skipped check.
 */
const HEADERS = {
  date: ["date", "tarikh"],
  time: ["time", "masa"],
  code: ["member code", "member id", "member", "username", "user name", "user id", "login id", "login", "id"],
  product: ["product", "game"],
  bank: ["bank"],
  amount: ["amount", "amount (rm)", "deposit amount", "withdrawal amount", "withdraw amount"],
  // The RM figure, next to "Bonus %".
  bonus: ["bonus", "bonus (rm)", "bonus amount"],
};

function findColumns(row: string[]) {
  const cells = row.map(norm);
  const col = (names: string[]) => {
    for (const n of names) {
      const i = cells.indexOf(n);
      if (i >= 0) return i;
    }
    return -1;
  };
  return {
    date: col(HEADERS.date),
    time: col(HEADERS.time),
    code: col(HEADERS.code),
    product: col(HEADERS.product),
    bank: col(HEADERS.bank),
    amount: col(HEADERS.amount),
    bonus: col(HEADERS.bonus),
  };
}

function findHeader(grid: string[][], kind: Kind) {
  const headerAt = grid.findIndex((r) => {
    const c = findColumns(r);
    return c.date >= 0 && c.code >= 0 && c.amount >= 0;
  });
  if (headerAt < 0) {
    throw new Error(`No header row (Date / Member Code / Amount) on the ${kind} tab`);
  }
  return { headerAt, c: findColumns(grid[headerAt]) };
}

/**
 * Rows with a member and an amount but nothing in the Date column. Robin
 * Hood's Withdrawal tab is all like this; such a tab can't be checked, and the
 * report says so rather than calling every CRM withdrawal "not on the sheet".
 */
export function countUndated(grid: string[][], kind: Kind): number {
  const { headerAt, c } = findHeader(grid, kind);
  return grid
    .slice(headerAt + 1)
    .filter((r) => !(r[c.date] ?? "").trim() && (r[c.code] ?? "").trim() && parseCents(r[c.amount] ?? "") > 0)
    .length;
}

export function parseTab(
  grid: string[][],
  kind: Kind,
  year: number,
  month: number,
  opts: { requireBonus?: boolean } = {},
): SheetRow[] {
  const { headerAt, c } = findHeader(grid, kind);
  if (kind === "deposit" && opts.requireBonus && c.bonus < 0) {
    throw new Error(`No "bonus" column on the ${kind} tab`);
  }

  const rows: SheetRow[] = [];
  grid.slice(headerAt + 1).forEach((r, i) => {
    const cell = (j: number) => (j < 0 ? "" : (r[j] ?? "").trim());
    const day = parseSheetDay(cell(c.date), year, month);
    const product = cell(c.product);
    const bank = cell(c.bank);
    const cents = parseCents(cell(c.amount));
    if (!day || cents <= 0) return;
    if (c.product >= 0 && (!product || NON_GAME.has(norm(product)))) return;
    if (kind === "deposit" && c.bank >= 0 && (!bank || PSEUDO_BANKS.has(norm(bank)))) return;
    rows.push({
      kind,
      row: headerAt + 2 + i,
      day,
      time: parseSheetTime(cell(c.time)),
      code: cell(c.code).toUpperCase(),
      cents,
      bonusCents: kind === "withdrawal" ? 0 : c.bonus < 0 ? null : parseCents(cell(c.bonus)),
      bank,
      product,
    });
  });
  return rows;
}

// ── free credit and bank balances on the sheet ──────────────────────────────

/** One day's total of something compared as totals, not row by row. */
export type DayTotal = { day: string; n: number; cents: number };

/**
 * The Free Credit tab to day totals. Its header sits under a block of game
 * balances, like the deposit tab's, and is found the same way; only Date and
 * Amount are needed, since free credit is compared as totals. A negative
 * amount is a correction on the game account, not credit given away.
 */
export function parseFreeCreditTab(grid: string[][], year: number, month: number): DayTotal[] {
  const headerAt = grid.findIndex((r) => {
    const c = findColumns(r);
    return c.date >= 0 && c.amount >= 0;
  });
  if (headerAt < 0) throw new Error("No header row (Date / Amount) on the free credit tab");
  const c = findColumns(grid[headerAt]);
  const byDay = new Map<string, DayTotal>();
  for (const r of grid.slice(headerAt + 1)) {
    const day = parseSheetDay(r[c.date] ?? "", year, month);
    const cents = parseCents(r[c.amount] ?? "");
    if (!day || cents <= 0) continue;
    const t = byDay.get(day) ?? { day, n: 0, cents: 0 };
    byDay.set(day, { day, n: t.n + 1, cents: t.cents + cents });
  }
  return [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day));
}

/**
 * What a bank label names, ignoring the holder: "MBB 2-ENT", "F-MBB 2-THACHAINI
 * SRI" and "MBB 2/ YAIKATH" are all "mbb2". A one-letter casino prefix ("F-")
 * is dropped. The CRM's account labels follow the sheet's, so this is how a
 * sheet balance finds its account.
 */
export function bankKey(label: string): string {
  const parts = label.split(/[-/]/).map((s) => s.trim()).filter(Boolean);
  const head = parts.length > 1 && /^[a-z]$/i.test(parts[0]) ? parts[1] : (parts[0] ?? "");
  return head.toLowerCase().replace(/[^a-z0-9]/g, "");
}

const NUMBER = /^-?[\d,]+(\.\d+)?$/;

/**
 * Bank balances from the block above the deposit tab's header.
 *
 * The block is laid out in groups of four across the page, one row per
 * account: [bank's balance] [label] [sheet's balance] [difference]. The cell
 * after the label is the sheet's own running balance (opening + deposits −
 * withdrawals, from the Bank 1 / Bank 2 table further right) and is what's
 * compared, being the same arithmetic the CRM keeps. Pokercity leaves a blank
 * cell after some labels, so the next cell over is read too.
 *
 * Only labels for `keys` (the CRM's accounts) are looked for. That table
 * further right, from its "Bank 1" cell on, repeats the labels beside
 * opening balances and is left out; so is any column where a label turns up
 * only once, which is a note ("RHB" over a holder's name), not the block.
 */
export function parseBankBlock(grid: string[][], keys: Set<string>): Map<string, { label: string; cents: number }> {
  const { headerAt } = findHeader(grid, "deposit");
  const block = grid.slice(0, headerAt);
  let width = Math.max(0, ...block.map((r) => r.length));
  for (const r of block) {
    const i = r.findIndex((v) => /^bank\s*1$/i.test(v.trim()));
    if (i >= 0) width = Math.min(width, i);
  }
  const balanceAt = (r: string[], j: number) => {
    const next = [r[j + 1], r[j + 2]].map((v) => (v ?? "").trim()).find(Boolean) ?? "";
    return NUMBER.test(next) ? parseCents(next) : null;
  };
  const hits: { j: number; i: number; key: string; label: string; cents: number }[] = [];
  block.forEach((r, i) => {
    for (let j = 0; j < Math.min(width, r.length); j++) {
      const key = bankKey(r[j] ?? "");
      if (!key || !keys.has(key)) continue;
      const cents = balanceAt(r, j);
      if (cents != null) hits.push({ j, i, key, label: r[j].trim(), cents });
    }
  });
  const perColumn = new Map<number, number>();
  for (const h of hits) perColumn.set(h.j, (perColumn.get(h.j) ?? 0) + 1);
  const out = new Map<string, { label: string; cents: number }>();
  hits
    .filter((h) => (perColumn.get(h.j) ?? 0) >= 2)
    .sort((a, b) => a.j - b.j || a.i - b.i)
    .forEach((h) => {
      if (!out.has(h.key)) out.set(h.key, { label: h.label, cents: h.cents });
    });
  return out;
}

// ── the CRM side ────────────────────────────────────────────────────────────

/** Settled in the CRM — what the sheet's rows should match. */
const DONE = new Set(["completed", "paid"]);
export const isSettled = (c: CrmRow) => DONE.has(c.status);

/**
 * One casino's deposits and withdrawals in [from, to), business dates.
 * Failed ones are left out; the rest come back with their status, so a sheet
 * row can be told "it's in the CRM, but stuck at processing".
 */
export async function loadCrmRows(
  db: typeof Db,
  entityId: number,
  from: string,
  to: string,
): Promise<CrmRow[]> {
  const res = await db.execute(sql`
    SELECT 'deposit' AS kind, d.deposit_id AS id,
           upper(trim(p.username)) AS code,
           round(d.deposit_amount * 100)::bigint AS cents,
           round(d.bonus_amount * 100)::bigint AS bonus_cents,
           d.status::text AS status, coalesce(d.bank_name, '') AS bank,
           to_char(d.deposit_date AT TIME ZONE ${BUSINESS_TZ}, 'YYYY-MM-DD') AS day,
           CASE WHEN d.deposit_time_known
                THEN to_char(d.deposit_date AT TIME ZONE ${BUSINESS_TZ}, 'HH24:MI') END AS time
      FROM deposits d JOIN players p ON p.player_id = d.player_id
     WHERE p.company_entity_id = ${entityId}
       AND d.status <> 'failed'
       AND d.deposit_date >= (${from}::date)::timestamp AT TIME ZONE ${BUSINESS_TZ}
       AND d.deposit_date <  (${to}::date)::timestamp AT TIME ZONE ${BUSINESS_TZ}
    UNION ALL
    SELECT 'withdrawal', w.withdrawal_id,
           upper(trim(p.username)),
           round(w.requested_amount * 100)::bigint,
           0::bigint,
           w.status::text, coalesce(w.bank_name, ''),
           to_char(coalesce(w.paid_at, w.created_at) AT TIME ZONE ${BUSINESS_TZ}, 'YYYY-MM-DD'),
           to_char(coalesce(w.paid_at, w.created_at) AT TIME ZONE ${BUSINESS_TZ}, 'HH24:MI')
      FROM withdrawals w JOIN players p ON p.player_id = w.player_id
     WHERE p.company_entity_id = ${entityId}
       AND w.status <> 'failed'
       AND coalesce(w.paid_at, w.created_at) >= (${from}::date)::timestamp AT TIME ZONE ${BUSINESS_TZ}
       AND coalesce(w.paid_at, w.created_at) <  (${to}::date)::timestamp AT TIME ZONE ${BUSINESS_TZ}
  `);
  return (res.rows as Record<string, unknown>[]).map((r) => ({
    kind: r.kind as Kind,
    id: Number(r.id),
    code: String(r.code ?? ""),
    cents: Number(r.cents),
    bonusCents: Number(r.bonus_cents),
    status: String(r.status),
    bank: String(r.bank ?? ""),
    day: String(r.day),
    time: r.time == null ? null : String(r.time),
  }));
}

/**
 * One casino's free credit per business day in [from, to). Free credit has no
 * table of its own: it's the game_topup ledger row issueFreeCredit writes,
 * rebates included, as the sheets' Free Credit tabs include theirs.
 */
export async function loadCrmFreeCredit(
  db: typeof Db,
  entityId: number,
  from: string,
  to: string,
): Promise<DayTotal[]> {
  const res = await db.execute(sql`
    SELECT to_char(t.created_at AT TIME ZONE ${BUSINESS_TZ}, 'YYYY-MM-DD') AS day,
           count(*)::int AS n,
           round(sum(t.amount) * 100)::bigint AS cents
      FROM transactions t
     WHERE t.entity_id = ${entityId}
       AND t.type = 'game_topup' AND t.details->>'action' = 'free_credit'
       AND coalesce(t.details->>'failed', 'false') <> 'true'
       AND t.created_at >= (${from}::date)::timestamp AT TIME ZONE ${BUSINESS_TZ}
       AND t.created_at <  (${to}::date)::timestamp AT TIME ZONE ${BUSINESS_TZ}
     GROUP BY 1 ORDER BY 1
  `);
  return (res.rows as Record<string, unknown>[]).map((r) => ({
    day: String(r.day),
    n: Number(r.n),
    cents: Number(r.cents),
  }));
}

/** A CRM bank account and what it holds now. */
export type CrmBank = { id: number; label: string; account: string; cents: number };

/** The casino's bank accounts: active ones, and any closed one still holding money. */
export async function loadCrmBanks(db: typeof Db, entityId: number): Promise<CrmBank[]> {
  const res = await db.execute(sql`
    SELECT account_id, coalesce(nullif(trim(label), ''), bank_name) AS label,
           bank_name || ' ' || account_number AS account,
           round(current_balance * 100)::bigint AS cents
      FROM bank_accounts
     WHERE entity_id = ${entityId} AND (status = 'active' OR current_balance <> 0)
     ORDER BY 2
  `);
  return (res.rows as Record<string, unknown>[]).map((r) => ({
    id: Number(r.account_id),
    label: String(r.label),
    account: String(r.account),
    cents: Number(r.cents),
  }));
}

/** One account's balance on both sides. `sheet` is null when the sheet has no line for it. */
export type BankLine = { label: string; account: string; sheetLabel: string | null; sheet: number | null; crm: number };

/**
 * Each CRM account beside the sheet's balance for it. Two accounts sharing a
 * key (two plain "CIMB"s) can't be told apart on the sheet, so neither is
 * paired rather than guessing.
 */
export function pairBanks(crm: CrmBank[], sheet: Map<string, { label: string; cents: number }>): BankLine[] {
  const count = new Map<string, number>();
  for (const b of crm) count.set(bankKey(b.label), (count.get(bankKey(b.label)) ?? 0) + 1);
  return crm.map((b) => {
    const key = bankKey(b.label);
    const s = count.get(key) === 1 ? sheet.get(key) : undefined;
    return { label: b.label, account: b.account, sheetLabel: s?.label ?? null, sheet: s?.cents ?? null, crm: b.cents };
  });
}

/** Needs a look: the two balances differ, or money sits in an account the sheet doesn't list. */
export const bankDiffers = (b: BankLine) => (b.sheet == null ? b.crm !== 0 : b.sheet !== b.crm);

// ── matching ────────────────────────────────────────────────────────────────

/** Minutes since epoch, reading the local wall clock as if it were UTC. */
function minutes(day: string, time: string | null): number {
  const [y, m, d] = day.split("-").map(Number);
  const [hh, mm] = (time ?? "12:00").split(":").map(Number);
  return Date.UTC(y, m - 1, d, hh, mm) / 60000;
}

/**
 * A member code as compared, not as shown. CS sometimes types stray symbols
 * on the sheet ("ABC123*", "ABC123**") for a CRM username "ABC123"; that's the
 * same player, so codes are compared on letters and digits only. Safe because
 * CRM usernames are letters and digits (bar a few keyed as dates, "4/12/2026"):
 * no two players in one casino squash to the same key (checked against prod,
 * Dec 2026). Every comparison of codes goes through here so they can't drift.
 */
const codeKey = (code: string) => code.toUpperCase().replace(/[^A-Z0-9]/g, "");
const sameCode = (s: SheetRow, c: CrmRow) => codeKey(s.code) === codeKey(c.code);

/** The bonus was keyed differently. A sheet without a Bonus column never differs. */
const bonusDiffers = (s: SheetRow, c: CrmRow) => s.bonusCents != null && s.bonusCents !== c.bonusCents;

/** Distance between two entries; an unknown time only matches its own day. */
function gap(a: { day: string; time: string | null }, b: { day: string; time: string | null }) {
  if (a.time && b.time) return Math.abs(minutes(a.day, a.time) - minutes(b.day, b.time));
  return a.day === b.day ? 0 : Infinity;
}

/**
 * Pair each sheet row with a CRM row of the same member and amount, closest in
 * time first. Greedy by gap is enough: two same-member same-amount entries an
 * hour apart pair with their own neighbours rather than crossing.
 */
function pairUp(sheet: SheetRow[], crm: CrmRow[]) {
  const byKey = new Map<string, CrmRow[]>();
  for (const c of crm) {
    const k = `${c.kind}|${codeKey(c.code)}|${c.cents}`;
    byKey.set(k, [...(byKey.get(k) ?? []), c]);
  }
  const pairs: { g: number; b: number; s: SheetRow; c: CrmRow }[] = [];
  for (const s of sheet) {
    for (const c of byKey.get(`${s.kind}|${codeKey(s.code)}|${s.cents}`) ?? []) {
      const g = gap(s, c);
      if (g <= MATCH_WINDOW_MIN) pairs.push({ g, b: bonusDiffers(s, c) ? 1 : 0, s, c });
    }
  }
  // Two same-member same-amount deposits hours apart are told apart by their
  // bonus before their time: the times are often keyed late, the bonus isn't.
  pairs.sort((a, b) => a.b - b.b || a.g - b.g || a.s.row - b.s.row || a.c.id - b.c.id);
  const usedS = new Set<SheetRow>();
  const usedC = new Set<CrmRow>();
  const matched = new Map<SheetRow, CrmRow>();
  for (const { s, c } of pairs) {
    if (usedS.has(s) || usedC.has(c)) continue;
    usedS.add(s);
    usedC.add(c);
    matched.set(s, c);
  }
  return {
    matched,
    sheetLeft: sheet.filter((s) => !usedS.has(s)),
    crmLeft: crm.filter((c) => !usedC.has(c)),
  };
}

export type Finding =
  | { type: "stuck"; s: SheetRow; c: CrmRow } // in the CRM, never settled
  | { type: "amount"; s: SheetRow; c: CrmRow } // same member, near time, other amount
  | { type: "code"; s: SheetRow; c: CrmRow } // same amount, near time, other member
  | { type: "bonus"; s: SheetRow; c: CrmRow } // matched, but the bonus differs
  | { type: "late"; s: SheetRow; c: CrmRow } // same member and amount, days apart: a late fix
  | { type: "sheet-only"; s: SheetRow }
  | { type: "crm-only"; c: CrmRow };

/**
 * The day a finding is reported under. A late fix (and a bonus difference,
 * which can be one) belongs to the later of its two dates, the day the pair
 * became complete, so it's mentioned the morning after it was keyed in and
 * never before.
 */
export const findingDay = (f: Finding) =>
  f.type === "late" || f.type === "bonus"
    ? f.s.day > f.c.day ? f.s.day : f.c.day
    : "s" in f ? f.s.day : f.c.day;

/** Needs someone to do something. A late fix is already done. */
export const needsAction = (f: Finding) => f.type !== "late";

/**
 * What doesn't agree, for sheet rows and settled CRM rows dated `from` to
 * `through`. Rows either side are loaded only so that an entry near midnight
 * can find its partner; they are never reported. Before `from` is last month,
 * whose sheet is another file this run hasn't fully read; after `through` is a
 * day that isn't over.
 */
export function reconcile(
  sheet: SheetRow[],
  crm: CrmRow[],
  from: string,
  through: string,
): Finding[] {
  const done = crm.filter((c) => DONE.has(c.status));
  const open = crm.filter((c) => !DONE.has(c.status));
  const first = pairUp(sheet, done);
  // A leftover sheet row that matches an unsettled CRM row: the money arrived
  // per the sheet, the CRM entry is still waiting on someone.
  const second = pairUp(first.sheetLeft, open);

  const findings: Finding[] = [];
  for (const [s, c] of second.matched) findings.push({ type: "stuck", s, c });
  // Same deposit on both sides, but the player was credited a different bonus.
  for (const [s, c] of first.matched) {
    if (bonusDiffers(s, c)) findings.push({ type: "bonus", s, c });
  }

  // Near misses, so the report can say "this is probably that" instead of two
  // unrelated-looking lines. One-to-one, tightest first.
  const sheetLeft = new Set(second.sheetLeft);
  const crmLeft = new Set(first.crmLeft);
  const claim = (
    type: "amount" | "code" | "late",
    fits: (s: SheetRow, c: CrmRow) => boolean,
    limit: number,
  ) => {
    const cands: { g: number; s: SheetRow; c: CrmRow }[] = [];
    for (const s of sheetLeft) {
      for (const c of crmLeft) {
        if (s.kind !== c.kind || !fits(s, c)) continue;
        const g = gap(s, c);
        if (g <= limit) cands.push({ g, s, c });
      }
    }
    cands.sort((a, b) => a.g - b.g || a.s.row - b.s.row);
    for (const { s, c } of cands) {
      if (!sheetLeft.has(s) || !crmLeft.has(c)) continue;
      sheetLeft.delete(s);
      crmLeft.delete(c);
      // A late fix keyed with the wrong bonus isn't done yet.
      const wrongBonus = type === "late" && bonusDiffers(s, c);
      findings.push({ type: wrongBonus ? "bonus" : type, s, c });
    }
  };
  claim("amount", (s, c) => sameCode(s, c) && s.cents !== c.cents, 60);
  claim("code", (s, c) => s.cents === c.cents && !sameCode(s, c), 10);
  // A missing row keyed in days later carries the day it was keyed, not the
  // day it happened (the CRM stamps a manual entry with "now"). Same member
  // and amount anywhere in the month is that row, not two separate problems.
  claim("late", (s, c) => sameCode(s, c) && s.cents === c.cents, Infinity);

  for (const s of sheetLeft) findings.push({ type: "sheet-only", s });
  for (const c of crmLeft) findings.push({ type: "crm-only", c });

  return findings
    .filter((f) => findingDay(f) >= from && findingDay(f) <= through)
    .sort((a, b) => {
      const ka = "s" in a ? `${a.s.day} ${a.s.time ?? ""}` : `${a.c.day} ${a.c.time ?? ""}`;
      const kb = "s" in b ? `${b.s.day} ${b.s.time ?? ""}` : `${b.c.day} ${b.c.time ?? ""}`;
      return ka.localeCompare(kb);
    });
}

// ── rows that aren't a player's money ───────────────────────────────────────

/** An expense in the CRM, as the sheet would show it: money in is a deposit row. */
export type CrmExpense = { id: number; kind: Kind; day: string; time: string | null; cents: number; bank: string };

/**
 * One casino's expenses in [from, to), with the account they moved. A negative
 * amount is money in (bank profit, unclaimed transfers), which the sheet keeps
 * on its deposit tab as a row like "A" or "UNCLAIM"; a positive one is money
 * out, kept on the withdrawal tab when it isn't filtered out as NON_GAME.
 */
export async function loadCrmExpenses(
  db: typeof Db,
  entityId: number,
  from: string,
  to: string,
): Promise<CrmExpense[]> {
  const res = await db.execute(sql`
    SELECT e.expense_id AS id,
           round(e.amount * 100)::bigint AS cents,
           coalesce(nullif(trim(a.label), ''), a.bank_name, '') AS bank,
           to_char(e.expense_date AT TIME ZONE ${BUSINESS_TZ}, 'YYYY-MM-DD') AS day,
           to_char(e.expense_date AT TIME ZONE ${BUSINESS_TZ}, 'HH24:MI') AS time
      FROM expenses e LEFT JOIN bank_accounts a ON a.account_id = e.paid_from_account_id
     WHERE (e.company_entity_id = ${entityId} OR a.entity_id = ${entityId})
       AND e.amount <> 0
       AND e.expense_date >= (${from}::date)::timestamp AT TIME ZONE ${BUSINESS_TZ}
       AND e.expense_date <  (${to}::date)::timestamp AT TIME ZONE ${BUSINESS_TZ}
  `);
  return (res.rows as Record<string, unknown>[]).map((r) => {
    const cents = Number(r.cents);
    return {
      id: Number(r.id),
      kind: cents < 0 ? "deposit" : "withdrawal",
      cents: Math.abs(cents),
      bank: String(r.bank ?? ""),
      day: String(r.day),
      time: r.time == null ? null : String(r.time),
    };
  });
}

/**
 * The same account on both sides. The sheet and the CRM mostly use the same
 * short names, but not always ("HLBB" on the sheet, "HLB" in the CRM), so one
 * may extend the other by letters; never by a digit, which is another account
 * ("BSN" and "BSN 2").
 */
function sameBank(a: string, b: string): boolean {
  const [x, y] = [bankKey(a), bankKey(b)].sort((p, q) => p.length - q.length);
  if (!x) return false;
  return y === x || (y.startsWith(x) && /^[a-z]+$/.test(y.slice(x.length)));
}

/** How long after a wrong entry its reversing withdrawal can come. */
const REVERSAL_WINDOW_MIN = 24 * 60;

type Entry = { kind: Kind; day: string; time: string | null; code: string; cents: number };

/**
 * Rows left over by reconcile that are no problem, to be taken out before it
 * runs again:
 *
 * - A wrong deposit and the withdrawal that undoes it. CS can't delete a row
 *   on the sheet, so a deposit keyed wrong is cancelled by a withdrawal of the
 *   same member and amount, then the right one is keyed. The pair sits on one
 *   side only; the other side has just the right deposit. Same in the CRM.
 * - Sheet rows that are a CRM expense: bank profit and unclaimed money ("A",
 *   "UNCLAIM") are keyed in the CRM as a negative expense, not a deposit.
 *
 * Only leftovers are looked at, so a real deposit and withdrawal that both
 * sides have still pair up as themselves first.
 */
export function setAside(findings: Finding[], expenses: CrmExpense[]) {
  const sheetLeft = findings.flatMap((f) => (f.type === "sheet-only" ? [f.s] : []));
  const crmLeft = findings.flatMap((f) => (f.type === "crm-only" ? [f.c] : []));

  /** One-to-one, tightest first, from pairs that fit. */
  const take = <A, B>(cands: { g: number; a: A; b: B }[], usedA: Set<A>, usedB: Set<B>) => {
    cands.sort((p, q) => p.g - q.g);
    for (const { a, b } of cands) {
      if (usedA.has(a) || usedB.has(b)) continue;
      usedA.add(a);
      usedB.add(b);
    }
  };

  const reversals = <R extends Entry>(rows: R[]) => {
    const used = new Set<R>();
    const cands: { g: number; a: R; b: R }[] = [];
    for (const d of rows) {
      if (d.kind !== "deposit") continue;
      for (const w of rows) {
        if (w.kind !== "withdrawal" || w.cents !== d.cents || codeKey(w.code) !== codeKey(d.code)) continue;
        if (d.time && w.time && minutes(w.day, w.time) < minutes(d.day, d.time)) continue;
        const g = gap(d, w);
        if (g <= REVERSAL_WINDOW_MIN) cands.push({ g, a: d, b: w });
      }
    }
    take(cands, used, used);
    return used;
  };
  const sheet = reversals(sheetLeft);
  const crm = reversals(crmLeft);

  const cands: { g: number; a: SheetRow; b: CrmExpense }[] = [];
  for (const s of sheetLeft) {
    if (sheet.has(s)) continue;
    for (const e of expenses) {
      if (e.kind !== s.kind || e.cents !== s.cents || !sameBank(s.bank, e.bank)) continue;
      const g = gap(s, e);
      if (g <= MATCH_WINDOW_MIN) cands.push({ g, a: s, b: e });
    }
  }
  take(cands, sheet, new Set<CrmExpense>());

  return { sheet, crm };
}

// ── the report ──────────────────────────────────────────────────────────────

// Finance reads this on a phone: short lines, items grouped under what's wrong
// so the reason is said once, amounts without "RM" or ".00".

/** 1250 → "1,250"; 2.5 → "2.50". */
const amt = (cents: number) =>
  (cents / 100).toLocaleString("en-US", {
    minimumFractionDigits: cents % 100 ? 2 : 0,
    maximumFractionDigits: 2,
  });

/** "1 Oct". */
export const shortDate = (day: string) => {
  const [, m, d] = day.split("-").map(Number);
  return `${d} ${MONTHS[m - 1].slice(0, 3)}`;
};

const t = (r: { time: string | null }) => (r.time ? ` ${r.time}` : "");
const kindAbbr = (k: Kind) => (k === "deposit" ? "Dep" : "Wd");

/** What's wrong, in the order a report lists it. */
export const GROUPS: { type: Finding["type"]; title: string }[] = [
  { type: "sheet-only", title: "On sheet, not in CRM" },
  { type: "crm-only", title: "In CRM, not on sheet" },
  { type: "stuck", title: "Not completed in CRM" },
  { type: "amount", title: "Amount differs" },
  { type: "code", title: "Member code differs" },
  { type: "bonus", title: "Bonus differs" },
];

function item(f: Finding): string {
  switch (f.type) {
    case "sheet-only":
      return `${kindAbbr(f.s.kind)} ${f.s.code} ${amt(f.s.cents)}${t(f.s)}`;
    case "crm-only":
      return `${kindAbbr(f.c.kind)} ${f.c.code} ${amt(f.c.cents)}${t(f.c)} #${f.c.id}`;
    case "stuck":
      return `${kindAbbr(f.s.kind)} ${f.s.code} ${amt(f.s.cents)}${t(f.s)} #${f.c.id} ${f.c.status.replace(/_/g, " ")}`;
    case "amount":
      return `${kindAbbr(f.s.kind)} ${f.s.code}${t(f.s)} sheet ${amt(f.s.cents)}, CRM ${amt(f.c.cents)} #${f.c.id}`;
    case "code":
      return `${kindAbbr(f.s.kind)} ${amt(f.s.cents)}${t(f.s)} sheet ${f.s.code}, CRM ${f.c.code} #${f.c.id}`;
    case "bonus":
      return `${kindAbbr(f.s.kind)} ${f.s.code} ${amt(f.s.cents)}${t(f.s)} sheet ${amt(f.s.bonusCents ?? 0)}, CRM ${amt(f.c.bonusCents)} #${f.c.id}`;
    case "late":
      return "";
  }
}

/** Findings under one heading per problem; `dated` prefixes each with its day. */
function grouped(findings: Finding[], dated: boolean): string[] {
  const out: string[] = [];
  for (const { type, title } of GROUPS) {
    const fs = findings.filter((f) => f.type === type);
    if (!fs.length) continue;
    out.push(`${title} (${fs.length})`);
    for (const f of fs) out.push(`• ${dated ? `${shortDate(findingDay(f))} ` : ""}${item(f)}`);
  }
  return out;
}

function dayTotals(rows: { day: string; cents: number; kind: Kind }[], day: string, kind: Kind) {
  const r = rows.filter((x) => x.day === day && x.kind === kind);
  return { n: r.length, cents: r.reduce((a, x) => a + x.cents, 0) };
}

/** Older open items listed individually up to this many; the rest are counted. */
const OLDER_LIST_MAX = 15;

/** "Wed 30 Sep". */
export function dayLabel(day: string): string {
  const [y, m, d] = day.split("-").map(Number);
  const weekday = new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-GB", {
    weekday: "short",
    timeZone: "UTC",
  });
  return `${weekday} ${shortDate(day)}`;
}

export function buildReport(args: {
  company: string;
  day: string;
  sheet: SheetRow[];
  crm: CrmRow[];
  findings: Finding[];
  notes?: string[];
  /** Leave the withdrawal total out, when the sheet's withdrawals couldn't be read. */
  withdrawals?: boolean;
  /** Per-day free credit; `sheet` is null when the sheet has no Free Credit tab to read. */
  freeCredit?: { sheet: DayTotal[] | null; crm: DayTotal[] };
  /** Each account's balance now; null when balances weren't compared. */
  banks?: BankLine[] | null;
}): string {
  const { company, day, sheet, crm, findings, notes = [], withdrawals = true, freeCredit, banks } = args;
  const done = crm.filter((c) => DONE.has(c.status));

  const onDay = findings.filter((f) => findingDay(f) === day);
  const today = onDay.filter(needsAction);
  const late = onDay.filter((f) => !needsAction(f));
  // A late fix is mentioned the once, on its own day; after that it's settled.
  const older = findings.filter((f) => findingDay(f) < day && needsAction(f));
  const banksOff = (banks ?? []).filter(bankDiffers);

  const problems = [
    ...(today.length ? [`${today.length} to check`] : []),
    ...(banksOff.length ? [`${banksOff.length} bank balance${banksOff.length === 1 ? "" : "s"} differ`] : []),
  ];
  const status = problems.length ? `⚠️ ${problems.join(" · ")}` : "✅ all match";
  const lines = [`${company} tally · ${dayLabel(day)} — ${status}`];
  let totalsDiffer = false;
  const n = (x: { n?: number }) => (x.n == null ? "" : ` (${x.n})`);
  const compare = (label: string, s: { n?: number; cents: number }, c: { n?: number; cents: number }) => {
    if (s.n === c.n && s.cents === c.cents) {
      lines.push(`${label}: RM ${amt(s.cents)}${n(s)} ✓`);
      return false;
    }
    lines.push(`${label}: sheet RM ${amt(s.cents)}${n(s)} · CRM RM ${amt(c.cents)}${n(c)}`);
    return true;
  };
  /** A deposit, bonus or withdrawal total: a difference there is explained by the rows below. */
  const total = (label: string, s: { n?: number; cents: number }, c: { n?: number; cents: number }) => {
    if (compare(label, s, c)) totalsDiffer = true;
  };
  total("Deposits", dayTotals(sheet, day, "deposit"), dayTotals(done, day, "deposit"));
  const bonus = (rows: { day: string; kind: Kind; bonusCents: number | null }[]) => ({
    cents: rows
      .filter((x) => x.day === day && x.kind === "deposit")
      .reduce((a, x) => a + (x.bonusCents ?? 0), 0),
  });
  // Compared when the sheet keeps bonuses; otherwise the CRM's figure alone.
  if (sheet.some((x) => x.kind === "deposit" && x.bonusCents != null)) {
    total("Bonus", bonus(sheet), bonus(done));
  } else {
    lines.push(`Bonus: CRM RM ${amt(bonus(done).cents)} (no Bonus column on the sheet)`);
  }
  if (withdrawals) {
    total("Withdrawals", dayTotals(sheet, day, "withdrawal"), dayTotals(done, day, "withdrawal"));
  }
  if (freeCredit) {
    const on = (rows: DayTotal[]) => rows.find((r) => r.day === day) ?? { n: 0, cents: 0 };
    if (freeCredit.sheet) compare("Free credit", on(freeCredit.sheet), on(freeCredit.crm));
    else lines.push(`Free credit: CRM RM ${amt(on(freeCredit.crm).cents)}${n(on(freeCredit.crm))}`);
  }
  if (banks) {
    const sum = (f: (b: BankLine) => number | null) => banks.reduce((a, b) => a + (f(b) ?? 0), 0);
    compare("Bank balance now", { cents: sum((b) => b.sheet) }, { cents: sum((b) => b.crm) });
  }
  if (late.length) {
    lines.push(`${late.length} keyed in late, now matched. No action.`);
  } else if (totalsDiffer && !today.length) {
    lines.push("Totals differ only by entries across midnight.");
  }

  if (banksOff.length) {
    lines.push("", `Bank balance differs (${banksOff.length})`);
    for (const b of banksOff) {
      lines.push(
        b.sheet == null
          ? `• ${b.label} not on sheet, CRM ${amt(b.crm)}`
          : `• ${b.label} sheet ${amt(b.sheet)}, CRM ${amt(b.crm)}`,
      );
    }
  }
  if (today.length) lines.push("", ...grouped(today, false));
  if (older.length) {
    lines.push("", `Still open from earlier: ${older.length}`);
    lines.push(...grouped(older.slice(0, OLDER_LIST_MAX), true));
    if (older.length > OLDER_LIST_MAX) lines.push(`+${older.length - OLDER_LIST_MAX} more`);
  }
  if (notes.length) lines.push("", ...notes);
  return lines.join("\n");
}
