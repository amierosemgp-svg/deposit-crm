/**
 * The boss's monthly close sheet, rebuilt from CRM data, and the leader
 * bonus that comes off its bottom line.
 *
 * The owner keeps one Excel tab per month per leader ("V-Resistant Close
 * Balance"): games down the side, the leader's casinos across, the costing,
 * then the bonuses, the 4D block and the running costs. This page lays the
 * CRM's own figures out in that same shape, row for row and in the same
 * order, so the two can be held side by side: where a cell differs, the CRM
 * and the kiosk don't tally for that game at that casino.
 *
 * Read-only and computed. Rows the CRM has no data for (Ocean Gopay, the Ps/Pw
 * adjustments) are kept with a dash so the rows still line up with the sheet.
 * The only input is a casino's own costing %, set by the super admin.
 *
 * How a figure is built, per casino and game, for the calendar month (MYT):
 *
 *   credit   deposits + bonus given − withdrawals ± game transfers
 *            (what went through the kiosk: the sheet's "total credit")
 *   bonus    deposit bonus + free credit + staff error + recommend bonus,
 *            shown negative
 *   credit + bonus = deposits − withdrawals, the house's take on that game.
 *
 * Checked against September 2026 at Ocean King: Bonus pussy at Ocean is
 * RM 6,771.50 on both, and Scr888 (= the CRM's 918Kiss) is within RM 450.
 *
 * Costing comes off credit game by game, at the rates on his Excel
 * (GAME_COSTING_PCT). A casino with its own rate uses that for every game.
 *
 * Leader bonus, per company per month (12 Nov 2026 meeting, Arius 2 Dec).
 * Hidden until the owner confirms the rules, see LEADER_BONUS_READY:
 *
 *   incentive     12.5% of the month's sales; 15% once the last three months'
 *                 sales (this one included) reach RM 900k
 *   upline        every company above in the line takes 0.8% of this
 *                 company's NETT profit (when it is a profit)
 *   profit share  NETT − upline paid + downline received; at RM 180k or more
 *                 30% comes off first, then 5% (Teoh), and the rest is split
 *                 equally among the company's leaders, Jianlun and Tiang
 */

/** A slot-game line on the sheet: its label and the CRM games it adds up. */
export type GameRow = { label: string; games: string[] };

/**
 * The sheet's credit block, top to bottom (rows 2–18).
 *
 * The sheet's "Scr888" is the kiosk the CRM calls 918Kiss, and its "Scr2" is
 * the CRM's Scr888 — the bonus rows confirm it ("Bonus scr918kiss" sits
 * beside "Bonus SCR888"). LPE88 is Lucky Palace, which the CRM has under both
 * spellings.
 */
export const CREDIT_ROWS: GameRow[] = [
  { label: "spot", games: ["Sport"] },
  { label: "Newtown", games: ["Newtown"] },
  { label: "Mega888", games: ["Mega888"] },
  { label: "mega live", games: [] },
  { label: "Joker", games: ["Joker"] },
  { label: "3win8", games: ["3win8"] },
  { label: "LPE88", games: ["LuckyPalace", "LPE88"] },
  { label: "Rollex", games: ["Rollex"] },
  { label: "Suncity", games: ["Suncity"] },
  { label: "Scr888", games: ["918Kiss"] },
  { label: "ace333", games: ["Ace333"] },
  { label: "XE", games: ["XE88"] },
  { label: "XE LIVE", games: [] },
  { label: "LIVE 22", games: ["Live22"] },
  { label: "Scr2", games: ["Scr888"] },
  { label: "Pussy888", games: ["Pussy888"] },
  { label: "AllCity", games: ["All City"] },
];

/** 4D has its own block on the sheet, so it never shows as a slot line. */
export const FOUR_D_GAME = "4D";

