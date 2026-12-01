/**
 * The boss's monthly close sheet, rebuilt from CRM data.
 *
 * The owner keeps one Excel tab per month per leader ("V-Resistant Close
 * Balance"): games down the side, the leader's casinos across, a provider cut
 * per game, then the bonuses, the 4D block and the running costs. This page
 * lays the CRM's own figures out in that same shape, row for row and in the
 * same order, so the two can be held side by side: where a cell differs, the
 * CRM and the kiosk don't tally for that game at that casino.
 *
 * Read-only and computed — nothing here is typed in. Rows the CRM has no data
 * for (Ocean Gopay, the Ps/Pw adjustments, targets) are kept with a dash so
 * the row numbers still line up with the sheet.
 *
 * How a figure is built, per casino and game, for the calendar month (MYT):
 *
 *   credit   deposits + deposit bonus + free credit + staff error − withdrawals
 *            (what went through the kiosk, which is what the sheet's "total
 *            credit" holds)
 *   bonus    deposit bonus + free credit + staff error, shown negative
 *   credit + bonus = deposits − withdrawals, the house's take on that game.
 *
 * Checked against September 2026 at Ocean King: Bonus pussy at Ocean is
 * RM 6,771.50 on both, and Scr888 (= the CRM's 918Kiss) is within RM 450.
 */

/** A slot-game line: the sheet's label, the CRM games it adds up, its provider cut. */
export type CreditRow = { label: string; games: string[]; cut: number };

/**
 * The sheet's credit block, top to bottom (rows 2–18).
 *
 * The sheet's "Scr888" is the kiosk the CRM calls 918Kiss, and its "Scr2" is
 * the CRM's Scr888 — the bonus rows confirm it ("Bonus scr918kiss" sits
 * beside "Bonus SCR888"). LPE88 is Lucky Palace, which the CRM has under both
 * spellings.
 */
export const CREDIT_ROWS: CreditRow[] = [
  { label: "spot", games: ["Sport"], cut: 0 },
  { label: "Newtown", games: ["Newtown"], cut: 0.16 },
  { label: "Mega888", games: ["Mega888"], cut: 0.16 },
  { label: "mega live", games: [], cut: 0.16 },
  { label: "Joker", games: ["Joker"], cut: 0.16 },
  { label: "3win8", games: ["3win8"], cut: 0.16 },
  { label: "LPE88", games: ["LuckyPalace", "LPE88"], cut: 0.16 },
  { label: "Rollex", games: ["Rollex"], cut: 0.16 },
  { label: "Suncity", games: ["Suncity"], cut: 0.16 },
  { label: "Scr888", games: ["918Kiss"], cut: 0.2 },
  { label: "ace333", games: ["Ace333"], cut: 0.15 },
  { label: "XE", games: ["XE88"], cut: 0.16 },
  { label: "XE LIVE", games: [], cut: 0.16 },
  { label: "LIVE 22", games: ["Live22"], cut: 0.16 },
  { label: "Scr2", games: ["Scr888"], cut: 0.16 },
  { label: "Pussy888", games: ["Pussy888"], cut: 0.165 },
  { label: "AllCity", games: ["All City"], cut: 0.16 },
];

/** Cut on a game the sheet has no row for. */
export const DEFAULT_CUT = 0.16;

/** 4D has its own block on the sheet, so it never shows as a slot line. */
export const FOUR_D_GAME = "4D";