/** The sheet's bonus block (rows 20–35). */
export const BONUS_ROWS: GameRow[] = [
  { label: "Bonus Sport", games: ["Sport"] },
  { label: "Bonus Rollex", games: ["Rollex"] },
  { label: "Bonus SCR888", games: ["Scr888"] },
  { label: "Bonus Suncity", games: ["Suncity"] },
  { label: "Bonus Lucky Palace", games: ["LuckyPalace", "LPE88"] },
  { label: "Bonus 3win8", games: ["3win8"] },
  { label: "Bonus Ace333", games: ["Ace333"] },
  { label: "Bonus Mega888", games: ["Mega888"] },
  { label: "Bonus Sky777", games: ["Sky777"] },
  { label: "Bonus Joker", games: ["Joker"] },
  { label: "Bonus xe88", games: ["XE88"] },
  { label: "Bonus DMC", games: ["Demacao"] },
  { label: "Bonus scr918kiss", games: ["918Kiss"] },
  { label: "bonus ac", games: ["AC"] },
  { label: "bonus918 kaya", games: ["918Kaya"] },
  { label: "Bonus pussy", games: ["Pussy888"] },
];

/** Sheet rows 36–47. The CRM keeps nothing for these, except bank charge. */
export const ADJUSTMENT_ROWS: { label: string; bankCharge?: true }[] = [
  { label: "Ocean Gopay" },
  { label: "mega 2" },
  { label: "bank charge", bankCharge: true },
  { label: "Ps Lpe88" },
  { label: "Pw Lpe" },
  { label: "Ps Rollex" },
  { label: "Pw rollex" },
  { label: "富豪 suncity" },
  { label: "ev life suncity" },
  { label: "Ps Ace333" },
  { label: "Pw Ace333" },
  { label: "Pw XE (free bingo)" },
];

/** 4D's share to the 4D operator, on credit less wins (sheet row 52). */
export const FOUR_D_SHARE = 0.05;

/**
 * The cost block (sheet rows 56–60), by expense category. Salaries also take
 * the casino's paid salary_payments for the month. Every category except
 * bank_charge lands in exactly one row, so nothing spent is left out.
 */
export const COST_ROWS: { label: string; categories: string[] | null; salaries?: true }[] = [
  { label: "Salaries", categories: ["salary"], salaries: true },
  {
    label: "Expenses",
    categories: ["other", "subscription", "utilities", "equipment", "marketing"],
  },
  { label: "Bank Rental", categories: ["rent"] },
  { label: "SMS", categories: ["sim_card"] },
  { label: "List", categories: null },
];

/**
 * Costing % per CRM game, from the owner's Excel, and the rate for the rest.
 * His "Scr888" at 20% is the CRM's 918Kiss; his "Scr2", the CRM's Scr888, is
 * an ordinary 16%. Checked on Ocean King's September 2026 credit: RM 66,279.60
 * against his 66,279.59.
 */
export const GAME_COSTING_PCT: Record<string, number> = {
  "918Kiss": 20,
  Pussy888: 16.5,
  Ace333: 15,
};
export const DEFAULT_COSTING_PCT = 16;

/**
 * Off until the owner answers: RM 180k per casino or per leader, each
 * shareholder's share, and whether every level up takes the same 0.8%. While
 * off, the sheet ends at NETT and the API sends none of the bonus inputs.
 */
export const LEADER_BONUS_READY: boolean = false;

/** Leader incentive: 12.5% of sales, 15% from RM 900k over three months. */
export const INCENTIVE_BASE = 0.125;
export const INCENTIVE_TOP = 0.15;
export const INCENTIVE_THRESHOLD = 900_000;
export const INCENTIVE_MONTHS = 3;

/** Every company above takes this share of a downline's NETT profit. */
export const UPLINE_SHARE = 0.008;