/** The sheet's bonus block (rows 20–35): label and the CRM games behind it. */
export const BONUS_ROWS: { label: string; games: string[] }[] = [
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

/** Sheet rows 36–47 that the CRM keeps nothing for, except bank charge. */
export const ADJUSTMENT_ROWS: { label: string; source: "bank_charge" | null }[] = [
  { label: "Ocean Gopay", source: null },
  { label: "mega 2", source: null },
  { label: "bank charge", source: "bank_charge" },
  { label: "Ps Lpe88", source: null },
  { label: "Pw Lpe", source: null },
  { label: "Ps Rollex", source: null },
  { label: "Pw rollex", source: null },
  { label: "富豪 suncity", source: null },
  { label: "ev life suncity", source: null },
  { label: "Ps Ace333", source: null },
  { label: "Pw Ace333", source: null },
  { label: "Pw XE (free bingo)", source: null },
];

/** 4D's share to the 4D operator, on credit less wins (sheet row 52). */
export const FOUR_D_SHARE = 0.05;

/**
 * The cost block (sheet rows 56–60), by expense category. Salaries also take
 * the casino's paid salary_payments for the month.
 */
export const COST_ROWS: { label: string; categories: string[] | null; salaries?: boolean }[] = [
  { label: "Salaries", categories: ["salary"], salaries: true },
  {
    label: "Expenses",
    categories: ["other", "subscription", "utilities", "equipment", "marketing"],
  },
  { label: "Bank Rental", categories: ["rent"] },
  { label: "SMS", categories: ["sim_card"] },
  { label: "List", categories: null },
];

export const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

/** "2026-11" → ["2026-11-01", "2026-11-30"]. */
export function monthBounds(month: string): [string, string] {
  const [y, m] = month.split("-").map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return [`${month}-01`, `${month}-${String(last).padStart(2, "0")}`];
}

/** One casino's figures for one game. */
export type GameFigures = {
  deposits: number;
  bonus: number; // deposit bonus + free credit + staff error
  withdrawals: number;
};

/** What the API sends: raw figures per casino; the page lays them out. */
export type MonthlySheetData = {
  month: string;
  leader: { entity_id: number; name: string };
  casinos: { entity_id: number; name: string }[];
  /** casino id → game → figures. "" is money with no game named. */
  games: Record<number, Record<string, GameFigures>>;
  /** casino id → expense category → amount spent (positive). */
  expenses: Record<number, Record<string, number>>;
  /** casino id → paid salaries for the month (positive). */
  salaries: Record<number, number>;
};

/** One line of the sheet. `cells` is per casino; null = the CRM has no figure. */
export type Line = {
  label: string;
  cells: number[] | null;
  /** Credit lines only: the provider's cut as a fraction. */
  cut?: number;
  /** The rightmost column: after the cut on credit lines, the row total elsewhere. */
  net: number | null;
  kind?: "credit" | "total" | "grand" | "extra";
};

export type Section = { title: string; lines: Line[] };

export const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
export const round2 = (n: number) => Math.round(n * 100) / 100;

export function buildSheet(data: MonthlySheetData): Section[] {
  const ids = data.casinos.map((c) => c.entity_id);
  const fig = (id: number, game: string): GameFigures =>
    data.games[id]?.[game] ?? { deposits: 0, bonus: 0, withdrawals: 0 };
  const per = (fn: (id: number) => number) => ids.map((id) => round2(fn(id)));

  // Games the sheet's layout names; anything else gets an extra line so the
  // totals still cover every ringgit the CRM holds.
  const mappedCredit = new Set(CREDIT_ROWS.flatMap((r) => r.games));
  const mappedBonus = new Set(BONUS_ROWS.flatMap((r) => r.games));
  const allGames = new Set(ids.flatMap((id) => Object.keys(data.games[id] ?? {})));
  allGames.delete(FOUR_D_GAME);
  const label = (g: string) => (g === "" ? "(no game)" : g);

  const credit = (id: number, games: string[]) =>
    sum(games.map((g) => {
      const f = fig(id, g);
      return f.deposits + f.bonus - f.withdrawals;
    }));
  const bonus = (id: number, games: string[]) => -sum(games.map((g) => fig(id, g).bonus));

  // Credit block.
  const creditLines: Line[] = [
    ...CREDIT_ROWS.map((r) => ({ label: r.label, games: r.games, cut: r.cut, extra: false })),
    ...[...allGames]
      .filter((g) => !mappedCredit.has(g))
      .sort()
      .map((g) => ({ label: label(g), games: [g], cut: DEFAULT_CUT, extra: true })),
  ].map((r) => {
    const cells = per((id) => credit(id, r.games));
    const total = sum(cells);
    return {
      label: r.label,
      cells,
      cut: r.cut,
      net: round2(total - total * r.cut),
      kind: r.extra ? "extra" : "credit",
    } satisfies Line;
  });
  const creditTotal: Line = {
    label: "total赚",
    cells: ids.map((_, i) => round2(sum(creditLines.map((l) => l.cells![i])))),
    net: round2(sum(creditLines.map((l) => l.net ?? 0))),
    kind: "total",
  };

  // Bonus block.
  const bonusLines: Line[] = [
    ...BONUS_ROWS.map((r) => ({ label: r.label, games: r.games, extra: false })),
    ...[...allGames]
      .filter((g) => !mappedBonus.has(g) && ids.some((id) => fig(id, g).bonus !== 0))
      .sort()
      .map((g) => ({ label: `Bonus ${label(g)}`, games: [g], extra: true })),
  ].map((r) => {
    const cells = per((id) => bonus(id, r.games));
    return {
      label: r.label,
      cells,
      net: round2(sum(cells)),
      kind: r.extra ? "extra" : undefined,
    } satisfies Line;
  });

  const adjLines: Line[] = ADJUSTMENT_ROWS.map((r) => {
    if (r.source === null) return { label: r.label, cells: null, net: null };
    const cells = per((id) => -(data.expenses[id]?.[r.source!] ?? 0));
    return { label: r.label, cells, net: round2(sum(cells)) };
  });

  const blockLines = [creditTotal, ...bonusLines, ...adjLines];
  const subtotal: Line = {
    label: "Total",
    cells: ids.map((_, i) => round2(sum(blockLines.map((l) => l.cells?.[i] ?? 0)))),
    net: round2(sum(blockLines.map((l) => l.net ?? 0))),
    kind: "total",
  };

  // 4D block, as the sheet does it: share and profit on credit less wins.
  const dCredit = per((id) => fig(id, FOUR_D_GAME).deposits);
  const dBonus = per((id) => fig(id, FOUR_D_GAME).bonus);
  const dWin = per((id) => fig(id, FOUR_D_GAME).withdrawals);
  const dShare = ids.map((_, i) => round2((dCredit[i] - dWin[i]) * FOUR_D_SHARE));
  const dNett = ids.map((_, i) => round2(dCredit[i] - dWin[i] - dShare[i]));
  const fourD: Line[] = [
    { label: "4d Total Credit", cells: dCredit, net: null },
    { label: "4d Bonus", cells: dBonus, net: null },
    { label: "4d Win", cells: dWin, net: null },
    { label: "4d 红股 5%", cells: dShare, net: null },
    { label: "4d Nett Profit", cells: dNett, net: round2(sum(dNett)) },
  ];
  const earned: Line = {
    label: "total赚",
    cells: ids.map((_, i) => round2(subtotal.cells![i] + dNett[i])),
    net: round2((subtotal.net ?? 0) + sum(dNett)),
    kind: "total",
  };

  // Costs.
  const costLines: Line[] = COST_ROWS.map((r) => {
    if (r.categories === null) return { label: r.label, cells: null, net: null };
    const cells = per(
      (id) =>
        -(sum(r.categories!.map((c) => data.expenses[id]?.[c] ?? 0)) +
          (r.salaries ? (data.salaries[id] ?? 0) : 0)),
    );
    return { label: r.label, cells, net: round2(sum(cells)) };
  });
  const nett: Line = {
    label: "NETT Profit",
    cells: ids.map((_, i) => round2(earned.cells![i] + sum(costLines.map((l) => l.cells?.[i] ?? 0)))),
    net: round2((earned.net ?? 0) + sum(costLines.map((l) => l.net ?? 0))),
    kind: "grand",
  };

  return [
    { title: "Credit", lines: [...creditLines, creditTotal] },
    { title: "Bonus and adjustments", lines: [...bonusLines, ...adjLines, subtotal] },
    { title: "4D", lines: [...fourD, earned] },
    { title: "Costs", lines: [...costLines, nett] },
  ];
}