/** Profit share: from RM 180k, 30% off first, then 5%; the rest is split. */
export const PROFIT_SHARE_THRESHOLD = 180_000;
export const PROFIT_SHARE_BONUS = 0.3;
export const PROFIT_SHARE_TEOH = 0.05;
/** Who shares in every company's profit besides its own leaders (usernames). */
export const PROFIT_SHARE_PARTNERS = ["jianlun", "tiang"];

export const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

/** "2026-11" → ["2026-11-01", "2026-11-30"]. */
export function monthBounds(month: string): [string, string] {
  const [y, m] = month.split("-").map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return [`${month}-01`, `${month}-${String(last).padStart(2, "0")}`];
}

/** "2026-11", 2 → "2026-09". */
export function monthMinus(month: string, n: number): string {
  const [y, m] = month.split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 1 - n, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

export const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
export const round2 = (n: number) => Math.round(n * 100) / 100;

/** One casino's figures for one game. */
export type GameFigures = {
  deposits: number;
  bonus: number; // deposit bonus + free credit + staff error + recommend
  withdrawals: number;
  moved: number; // game transfers: in − out (sums to 0 across games)
};

/**
 * A company's month in the few numbers its NETT profit needs. The sheet's own
 * casinos get these from their per-game figures; every other company gets
 * them straight from SQL, so upline commission sees the same NETT the sheet
 * shows for that company.
 */
export type CompanyTotals = {
  credit: number; // slot credit, 4D excluded
  costing: number; // costing on that credit (costingOf)
  given: number; // slot bonus, 4D excluded (positive)
  fourDCredit: number;
  fourDWin: number;
  bankCharge: number; // positive
  costs: number; // every other expense category + salaries (positive)
};

const creditOf = (f: GameFigures) => f.deposits + f.bonus + f.moved - f.withdrawals;

/** Costing on a casino's slot credit: its own rate, or each game's. */
export function costingOf(games: Record<string, GameFigures>, ownPct: number | null): number {
  return sum(
    Object.entries(games)
      .filter(([game]) => game !== FOUR_D_GAME)
      .map(([game, f]) => creditOf(f) * ((ownPct ?? GAME_COSTING_PCT[game] ?? DEFAULT_COSTING_PCT) / 100)),
  );
}

/** NETT profit, exactly as the sheet's last line builds it. */
export function nettOf(t: CompanyTotals): number {
  const afterCosting = t.credit - t.costing;
  const fourD = t.fourDCredit - t.fourDWin;
  const fourDNett = fourD - fourD * FOUR_D_SHARE;
  return round2(afterCosting - t.given - t.bankCharge + fourDNett - t.costs);
}

/** A company in the line, for upline commission. */
export type LineCompany = {
  entity_id: number;
  name: string;
  upline_entity_id: number | null;
  nett: number;
};

/** The companies above `id`, nearest first. Stops on a loop rather than spinning. */
export function uplinesOf(id: number, byId: Map<number, LineCompany>): LineCompany[] {
  const out: LineCompany[] = [];
  const seen = new Set([id]);
  let up = byId.get(id)?.upline_entity_id ?? null;
  while (up !== null && !seen.has(up)) {
    const c = byId.get(up);
    if (!c) break;
    out.push(c);
    seen.add(up);
    up = c.upline_entity_id;
  }
  return out;
}

/** What the API sends: raw figures; the page lays them out with buildSheet. */
export type MonthlySheetData = {
  month: string;
  leader: { entity_id: number; name: string };
  casinos: {
    entity_id: number;
    name: string;
    /** The casino's own rate; null = the house rate per game. */
    costing_pct: number | null;
  }[];
  /** casino id → game → figures. "" is money with no game named. */
  games: Record<number, Record<string, GameFigures>>;
  /** casino id → expense category → amount spent (positive). */
  expenses: Record<number, Record<string, number>>;
  /** casino id → what the month's paid salaries cost, advances included (positive). */
  salaries: Record<number, number>;
  // The rest feeds the leader bonus, and is empty while that is off.
  /** casino id → sales (deposits − withdrawals) over this month and the two before. */
  sales3m: Record<number, number>;
  /** Every company the reader may see, for upline commission. */
  line: LineCompany[];
  /** Who splits the profit: the leader's people, then the partners. */
  shareholders: string[];
};

/** One line of the sheet. `cells` is per casino; null = the CRM has no figure. */
export type Line = {
  label: string;
  cells: number[] | null;
  /** The right-hand column. Defaults to the sum of the cells. */
  total?: number | null;
  /** How the cells print: money (default), a percentage, or a plain count. */
  format?: "money" | "pct" | "count";
  kind?: "total" | "grand" | "extra";
  /** Hover text on the label. */
  note?: string;
  /** A short warning under a casino's figure; null = nothing to say. */
  warn?: (string | null)[];
};

export type Section = { title: string; lines: Line[] };

export function buildSheet(data: MonthlySheetData): Section[] {
  const ids = data.casinos.map((c) => c.entity_id);
  const fig = (id: number, game: string): GameFigures =>
    data.games[id]?.[game] ?? { deposits: 0, bonus: 0, withdrawals: 0, moved: 0 };
  const per = (fn: (id: number, i: number) => number) => ids.map((id, i) => round2(fn(id, i)));
  const col = (lines: Line[], i: number) => sum(lines.map((l) => l.cells?.[i] ?? 0));

  // Games the sheet's layout names; anything else gets an extra line so the
  // totals still cover every ringgit the CRM holds.
  const mappedCredit = new Set(CREDIT_ROWS.flatMap((r) => r.games));
  const mappedBonus = new Set(BONUS_ROWS.flatMap((r) => r.games));
  const allGames = new Set(ids.flatMap((id) => Object.keys(data.games[id] ?? {})));
  allGames.delete(FOUR_D_GAME);
  const label = (g: string) => (g === "" ? "(no game)" : g);
  const extra = (mapped: Set<string>, keep: (g: string) => boolean) =>
    [...allGames].filter((g) => !mapped.has(g) && keep(g)).sort();
  const EXTRA_NOTE = "Not a row on the sheet: a CRM game it has no line for";

  // Credit block.
  const creditLines: Line[] = [
    ...CREDIT_ROWS.map((r) => ({ ...r, extra: false })),
    ...extra(mappedCredit, () => true).map((g) => ({ label: label(g), games: [g], extra: true })),
  ].map((r) => ({
    label: r.label,
    cells: per((id) =>
      sum(r.games.map((g) => {
        return creditOf(fig(id, g));
      })),
    ),
    kind: r.extra ? "extra" : undefined,
    note: r.extra ? EXTRA_NOTE : undefined,
  }));
  // The sheet's row 19: every game's credit, before costing.
  const totalCredit: Line = {
    label: "total赚",
    cells: per((_, i) => col(creditLines, i)),
    kind: "total",
  };
  // Bonus block.
  const bonusLines: Line[] = [
    ...BONUS_ROWS.map((r) => ({ ...r, extra: false })),
    ...extra(mappedBonus, (g) => ids.some((id) => fig(id, g).bonus !== 0)).map((g) => ({
      label: `Bonus ${label(g)}`,
      games: [g],
      extra: true,
    })),
  ].map((r) => ({
    label: r.label,
    cells: per((id) => -sum(r.games.map((g) => fig(id, g).bonus))),
    kind: r.extra ? "extra" : undefined,
    note: r.extra ? EXTRA_NOTE : undefined,
  }));
  const adjLines: Line[] = ADJUSTMENT_ROWS.map((r) =>
    r.bankCharge
      ? { label: r.label, cells: per((id) => -(data.expenses[id]?.bank_charge ?? 0)) }
      : { label: r.label, cells: null },
  );
  // The sheet's row 48: credit less bonus and bank charge, still before
  // costing, which the sheet only takes off in its right-hand columns.
  const subtotal: Line = {
    label: "Total",
    cells: per((_, i) => totalCredit.cells![i] + col(bonusLines, i) + col(adjLines, i)),
    kind: "total",
  };
  const houseRates =
    Object.entries(GAME_COSTING_PCT).map(([g, pct]) => `${g} ${pct}%`).join(", ") +
    `, other games ${DEFAULT_COSTING_PCT}%`;
  const costing: Line = {
    label: "Costing",
    cells: per((id, i) => -costingOf(data.games[id] ?? {}, data.casinos[i].costing_pct)),
    note: `Each game's credit × its rate: ${houseRates}. A casino with its own rate uses that for every game.`,
  };
  const costingPct: Line = {
    label: "Costing %",
    cells: per((_, i) => {
      const credit = totalCredit.cells![i];
      return data.casinos[i].costing_pct ?? (credit ? (-costing.cells![i] / credit) * 100 : 0);
    }),
    total: null,
    format: "pct",
    note: "The casino's own rate, or what its games come to together. Set a casino's own rate under Costing.",
  };
  const afterCosting: Line = {
    label: "After costing",
    cells: per((_, i) => subtotal.cells![i] + costing.cells![i]),
    kind: "total",
  };

  // 4D block, as the sheet does it: share and profit on credit less wins.
  // Credit moved in from other games counts: the other game already lost it.
  const dCredit = per((id) => fig(id, FOUR_D_GAME).deposits + fig(id, FOUR_D_GAME).moved);
  const dWin = per((id) => fig(id, FOUR_D_GAME).withdrawals);
  const dShare = per((_, i) => (dCredit[i] - dWin[i]) * FOUR_D_SHARE);
  const dNett = per((_, i) => dCredit[i] - dWin[i] - dShare[i]);
  const fourD: Line[] = [
    { label: "4d Total Credit", cells: dCredit },
    { label: "4d Bonus", cells: per((id) => fig(id, FOUR_D_GAME).bonus) },
    { label: "4d Win", cells: dWin },
    { label: "4d 红股 5%", cells: dShare },
    { label: "4d Nett Profit", cells: dNett },
  ];
  const earned: Line = {
    label: "total赚",
    cells: per((_, i) => afterCosting.cells![i] + dNett[i]),
    kind: "total",
  };

  // Costs.
  const costLines: Line[] = COST_ROWS.map((r) =>
    r.categories === null
      ? { label: r.label, cells: null }
      : {
          label: r.label,
          cells: per(
            (id) =>
              -(sum(r.categories!.map((c) => data.expenses[id]?.[c] ?? 0)) +
                (r.salaries ? (data.salaries[id] ?? 0) : 0)),
          ),
        },
  );
  const nett: Line = {
    label: "NETT Profit",
    cells: per((_, i) => earned.cells![i] + col(costLines, i)),
    kind: "grand",
    // Without its salaries a casino's NETT reads too high.
    warn: ids.map((id) =>
      (data.games[id] || data.expenses[id]) && !(id in data.salaries) && !data.expenses[id]?.salary
        ? "no salary recorded"
        : null,
    ),
  };

  return [
    { title: "Credit", lines: [...creditLines, totalCredit] },
    {
      title: "Bonus and adjustments",
      lines: [
        ...bonusLines,
        ...adjLines,
        subtotal,
        costingPct,
        costing,
        afterCosting,
      ],
    },
    { title: "4D", lines: [...fourD, earned] },
    { title: "Costs", lines: [...costLines, nett] },
    ...(LEADER_BONUS_READY ? [{ title: "Leader bonus", lines: leaderBonus(data, nett.cells!) }] : []),
  ];
}

/**
 * The leader bonus block: incentive, upline commission and the profit share.
 * `nett` is each casino's NETT profit from the sheet above.
 */
function leaderBonus(data: MonthlySheetData, nett: number[]): Line[] {
  const ids = data.casinos.map((c) => c.entity_id);
  const per = (fn: (id: number, i: number) => number) => ids.map((id, i) => round2(fn(id, i)));

  // The line, with this sheet's own NETT standing in for its casinos so both
  // halves of the page agree to the sen.
  const byId = new Map(data.line.map((c) => [c.entity_id, { ...c }]));
  ids.forEach((id, i) => {
    const c = byId.get(id);
    if (c) c.nett = nett[i];
  });
  const downlines = (id: number) =>
    data.line.filter((c) => c.entity_id !== id && uplinesOf(c.entity_id, byId).some((u) => u.entity_id === id));

  const monthSales = per((id) =>
    sum(
      Object.values(data.games[id] ?? {}).map((f) => f.deposits - f.withdrawals),
    ),
  );
  const sales3m = per((id) => data.sales3m[id] ?? 0);
  const rate = sales3m.map((s) => (s >= INCENTIVE_THRESHOLD ? INCENTIVE_TOP : INCENTIVE_BASE));

  const uplinePaid = per((id, i) => {
    const n = nett[i];
    return n > 0 ? -n * UPLINE_SHARE * uplinesOf(id, byId).length : 0;
  });
  const downlineIn = per((id) =>
    sum(downlines(id).map((d) => (byId.get(d.entity_id)!.nett > 0 ? byId.get(d.entity_id)!.nett * UPLINE_SHARE : 0))),
  );
  const profit = per((_, i) => nett[i] + uplinePaid[i] + downlineIn[i]);
  const bonus30 = per((_, i) => (profit[i] >= PROFIT_SHARE_THRESHOLD ? -profit[i] * PROFIT_SHARE_BONUS : 0));
  const afterBonus = per((_, i) => profit[i] + bonus30[i]);
  const teoh = per((_, i) => (afterBonus[i] > 0 ? -afterBonus[i] * PROFIT_SHARE_TEOH : 0));
  const pool = per((_, i) => afterBonus[i] + teoh[i]);
  const heads = data.shareholders.length;

  const upNames = (id: number) =>
    uplinesOf(id, new Map(data.line.map((c) => [c.entity_id, c])))
      .map((u) => u.name)
      .join(" → ");

  return [
    {
      label: "Sales (deposits − withdrawals)",
      cells: monthSales,
      note: "This month's deposits less withdrawals, bonus not taken off.",
    },
    {
      label: "Sales, last 3 months",
      cells: sales3m,
      note: `This month and the two before. ${INCENTIVE_THRESHOLD.toLocaleString()} or more moves the incentive to 15%.`,
    },
    { label: "Incentive rate", cells: rate.map((r) => r * 100), total: null, format: "pct" },
    {
      label: "Incentive",
      cells: per((_, i) => monthSales[i] * rate[i]),
      note: "Incentive rate × this month's sales. Shown for the leaders; not taken off the profit below.",
    },
    {
      label: "Upline commission paid",
      cells: uplinePaid,
      note:
        "0.8% of NETT to every company above in the line. " +
        ids.map((id, i) => `${data.casinos[i].name}: ${upNames(id) || "no upline"}`).join("; "),
    },
    {
      label: "Downline commission received",
      cells: downlineIn,
      note: "0.8% of the NETT of every company below in the line.",
    },
    { label: "Profit", cells: profit, kind: "total" },
    {
      label: "30% bonus",
      cells: bonus30,
      note: `Taken only when profit is ${PROFIT_SHARE_THRESHOLD.toLocaleString()} or more.`,
    },
    { label: "5% Teoh", cells: teoh },
    { label: "Profit to share", cells: pool, kind: "total" },
    {
      label: "Shareholders",
      cells: ids.map(() => heads),
      total: null,
      format: "count",
      note: data.shareholders.join(", "),
    },
    {
      label: "Each",
      cells: per((_, i) => (heads ? pool[i] / heads : 0)),
      kind: "grand",
      note: data.shareholders.join(", "),
    },
  ];
}
