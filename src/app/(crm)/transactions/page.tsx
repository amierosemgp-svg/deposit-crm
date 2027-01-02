"use client";

/**
 * Transactions — the client's workbook, rebuilt as one CRM page.
 *
 * Layout mirrors the sheet they run the business from: worksheet tabs pinned
 * at the top (Deposit / Withdrawal / Game Transfer / Expenses), the company
 * info block (bank balances, kiosk credits, month totals) always visible under
 * them, and the transaction rows filling the rest of the screen in the same
 * column order as the workbook. New transactions are typed or pasted into the
 * entry rows below the green line, Excel keys throughout — see SheetGrid for
 * the keyboard model.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { isCreditIn } from "@/lib/credit-in";
import { withHolder } from "@/lib/payout-account";
import { applyDepositPatch, POLL_MS, useStore, type DepositPatch, type MutationResult } from "@/lib/store";
import { bonusOn } from "@/lib/bonus-math";
import { restoreDrafts } from "@/lib/sheet-rows";
import {
  FULL_EVERY_BEATS,
  MAX_SEARCH_ROWS,
  useSheetRows,
} from "@/lib/use-sheet-rows";
import { canActOnClaim } from "@/lib/claims";
import { formatClock, formatRelative, formatRM } from "@/lib/format";
import { byBankOrder } from "@/lib/bank-order";
import {
  FORFEIT_PAID_FROM,
  isForfeit,
  POINTS_ONLY_BANK,
} from "@/lib/points-adjustment";
import {
  matchesAction,
  actionLabel,
  sheetTabStep,
  type CrmAction,
} from "@/lib/shortcut-keys";
import { usePlayerProfile } from "@/components/player-name-link";
import {
  SheetGrid,
  type DraftStatus,
  type SheetColumn,
  type SheetRow,
  type SheetSuggestion,
} from "@/components/sheet/sheet-grid";
import { CompanyInfoPanel } from "@/components/sheet/company-info-panel";
import { SalarySheet } from "@/components/staff-pay/salary-sheet";
import { PenaltySheet, type PenaltyPrefill } from "@/components/staff-pay/penalty-sheet";
import { LeaveSheet } from "@/components/staff-pay/leave-sheet";
import { CreatePlayerModal } from "@/components/create-player-modal";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { toast } from "sonner";
import {
  ConfirmActionDialog,
  type SummaryRow,
} from "@/components/confirm-action-dialog";
import {
  Ban,
  CheckCircle2,
  CircleAlert,
  HandCoins,
  Loader2,
  Play,
  Radar,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Trash2,
  Undo2,
  User,
  UserCheck,
  UserPlus,
  UserMinus,
  X,
} from "lucide-react";
import { cn } from "@/lib/utils";
import {
  BONUS_PERIOD_LABELS,
  BONUS_TYPE_LABELS,
  EXPENSE_CATEGORIES,
  EXPENSE_CATEGORY_LABEL,
  NEW_EXPENSE_CATEGORIES,
  SALARY_MOVED,
  OPEN_BOT_COMMAND_STATUSES,
  type BankCashOut,
  type BonusOption,
  type BotCommand,
  type Deposit,
  type Claim,
  type Expense,
  type GameTransfer,
  type Player,
  type Withdrawal,
} from "@/lib/types";
import type { RebateLiveStatus, RebatePayoutLedgerRow } from "@/lib/rebates";
import { byInstant, inRange } from "@/lib/date-range";
import { DateRangeControl, useDateRange } from "@/components/date-range-control";
import {
  dropStaleMembers,
  fillFromLogin,
  loginsToLookUp,
  matchRow,
} from "@/lib/member-by-login";
import { currentGameAccount, linkGameAccount } from "@/lib/game-account-order";

/** Ids, per sheet, of the rows a live staff penalty names. */
type StaffErrorFlags = { deposit: Set<number>; withdrawal: Set<number>; free_credit: Set<number> };

type TabKey =
  | "deposit"
  | "withdrawal"
  | "freecredit"
  | "transfer"
  | "leaderwithdrawal"
  | "rebate"
  | "leadertransfer"
  | "expense"
  | "claim";

/**
 * Column order per sheet, in workflow order: who handles it, then everything
 * CS fills in for a new row (grouped so a Tab-run walks straight through
 * them), then what the CRM derives — status, when it happened, remarks.
 * Every column index in this file comes from here, so reordering a sheet is
 * a one-line change.
 */
const COLUMN_KEYS = {
  deposit: [
    "id", "assign", "member", "product", "username", "amount", "bonuspct", "bonus",
    "total", "bank", "mode", "status", "date", "time", "remark", "bankdesc",
  ],
  withdrawal: [
    "id", "assign", "member", "product", "username", "amount", "bank", "account",
    "holder", "paidfrom", "mode", "status", "date", "time", "remark2",
  ],
  freecredit: [
    "id", "assign", "member", "product", "username", "amount", "mode", "remark",
    "status", "date", "time",
  ],
  transfer: [
    "id", "assign", "member", "from", "username", "to", "to_username", "amount",
    "mode", "status", "date", "time", "note",
  ],
  expense: ["id", "assign", "date", "category", "description", "amount", "company", "paidfrom", "notes"],
  // Cash a leader took out of a company bank account (see Bank Accounts).
  leaderwithdrawal: ["id", "assign", "date", "time", "account", "amount", "takenby", "notes", "status"],
  // Generated rebate payouts, every plan together — read-only, paid from here.
  rebate: [
    "id", "plan", "window", "member", "name", "product", "username", "deposits",
    "withdrawals", "loss", "pct", "amount", "status", "paidby", "paidat",
  ],
  // Settlements between leaders (super-admin only).
  leadertransfer: [
    "id", "assign", "date", "time", "from", "fromcasino", "fromaccount", "to", "tocasino", "toaccount",
    "amount", "note",
  ],
  // Money someone paid out of their own pocket that the company owes back.
  claim: ["id", "assign", "date", "claimant", "company", "amount", "reason", "paidinto", "status", "notes"],
} as const satisfies Record<TabKey, readonly string[]>;

type ColKey<T extends TabKey> = (typeof COLUMN_KEYS)[T][number];

/** Column index by key, per sheet: `COL.deposit.amount`. */
const COL = Object.fromEntries(
  (Object.keys(COLUMN_KEYS) as TabKey[]).map((tab) => [
    tab,
    Object.fromEntries(COLUMN_KEYS[tab].map((k, i) => [k, i])),
  ]),
) as { [T in TabKey]: Record<ColKey<T>, number> };

/** Cells in a sheet's column order from a record keyed by column. */
function toCells<T extends TabKey>(tab: T, rec: Partial<Record<ColKey<T>, string>>): string[] {
  return (COLUMN_KEYS[tab] as readonly ColKey<T>[]).map((k) => rec[k] ?? "");
}

/**
 * The Mode cell, both ways.
 *
 * One axis: was the work done by hand in the back-office, or by the agent?
 * Blank on entry means manual, matching every server default while the desk
 * runs everything itself. Blank on a saved row means the row predates the
 * column and nobody recorded which it was — an honest gap rather than a
 * guessed "Manual".
 */
function parseMode(
  cell: string | undefined,
): { ok: true; skip_bot: boolean } | { ok: false; error: string } {
  const m = (cell ?? "").trim().toLowerCase();
  if (!m || ["manual", "cs", "hand"].includes(m)) return { ok: true, skip_bot: true };
  if (["auto", "bot", "agent"].includes(m)) return { ok: true, skip_bot: false };
  return {
    ok: false,
    error: `Mode must be "manual" or "auto", not "${(cell ?? "").trim()}"`,
  };
}

function modeCell(skipBot: boolean | null | undefined): string {
  return skipBot == null ? "" : skipBot ? "Manual" : "Auto";
}

/**
 * Per tab, each (login cell, game cell) pair — the login is one of the
 * player's accounts under that game. A transfer has two: the account the
 * money leaves and the one it lands in.
 */
const LOGIN_PAIRS: Record<TabKey, Array<{ userCol: number; gameCol: number }>> = {
  deposit: [{ userCol: COL.deposit.username, gameCol: COL.deposit.product }],
  withdrawal: [{ userCol: COL.withdrawal.username, gameCol: COL.withdrawal.product }],
  freecredit: [{ userCol: COL.freecredit.username, gameCol: COL.freecredit.product }],
  transfer: [
    { userCol: COL.transfer.username, gameCol: COL.transfer.from },
    { userCol: COL.transfer.to_username, gameCol: COL.transfer.to },
  ],
  leaderwithdrawal: [],
  rebate: [],
  leadertransfer: [],
  expense: [],
  claim: [],
};

/** One leader-to-leader settlement, as GET /api/leader-transfers returns it. */
type LeaderTransferRow = {
  transfer_id: number;
  from_leader_user_id: number;
  to_leader_user_id: number;
  amount: number;
  /** Where the money came from / went: an account, cash, or unrecorded. */
  from_account_id: number | null;
  to_account_id: number | null;
  from_cash: boolean;
  to_cash: boolean;
  from_bank_transfer?: boolean;
  to_bank_transfer?: boolean;
  /** The casino each end is for; null on rows keyed before it was asked. */
  from_company_entity_id?: number | null;
  to_company_entity_id?: number | null;
  note: string | null;
  created_by_user_id: number;
  created_at: string;
};

const REBATE_STATUS_LABEL: Record<RebateLiveStatus, string> = {
  pending: "Pending",
  queued: "Queued",
  processing: "Crediting",
  credited: "Credited",
  failed: "Failed",
  skipped: "Skipped",
};

/** "HH:MM" (or "H:MM") → hours and minutes, or null when it isn't one. */
function parseSheetTime(raw: string): [number, number] | null {
  const m = raw.trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (h > 23 || mi > 59) return null;
  return [h, mi];
}

/** What one company may still give away this month; null = uncapped. */
type FreeCreditAllowance = {
  company_entity_id: number;
  month: string;
  deposits: number;
  issued: number;
  allowance: number | null;
  left: number | null;
};

/** One Free Credit ledger row, as GET /api/free-credits returns it. */
type FreeCredit = {
  transaction_id: number;
  created_at: string;
  player_id: number | null;
  entity_id: number | null;
  game_name: string | null;
  amount: number;
  user_id: number | null;
  reason: string | null;
  source: string;
  game_transfer_id: number | null;
  /** The agent gave up on it: shown as Failed, counted nowhere. */
  failed?: boolean;
};

/** Sentinel for the member list's "New player" command row. */
const NEW_PLAYER = "__new_player__";
/** Sentinel for the login list's "Add game account" command row. */
const ADD_GAME_ACCOUNT = "__add_game_account__";
/** The sheets that name a member, and so can create one. */
const MEMBER_TABS = new Set<TabKey>(["deposit", "withdrawal", "freecredit", "transfer"]);

const MIN_BLANK_ROWS = 8;

function sheetDate(iso: string): string {
  const d = new Date(iso);
  return `${d.getDate()}/${d.getMonth() + 1}/${d.getFullYear()}`;
}

/** Today, the workbook's way — what a fresh entry row's Date cell shows. */
function todaySheetDate(): string {
  const d = new Date();
  return `${d.getDate()}/${d.getMonth() + 1}/${d.getFullYear()}`;
}

function fmtAmount(n: number): string {
  return n.toLocaleString("en-MY", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function parseAmount(raw: string): number | null {
  const cleaned = raw.replace(/[,\s]|RM/gi, "");
  if (!cleaned) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

/**
 * The workbook writes bonus rates as fractions (0.15); the CRM stores percent
 * (15). Accept both, plus "15%" — anything under 1 is read as a fraction so a
 * pasted sheet column lands right without re-typing.
 */
function parseBonusPct(raw: string): number | null {
  const cleaned = raw.replace(/[%\s]/g, "");
  // "—"/"-" is the blank-bonus display; read it back as no bonus.
  if (!cleaned || cleaned === "—" || cleaned === "-") return 0;
  const n = Number(cleaned);
  if (!Number.isFinite(n) || n < 0) return null;
  return n < 1 ? n * 100 : n;
}

/** "31/8/2026" (the workbook's style) or "2026-08-31" → "YYYY-MM-DD". */
function parseSheetDate(raw: string): string | null {
  const s = raw.trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/);
  if (!m) return null;
  const [, dd, mm, yyyy] = m;
  const day = Number(dd);
  const month = Number(mm);
  if (day < 1 || day > 31 || month < 1 || month > 12) return null;
  return `${yyyy}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

const DEPOSIT_STATUS_LABEL: Record<Deposit["status"], string> = {
  pending_match: "Awaiting match",
  matched: "Matched",
  pending: "Pending",
  approved: "Approved",
  processing: "Processing",
  completed: "Completed",
  failed: "Failed",
};

const WITHDRAWAL_STATUS_LABEL: Record<Withdrawal["status"], string> = {
  requested: "Requested",
  credits_pulled: "Credits pulled",
  paid: "Paid",
  failed: "Failed",
};

const TRANSFER_STATUS_LABEL: Record<GameTransfer["status"], string> = {
  pending: "Initializing",
  solving: "Solving",
  processing: "Processing",
  completed: "Completed",
  failed: "Failed",
};

function depositTone(s: Deposit["status"]): SheetRow["tone"] {
  if (s === "completed") return "success";
  if (s === "failed") return "danger";
  if (s === "pending" || s === "pending_match" || s === "matched") return "warning";
  return "default";
}

function withdrawalTone(s: Withdrawal["status"]): SheetRow["tone"] {
  if (s === "paid") return "success";
  if (s === "failed") return "danger";
  if (s === "requested") return "warning";
  return "default";
}

function transferTone(s: GameTransfer["status"]): SheetRow["tone"] {
  if (s === "completed") return "success";
  if (s === "failed") return "danger";
  if (s === "pending" || s === "solving") return "warning";
  return "default";
}

function rowKey(r: unknown): unknown {
  const o = r as Record<string, unknown>;
  return o.deposit_id ?? o.withdrawal_id ?? r;
}

function gameUsername(p: Player | undefined, game: string | null | undefined): string {
  if (!p?.game_accounts?.length) return "";
  if (game) {
    const exact = p.game_accounts.find(
      (g) => g.game_name.toLowerCase() === game.toLowerCase(),
    );
    if (exact) return exact.game_username;
  }
  return p.game_accounts[0]?.game_username ?? "";
}

async function post(
  path: string,
  body: unknown,
): Promise<{ ok: boolean; error?: string; warning?: string }> {
  try {
    const res = await fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const d = (await res.json().catch(() => null)) as
      | { error?: string; warning?: string }
      | null;
    if (!res.ok) {
      return { ok: false, error: d?.error ?? `Request failed (${res.status})` };
    }
    // Saved, but it couldn't finish — a manual deposit whose kiosk float was
    // short stops at "processing". Worth saying out loud: the row is there,
    // the top-up is not.
    return { ok: true, ...(d?.warning ? { warning: d.warning } : {}) };
  } catch {
    return { ok: false, error: "Network error" };
  }
}

/**
 * Cells a fresh entry row starts with already filled: Date is today (a row
 * typed now happened now — the server stamps the real time at save; a
 * bot-sourced row shows its own date and time once committed), and "Assign
 * to me" is yes, since the CS typing the row is normally the one working it.
 */
function autoCells(tab: TabKey): Array<[number, string]> {
  const col = COL[tab] as Record<string, number | undefined>;
  const out: Array<[number, string]> = [];
  if (col.date !== undefined) out.push([col.date, todaySheetDate()]);
  if (col.assign !== undefined) out.push([col.assign, "yes"]);
  return out;
}

function blankRow(tab: TabKey): string[] {
  const row = Array<string>(COLUMN_KEYS[tab].length).fill("");
  for (const [i, v] of autoCells(tab)) row[i] = v;
  return row;
}

/**
 * "Blank" for an entry row means nothing typed — the auto-filled cells don't
 * count, or every padding row would read as a half-entered one.
 */
function isBlankDraft(tab: TabKey, d: string[]): boolean {
  const auto = new Set(autoCells(tab).map(([i]) => i));
  return d.every((v, i) => auto.has(i) || !v.trim());
}

/** The "Assign to me" cell: yes/no (and the usual spellings), blank = no. */
function parseAssign(raw: string): boolean | null {
  const v = raw.trim().toLowerCase();
  if (!v || ["no", "n", "false", "0", "-", "—"].includes(v)) return false;
  if (["yes", "y", "true", "1", "me"].includes(v)) return true;
  return null;
}

/** Keep the entry area padded with blank rows so there is always room to type. */
function padDrafts(drafts: string[][], tab: TabKey): string[][] {
  const nCols = COLUMN_KEYS[tab].length;
  const next = drafts.filter((d) => d.length === nCols || d.some((v) => v));
  let trailing = 0;
  for (let i = next.length - 1; i >= 0 && isBlankDraft(tab, next[i]); i--) trailing++;
  const want = Math.max(MIN_BLANK_ROWS - next.length, 3 - trailing);
  for (let i = 0; i < want; i++) next.push(blankRow(tab));
  return next;
}

/**
 * Deposit drafts derive two cells: Bonus (amount x bonus %) and Total (what
 * actually reaches the player's game — amount plus whatever bonus there is).
 *
 * Recomputed on every draft change so both track their inputs and clear when
 * the amount goes. Total shows as soon as an amount is typed, with or without
 * a bonus, because a deposit with no bonus still has a total and CS should not
 * have to know which case they are in.
 *
 * (For a rebate plan the true basis is the period loss, not the deposit — the
 * server computes the real figure at save; these cells are the entry-time view.)
 */
function computeDepositDerived(drafts: string[][]): string[][] {
  const c = COL.deposit;
  return drafts.map((row) => {
    const amt = parseAmount(row[c.amount] ?? "");
    const pct = parseBonusPct(row[c.bonuspct] ?? "");
    const bonusValue = amt && pct ? bonusOn(amt, pct) : 0;
    const bonus = amt && pct ? fmtAmount(bonusValue) : "";
    const total = amt ? fmtAmount(amt + bonusValue) : "";
    if ((row[c.bonus] ?? "") === bonus && (row[c.total] ?? "") === total) return row;
    const out = [...row];
    out[c.bonus] = bonus;
    out[c.total] = total;
    return out;
  });
}

/** Cmd on macOS, Ctrl everywhere else — both for matching and for the chips. */
const IS_MAC =
  typeof navigator !== "undefined" && /mac/i.test(navigator.platform);
const MOD_LABEL = IS_MAC ? "\u2318" : "Ctrl+";
/**
 * Delete rides Shift as well — Shift+Ctrl+D on Windows, \u21e7\u2318D on a Mac.
 *
 * It is the one action here that destroys a row rather than advancing it, and
 * plain ⌘D is a browser bookmark reflex. The extra modifier means nobody wipes
 * a shift's entries reaching for something else.
 */
const DEL_LABEL = IS_MAC ? "\u21e7\u2318" : "Shift+Ctrl+";

/** Shortcut chip shown inside action buttons. `light` for solid backgrounds. */
/** The Crawl banks tooltip — what the last crawl did, in one line. */
function crawlHint(cmd: BotCommand | null): string {
  if (!cmd) {
    return "Re-read the banks now instead of waiting for the agent's next sweep";
  }
  const when = formatRelative(cmd.completed_at ?? cmd.created_at);
  switch (cmd.status) {
    case "pending":
      return `Queued ${when} — waiting for an agent to pick it up`;
    case "running":
      return `Crawling since ${when}${cmd.bot_id ? ` · ${cmd.bot_id}` : ""}`;
    case "completed": {
      const found = Number(cmd.result?.deposits_created ?? NaN);
      const seen = Number(cmd.result?.transactions_found ?? NaN);
      const detail = Number.isFinite(found)
        ? found === 1
          ? "1 new deposit"
          : `${found} new deposits`
        : Number.isFinite(seen)
          ? `${seen} transactions read`
          : "nothing reported";
      return `Last crawl finished ${when} — ${detail}`;
    }
    case "failed":
      return `Last crawl failed ${when}${cmd.error ? ` — ${cmd.error}` : ""}`;
    case "expired":
      return `Last crawl expired ${when} — no agent picked it up`;
  }
}

function Kbd({ k, light }: { k: string; light?: boolean }) {
  return (
    <kbd
      className={
        light
          ? "ml-0.5 rounded border border-white/40 bg-white/20 px-1 text-[10px] font-semibold text-white"
          : "ml-0.5 rounded border border-border bg-muted px-1 text-[10px] font-semibold text-muted-foreground"
      }
    >
      {k}
    </kbd>
  );
}

/** A row action's chip, from ACTION_KEYS — nothing if the action has no key. */
function ActionKbd({ action, light }: { action: CrmAction; light?: boolean }) {
  const k = actionLabel(action);
  return k ? <Kbd k={k} light={light} /> : null;
}

/** Either end of a leader settlement when no bank account was involved. */
const CASH = "Cash";
/** A leader-settlement end paid by bank, but not from/into one of our accounts. */
const BANK_TRANSFER = "Bank Transfer";

/** How a leader's own cash is written in the Expense sheet: "Leader One cash". */
const CASH_SUFFIX = "cash";

/** Stable empty map, so the alias memo below doesn't re-run every render. */
const EMPTY_ALIASES: Record<string, string> = {};
/** Likewise for the bonus rates, which are read straight out of settings. */
const EMPTY_RATES: number[] = [];

/**
 * How one of our accounts reads in a Bank / Paid From cell: its label and its
 * number, "MBB 2-ENT · Maybank 562076551494". Two casinos can share a label;
 * the number is what keeps CS from picking — or the sheet from resolving — the
 * other casino's account.
 */
function accountCell(a: { label?: string | null; bank_name: string; account_number: string }) {
  const num = `${a.bank_name} ${a.account_number}`;
  return a.label?.trim() ? `${a.label.trim()} · ${num}` : num;
}

export default function TransactionsPage() {
  const deposits = useStore((s) => s.deposits);
  const withdrawals = useStore((s) => s.withdrawals);
  const gameTransfers = useStore((s) => s.gameTransfers);
  const expenses = useStore((s) => s.expenses);
  const claims = useStore((s) => s.claims);
  const setClaimStatus = useStore((s) => s.setClaimStatus);
  const deleteClaim = useStore((s) => s.deleteClaim);
  const players = useStore((s) => s.players);
  const hydrated = useStore((s) => s.hydrated);
  const me = useStore((s) => s.me);
  const { openPlayer } = usePlayerProfile();
  const companyInScope = useStore((s) => s.companyInScope);
  const botCommands = useStore((s) => s.botCommands);
  const requestBankCrawl = useStore((s) => s.requestBankCrawl);
  const selectedCompanyId = useStore((s) => s.selectedCompanyId);
  const selectedLeaderId = useStore((s) => s.selectedLeaderId);
  const refresh = useStore((s) => s.refresh);
  const setAssignment = useStore((s) => s.setAssignment);
  const updateDeposit = useStore((s) => s.updateDepositDraft);
  const approveDeposit = useStore((s) => s.approveDeposit);
  const completeDeposit = useStore((s) => s.completeDeposit);
  const rejectDeposit = useStore((s) => s.rejectDeposit);
  const reprocessDeposit = useStore((s) => s.reprocessDeposit);
  const pullCreditsForWithdrawal = useStore((s) => s.pullCreditsForWithdrawal);
  const markWithdrawalPaid = useStore((s) => s.markWithdrawalPaid);
  const rejectWithdrawal = useStore((s) => s.rejectWithdrawal);
  const reprocessGameTransfer = useStore((s) => s.reprocessGameTransfer);
  const deleteExpense = useStore((s) => s.deleteExpense);
  const hydratePlayers = useStore((s) => s.hydratePlayers);
  const searchPlayers = useStore((s) => s.searchPlayers);
  const playersByCode = useStore((s) => s.playersByCode);
  const playersByLogin = useStore((s) => s.playersByLogin);
  const deleteDeposit = useStore((s) => s.deleteDeposit);
  const deleteWithdrawal = useStore((s) => s.deleteWithdrawal);
  const deleteFreeCredit = useStore((s) => s.deleteFreeCredit);
  const deleteGameTransfer = useStore((s) => s.deleteGameTransfer);
  const deleteCashOut = useStore((s) => s.deleteCashOut);
  const deleteLeaderTransfer = useStore((s) => s.deleteLeaderTransfer);
  const fetchBonusOptions = useStore((s) => s.fetchBonusOptions);
  const gamesFn = useStore((s) => s.games);
  const banksFn = useStore((s) => s.banks);
  const companiesFn = useStore((s) => s.companies);
  const userName = useStore((s) => s.userName);
  const bankAccounts = useStore((s) => s.bankAccounts);
  // The leader-transfer ends offer these: for a CS desk, every account in its
  // company, not just its casino (see /api/state).
  const transferAccounts = useStore((s) => s.transferAccounts);
  const entities = useStore((s) => s.entities);
  const users = useStore((s) => s.users);
  const entityName = useStore((s) => s.entityName);
  const reverseBankCashOut = useStore((s) => s.reverseBankCashOut);
  const bonusPlans = useStore((s) => s.bonusPlans);

  const games = gamesFn();
  const banks = banksFn();
  const gameAliases = useStore((s) => s.settings.game_aliases) ?? EMPTY_ALIASES;
  const houseRates = useStore((s) => s.settings.bonus_options) ?? EMPTY_RATES;
  const companies = companiesFn();
  const isViewer = me?.role === "viewer";
  const isAdmin = me?.role === "super_admin";

  // The Free Credit ledger lives outside /api/state — fetched here and
  // re-fetched alongside every store refresh this page triggers.
  const [freeCredits, setFreeCredits] = useState<FreeCredit[]>([]);
  const loadFreeCredits = useCallback(async () => {
    try {
      const res = await fetch("/api/free-credits");
      if (!res.ok) return;
      const data = (await res.json()) as { free_credits?: FreeCredit[] };
      setFreeCredits(data.free_credits ?? []);
    } catch {
      // Poll/refresh will retry; the tab just shows what it last had.
    }
  }, []);
  // Headroom left under the monthly free-credit cap, per company. Same
  // arithmetic the save enforces, so the sheet can't promise room that the
  // save then refuses.
  const [fcAllowance, setFcAllowance] = useState<FreeCreditAllowance[]>([]);
  const [fcCapPct, setFcCapPct] = useState(0);
  const loadAllowance = useCallback(async () => {
    try {
      const res = await fetch("/api/free-credits/allowance");
      if (!res.ok) return;
      const data = (await res.json()) as { allowances?: FreeCreditAllowance[]; pct?: number };
      setFcAllowance(data.allowances ?? []);
      setFcCapPct(data.pct ?? 0);
    } catch {
      // transient — the pill just keeps its last figure
    }
  }, []);
  // Leader cash-outs, rebate payouts and leader settlements live outside
  // /api/state too — same treatment.
  const [cashOuts, setCashOuts] = useState<BankCashOut[]>([]);
  const loadCashOuts = useCallback(async () => {
    try {
      const res = await fetch("/api/bank-accounts/cash-outs");
      if (!res.ok) return;
      const data = (await res.json()) as { cash_outs?: BankCashOut[] };
      setCashOuts(data.cash_outs ?? []);
    } catch {
      // transient — next refresh retries
    }
  }, []);
  const [rebatePayouts, setRebatePayouts] = useState<RebatePayoutLedgerRow[]>([]);
  const loadRebatePayouts = useCallback(async () => {
    try {
      const res = await fetch("/api/rebates/payouts");
      if (!res.ok) return;
      const data = (await res.json()) as { payouts?: RebatePayoutLedgerRow[] };
      setRebatePayouts(data.payouts ?? []);
    } catch {
      // transient
    }
  }, []);
  const [leaderTransfers, setLeaderTransfers] = useState<LeaderTransferRow[]>([]);
  // Open to every role now; the route scopes the ledger to the caller's house.
  const loadLeaderTransfers = useCallback(async () => {
    try {
      const res = await fetch("/api/leader-transfers");
      if (!res.ok) return;
      const data = (await res.json()) as { leader_transfers?: LeaderTransferRow[] };
      setLeaderTransfers(data.leader_transfers ?? []);
    } catch {
      // transient
    }
  }, []);
  const loadLedgers = useCallback(
    () =>
      Promise.all([
        loadFreeCredits(),
        loadAllowance(),
        loadCashOuts(),
        loadRebatePayouts(),
        loadLeaderTransfers(),
      ]),
    [loadFreeCredits, loadAllowance, loadCashOuts, loadRebatePayouts, loadLeaderTransfers],
  );
  useEffect(() => {
    // Fetch-on-mount; the setState happens after the await, not synchronously.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void loadLedgers();
  }, [loadLedgers]);

  const [tab, setTab] = useState<TabKey>("deposit");
  /**
   * Salary and Staff Penalty sit in the tab row but are their own sheets — no
   * typed entry rows, figures worked out rather than keyed — so they replace
   * the toolbar and grid below instead of joining TabKey.
   */
  const [staffTab, setStaffTab] = useState<"salary" | "penalty" | "leave" | null>(null);
  // "Staff error" on a Deposit / Free Credit row opens Staff Penalty naming it.
  const [penaltyPrefill, setPenaltyPrefill] = useState<PenaltyPrefill | null>(null);
  const [staffErrorFlags, setStaffErrorFlags] = useState<StaffErrorFlags | null>(null);
  const loadStaffErrorFlags = useCallback(async () => {
    try {
      const res = await fetch("/api/staff-penalties/flags");
      if (!res.ok) return;
      const d = (await res.json()) as { flags: Record<keyof StaffErrorFlags, number[]> };
      setStaffErrorFlags({
        deposit: new Set(d.flags.deposit),
        withdrawal: new Set(d.flags.withdrawal),
        free_credit: new Set(d.flags.free_credit),
      });
    } catch {
      // Only the yellow marking is lost; the sheets work without it.
    }
  }, []);
  // On load, and each time the desk comes back from the staff sheets (where
  // a penalty may just have been recorded or voided).
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (staffTab === null) void loadStaffErrorFlags();
  }, [staffTab, loadStaffErrorFlags]);
  // Date range over the sheet: a quick preset, or custom from/to days.
  const { preset, range, applyPreset, setRangeEdge } = useDateRange("this_month");
  /**
   * Deposits and withdrawals for the range on screen.
   *
   * /api/state sends a fixed slice — the newest 500 — because it is one payload
   * polled every minute by every open tab. At this house's volume that
   * reached back four days, so opening the month showed a fortnight of nothing
   * while the rows sat in the database. This asks for the period instead, and
   * carries the totals for the whole of it, not just the page.
   *
   * Falls back to the store's slice until the first response lands, so the
   * sheet is never empty while it loads.
   */
  /** A picked leader's casinos, for the server to narrow by; null when none is. */
  const leaderCasinoIds =
    selectedCompanyId === null && selectedLeaderId !== null
      ? companies
          .filter((c) => c.leader_entity_id === selectedLeaderId)
          .map((c) => c.company_id)
          .join(",")
      : null;
  const {
    rangeKey,
    rangeRows,
    patchRangeRow,
    loadRangeRows,
    reloadRows,
    loadOlderRows,
    olderFor,
    newestRowId,
  } = useSheetRows<TabKey>(range, selectedCompanyId, leaderCasinoIds);
  /**
   * Pull in the members on the rows we just drew.
   *
   * The roster no longer arrives with the state, so a sheet knows the player id
   * on each row but not the member's code, logins or payout accounts until they
   * are fetched. One request covers a whole page and already-known ids cost
   * nothing, so this can run whenever the rows change.
   */
  useEffect(() => {
    const ids = new Set<number>();
    const take = (v: unknown) => {
      const id = (v as { player_id?: number | null } | undefined)?.player_id;
      if (typeof id === "number") ids.add(id);
    };
    for (const sheet of Object.values(rangeRows)) for (const r of sheet?.rows ?? []) take(r);
    for (const d of deposits) take(d);
    for (const w of withdrawals) take(w);
    for (const t of gameTransfers) take(t);
    if (ids.size) void hydratePlayers([...ids]);
  }, [rangeRows, deposits, withdrawals, gameTransfers, hydratePlayers]);

  /** Rebates are generated on their own page, so they have no range to fetch. */
  const RANGE_SHEETS = useMemo<TabKey[]>(
    () => ["deposit", "withdrawal", "transfer", "freecredit", "leaderwithdrawal", "leadertransfer", "expense", "claim"],
    [],
  );
  useEffect(() => {
    if (!RANGE_SHEETS.includes(tab)) return;
    const abort = new AbortController();
    // Until a full load lands, every beat tries the full range again — a head
    // read has nothing on screen to lay itself over.
    let landed = false;
    let fullRunning = false;
    const full = () => {
      if (fullRunning) return;
      fullRunning = true;
      void loadRangeRows(tab, "full", abort.signal).then((ok) => {
        landed ||= ok;
        fullRunning = false;
      });
    };
    full();
    // The store polls /api/state each minute; these rows no longer come from it,
    // so they need their own heartbeat or a colleague's entry never shows up.
    // The newest rows every beat, everything loaded every few minutes.
    let beat = 0;
    const tick = () => {
      if (!landed) full();
      else void loadRangeRows(tab, "head", abort.signal);
    };
    const timer = setInterval(() => {
      beat++;
      if (beat % FULL_EVERY_BEATS === 0) full();
      else tick();
    }, POLL_MS);
    // Coming back to the tab reads at once, as the store does.
    const onVisible = () => {
      if (document.visibilityState === "visible") tick();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
      abort.abort();
    };
  }, [tab, loadRangeRows, RANGE_SHEETS]);

  /**
   * Whether the sheet on screen is still waiting for its rows — a new casino
   * or period picked. Claims are in
   * RANGE_SHEETS but not served by /api/worksheet/rows, so they never wait.
   */
  const shownRange = rangeRows[tab];
  const rowsLoading =
    RANGE_SHEETS.includes(tab) && tab !== "claim" && shownRange?.range !== rangeKey;
  /**
   * What each sheet draws: the range fetch once it lands, the store's slice
   * until then, so the sheet is never blank while it loads.
   */
  const inRangeOr = useCallback(
    <T,>(which: TabKey, fallback: T[]): T[] => {
      const rows = (rangeRows[which]?.rows as T[]) ?? fallback;
      // One line per saved row. A refresh that lands while a save is settling
      // could hand the same row back twice, and a row shown twice reads as a
      // row that needs keying again.
      const seen = new Set<unknown>();
      return rows.filter((r) => {
        const k = rowKey(r);
        if (typeof k !== "number") return true;
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      });
    },
    [rangeRows],
  );

  // Status pills — any number lit; none lit = every status.
  const [statusFilters, setStatusFilters] = useState<Set<string>>(() => new Set());
  const toggleStatus = useCallback((value: string) => {
    setStatusFilters((prev) => {
      const next = new Set(prev);
      if (next.has(value)) next.delete(value);
      else next.add(value);
      return next;
    });
  }, []);
  // Rebate sheet: which plans, which window.
  const [rebatePlanFilter, setRebatePlanFilter] = useState<Set<number>>(() => new Set());
  const [rebateWindowFilter, setRebateWindowFilter] = useState<string>("all");
  const [generatingRebate, setGeneratingRebate] = useState(false);
  const [search, setSearch] = useState("");
  /**
   * Older rows of this range that haven't been fetched, and whether the reader
   * is filtering — a search or a status pill reads the cells as drawn (names,
   * account labels), so it needs every row here before its answer is complete.
   */
  const olderCount =
    rowsLoading || !shownRange || shownRange.cursor === null
      ? 0
      : Math.max(1, shownRange.totals.rows - shownRange.rows.length);
  const narrowed = search.trim() !== "" || statusFilters.size > 0;
  const searchCapped =
    narrowed && olderCount > 0 && (shownRange?.rows.length ?? 0) >= MAX_SEARCH_ROWS;
  const loadingOlder = olderFor === `${tab}|${rangeKey}`;
  const rowsLoadingMore = !searchCapped && (loadingOlder || (narrowed && olderCount > 0));
  useEffect(() => {
    if (!narrowed || !olderCount || searchCapped || loadingOlder) return;
    // A moment's wait: a search typed and cleared shouldn't fetch a month.
    const t = setTimeout(() => void loadOlderRows(tab, true), 300);
    return () => clearTimeout(t);
  }, [narrowed, olderCount, searchCapped, loadingOlder, loadOlderRows, tab]);
  const onLoadOlder = useCallback(() => void loadOlderRows(tab, false), [loadOlderRows, tab]);
  const onLoadAll = useCallback(() => loadOlderRows(tab, true), [loadOlderRows, tab]);
  const [saving, setSaving] = useState(false);
  /**
   * The save lock itself. `saving` only takes effect on the next render, so
   * ⌘S pressed twice — or the button and the shortcut together — could start
   * a second save of the same drafts before the first had cleared them.
   */
  const savingRef = useRef(false);
  const [refreshing, setRefreshing] = useState(false);
  /**
   * Create-player, opened from the sheet.
   *
   * `cell` remembers which entry row asked, so the code the form mints lands
   * back in it and the half-typed row carries on. Null when the button in the
   * toolbar opened it, where there is no row waiting for an answer.
   */
  const [createOpen, setCreateOpen] = useState(false);
  const [createFor, setCreateFor] = useState<{ draftIndex: number; col: number } | null>(null);
  /** Letters of whatever was typed, used as the new member's code series. */
  const [createPrefix, setCreatePrefix] = useState("");

  const openCreatePlayer = useCallback(
    (at: { draftIndex: number; col: number } | null, typed = "") => {
      setCreateFor(at);
      setCreatePrefix(typed.toUpperCase().replace(/[^A-Z]/g, ""));
      setCreateOpen(true);
    },
    [],
  );
  const [crawlRequesting, setCrawlRequesting] = useState(false);
  // Committed rows currently selected in the grid — what the action bar acts on.
  const [selectedIds, setSelectedIds] = useState<(string | number)[]>([]);
  const [acting, setActing] = useState(false);
  const [confirming, setConfirming] = useState<{
    kind:
      | "reject-deposit"
      | "reject-withdrawal"
      | "delete-expense"
      | "delete-claim"
      | "settle-claim"
      | "reopen-claim"
      | "delete-deposit"
      | "delete-withdrawal"
      | "delete-freecredit"
      | "delete-transfer"
      | "delete-cashout"
      | "delete-leadertransfer"
      | "reverse-cashout"
      | "pay-rebate"
      | "pay-rebate-manual";
    ids: number[];
  } | null>(null);

  // A status from one tab means nothing on the next — reset on switch.
  const switchTab = useCallback((next: TabKey) => {
    setTab(next);
    setStaffTab(null);
    setPenaltyPrefill(null);
    setStatusFilters(new Set());
    setSelectedIds([]);
  }, [setTab, setStaffTab, setPenaltyPrefill]);

  // ---- columns (sheet order, workbook labels) ----

  // Typeahead for Member Code cells: every player in scope, code + name, so
  // CS can type a few letters of either and arrow-key the right one in.
  /**
   * Member codes, plus a way out when the member isn't one yet.
   *
   * CS meets new players mid-shift: the deposit is in the bank and the code
   * they were given isn't on file. Until now that meant leaving the sheet for
   * the Players page and coming back to retype the row. The last entry in the
   * list opens the same Create player form without losing the row, and the new
   * code drops into the cell that asked for it.
   */
  /**
   * The Member Code list is fetched, not filtered in the browser.
   *
   * Pokercity alone has 12,280 members; shipping them to filter locally is what
   * made the app crawl. `memberSuggestions` is now only what the cell shows
   * before the first reply — the members already on screen — plus the command
   * row, which is never fetched.
   */
  const memberSuggestions = useMemo<SheetSuggestion[]>(
    () => [
      ...players
        .filter((p) => companyInScope(p.company_entity_id))
        .slice(0, 25)
        .map((p) => ({ value: p.username, hint: p.full_name })),
      ...(isViewer
        ? []
        : [
            {
              value: NEW_PLAYER,
              title: "\u002B  New player",
              detail: "Not on file yet — create them without leaving the row",
              action: true,
            } satisfies SheetSuggestion,
          ]),
    ],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [players, selectedCompanyId, selectedLeaderId, isViewer],
  );

  /** Server-side search for any Member Code cell, on whichever sheet. */
  const memberQuery = useCallback(
    async (query: string): Promise<SheetSuggestion[]> => {
      const found = await searchPlayers(query, { companyId: selectedCompanyId, limit: 25 });
      return found.map((p) => ({
        value: p.username,
        hint: p.full_name === p.username ? "" : p.full_name,
      }));
    },
    [searchPlayers, selectedCompanyId],
  );

  const suggestionQuery = useCallback(
    (rowIndex: number, colIndex: number) => {
      const memberCol = (COL[tab] as Record<string, number | undefined>).member;
      return colIndex === memberCol ? memberQuery : undefined;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [tab, memberQuery],
  );

  const MODE_SUGGESTIONS = useMemo(
    () => [
      { value: "manual", hint: "CS does it in the back-office (default)" },
      { value: "auto", hint: "hand it to the agent" },
    ],
    [],
  );
  const ASSIGN_SUGGESTIONS = useMemo<SheetSuggestion[]>(
    () => [
      { value: "yes", hint: "claim it under my name on save" },
      { value: "no", hint: "leave it unassigned" },
    ],
    [],
  );
  // Bank accounts a cash-out can come from: "Bank number", company and balance
  // as the hint. Leaders by name, for who took the cash / who settles with whom.
  const ACCOUNT_SUGGESTIONS = useMemo<SheetSuggestion[]>(
    () =>
      bankAccounts
        .filter((a) => a.status === "active" && companyInScope(a.entity_id))
        // The workbook's order, so the list reads the same every time it opens.
        .sort(byBankOrder)
        .map((a) => ({
          value: `${a.bank_name} ${a.account_number}`,
          hint: `${entityName(a.entity_id)} · ${fmtAmount(a.current_balance)}`,
        })),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [bankAccounts, entityName, selectedCompanyId, selectedLeaderId],
  );
  /** What an expense came out of: one of our accounts, or a leader's cash. */
  const PAID_FROM_SUGGESTIONS = useMemo<SheetSuggestion[]>(
    () => [
      ...bankAccounts
        .filter((a) => a.status === "active")
        // The number rides along: RobinHood and BonusBear both have an
        // "MBB 2-ENT", and the label alone resolved to whichever came first.
        .map((a) => ({
          value: accountCell(a),
          hint: `${entityName(a.entity_id)} · ${fmtAmount(a.current_balance)}`,
        })),
      ...entities
        .filter((e) => e.entity_type === "leader" && e.status === "active")
        .map((e) => ({ value: `${e.name} ${CASH_SUFFIX}`, hint: "the leader's own cash" })),
    ],
    [bankAccounts, entities, entityName],
  );

  /** Either end of a leader settlement: one of our accounts, or cash. */
  const END_SUGGESTIONS = useMemo<SheetSuggestion[]>(
    () => [
      { value: CASH, hint: "changed hands as cash — no account involved" },
      { value: BANK_TRANSFER, hint: "paid by bank, not from/into one of our accounts" },
      ...transferAccounts
        .filter((a) => a.status === "active")
        .map((a) => ({
          value: a.label ?? `${a.bank_name} ${a.account_number}`,
          hint: `${a.entity_name ?? entityName(a.entity_id)} · ${fmtAmount(a.current_balance)}`,
        })),
    ],
    [transferAccounts, entityName],
  );
  /**
   * Our own bank accounts, for the cells that name one: which account took a
   * deposit, which one pays a withdrawal out.
   *
   * Not settings.banks — that is a catalogue of 25 bank *names*, which is what
   * the Bank cell used to offer. A name cannot be credited or debited; three
   * of this company's accounts are CIMB.
   */
  const OUR_ACCOUNTS = useMemo<SheetSuggestion[]>(
    () =>
      bankAccounts
        .filter((a) => a.status === "active" && companyInScope(a.entity_id))
        .map((a) => ({
          value: accountCell(a),
          hint: `${entityName(a.entity_id)} · ${fmtAmount(a.current_balance)}`,
        })),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [bankAccounts, companyInScope, entityName, selectedCompanyId, selectedLeaderId],
  );

  /**
   * The leaders themselves — people, not companies.
   *
   * A settlement is Tiong paying KC; a company is only where the money sits.
   * The hint names the company they hold so two people with similar names stay
   * apart.
   */
  const leaderMemberships = useStore((s) => s.leaderMemberships);
  // For a CS desk or a leader: every leader in the house, beyond their own company's.
  const transferLeaders = useStore((s) => s.transferLeaders);
  // The casinos each leader runs — the From / To Casino cells.
  const leaderCasinos = useStore((s) => s.leaderCasinos);
  const casinoNameById = useMemo(() => {
    const m = new Map<number, string>();
    for (const list of Object.values(leaderCasinos)) for (const c of list) m.set(c.id, c.name);
    return m;
  }, [leaderCasinos]);

  const LEADER_SUGGESTIONS = useMemo<SheetSuggestion[]>(
    () =>
      users
        .filter((u) => u.role === "company_leader" && u.status === "active")
        .map((u) => ({ value: u.full_name, hint: entityName(u.entity_id) })),
    [users, entityName],
  );
  /**
   * Clear Bank's Taken By: a leader person — which moves their cash on hand —
   * or a casino, for cash kept at a casino rather than in anyone's pocket.
   */
  const TAKEN_BY_SUGGESTIONS = useMemo<SheetSuggestion[]>(
    () => [
      ...LEADER_SUGGESTIONS.map((s) => ({ ...s, hint: `leader · ${s.hint}` })),
      ...companies.map((c) => ({ value: c.company_name, hint: "casino" })),
    ],
    [LEADER_SUGGESTIONS, companies],
  );
  /** A settlement can name any leader in the house — see transferLeaders. */
  const SETTLEMENT_LEADER_SUGGESTIONS = useMemo<SheetSuggestion[]>(() => {
    const own = new Set(LEADER_SUGGESTIONS.map((s) => s.value));
    return [
      ...LEADER_SUGGESTIONS,
      ...transferLeaders
        .filter((l) => l.status === "active" && !own.has(l.full_name))
        .map((l) => ({ value: l.full_name, hint: "another company — Cash or blank for their end" })),
    ];
  }, [LEADER_SUGGESTIONS, transferLeaders]);
  /**
   * The companies a leader holds — the one they sit on, plus any granted.
   * Used to offer only the accounts a settlement could legitimately come from.
   */
  const companiesOfLeader = useMemo(() => {
    const m = new Map<number, number[]>();
    for (const u of users) {
      if (u.role !== "company_leader") continue;
      m.set(u.user_id, [
        u.entity_id,
        ...leaderMemberships
          .filter((x) => x.user_id === u.user_id)
          .map((x) => x.leader_entity_id),
      ]);
    }
    for (const l of transferLeaders) {
      if (!m.has(l.user_id)) m.set(l.user_id, l.held_entity_ids);
    }
    return m;
  }, [users, leaderMemberships, transferLeaders]);

  /** Does this account hang off a company the leader holds, or a casino under one? */
  const heldByLeader = useCallback(
    (leaderId: number, a: (typeof transferAccounts)[number]) => {
      const held = companiesOfLeader.get(leaderId) ?? [];
      const parent =
        a.entity_parent_id ??
        entities.find((e) => e.entity_id === a.entity_id)?.parent_entity_id ??
        null;
      return held.includes(a.entity_id) || (parent !== null && held.includes(parent));
    },
    [companiesOfLeader, entities],
  );

  /** A typed leader name → their user id. */
  const leaderByName = useMemo(() => {
    const m = new Map<string, number>();
    for (const u of users) {
      if (u.role === "company_leader") m.set(u.full_name.trim().toLowerCase(), u.user_id);
    }
    for (const l of transferLeaders) {
      const key = l.full_name.trim().toLowerCase();
      if (!m.has(key)) m.set(key, l.user_id);
    }
    return m;
  }, [users, transferLeaders]);
  /**
   * A typed account → the account, preferring the right casino's.
   *
   * Every key can name several accounts: a CS desk sees every casino its
   * company runs, and two casinos may both label an account "MBB 1". Picking
   * whichever came last handed a Pokercity deposit Abdullah Club's Maybank, and
   * the server refused it as another company's. So `get` takes the casino the
   * row is for — the member's — and falls back to the casino selected in the
   * top bar, then to any.
   */
  const accountByLabel = useMemo(() => {
    const m = new Map<string, (typeof bankAccounts)[number][]>();
    const add = (key: string, a: (typeof bankAccounts)[number]) => {
      const list = m.get(key);
      if (list) list.push(a);
      else m.set(key, [a]);
    };
    for (const a of bankAccounts) {
      // The label first, because that is what every dropdown offers: the lists
      // show "AMBANK 2" and "CIMB · Moganah", and a map keyed only on
      // "<bank> <number>" rejected the very value it had just suggested.
      if (a.label?.trim()) add(a.label.trim().toLowerCase(), a);
      add(accountCell(a).toLowerCase(), a);
      add(`${a.bank_name} ${a.account_number}`.toLowerCase(), a);
      add(a.account_number.toLowerCase(), a);
    }
    return {
      get: (key: string, casinoId?: number | null) => {
        const list = m.get(key);
        if (!list?.length) return undefined;
        return (
          (casinoId != null ? list.find((a) => a.entity_id === casinoId) : undefined) ??
          list.find((a) => companyInScope(a.entity_id)) ??
          list[0]
        );
      },
    };
  }, [bankAccounts, companyInScope]);

  // Column definitions by key; COLUMN_KEYS decides the order they appear in.
  const columnsByTab = useMemo<Record<TabKey, SheetColumn[]>>(() => {
    type Def = Omit<SheetColumn, "key">;
    const member: Def = { label: "Member Code", width: 110, entry: true, required: true, options: memberSuggestions, placeholder: "member code" };
    const username: Def = { label: "Username", width: 130, entry: true, placeholder: "game login" };
    /**
     * Who did the work: CS in the back-office, or the agent. Entered as well
     * as shown, so the row that switches a job to the agent is the same cell
     * that reports which one ran it — everything defaults to manual while the
     * desk is running by hand.
     */
    const mode: Def = { label: "Mode", width: 84, entry: true, options: MODE_SUGGESTIONS, placeholder: "manual" };
    const date: Def = { label: "Date", width: 82, align: "center" };
    const time: Def = { label: "Time", width: 56, align: "center" };
    const status: Def = { label: "Status", width: 116 };
    // Yes = claim the row under my name when it saves. Saved rows show "Yes"
    // when it's mine, the colleague's name when it's theirs, blank if nobody's.
    const assign: Def = {
      label: "Assign to me",
      width: 110,
      entry: true,
      options: ASSIGN_SUGGESTIONS,
      placeholder: "yes / no",
    };
    // Every sheet opens with the row's own number — the Ref another sheet
    // (Staff Penalty) looks it up by. Saved rows only; never typed.
    const idCol: Def = { label: "ID", width: 76, align: "right" };
    const order = <T extends TabKey>(tab: T, defs: Record<Exclude<ColKey<T>, "id">, Def>): SheetColumn[] =>
      (COLUMN_KEYS[tab] as readonly ColKey<T>[]).map((key) => ({
        key,
        ...(key === "id" ? idCol : (defs as Record<string, Def>)[key]),
      }));
    return {
      deposit: order("deposit", {
        assign,
        member,
        product: { label: "Product", width: 110, entry: true, options: games, placeholder: "game" },
        username,
        amount: { label: "Amount", width: 100, align: "right", numeric: true, entry: true, required: true, placeholder: "100" },
        bonuspct: { label: "Bonus %", width: 76, align: "right", numeric: true, entry: true, placeholder: "10", dropdown: true },
        bonus: { label: "Bonus", width: 90, align: "right", numeric: true },
        // Derived from the two cells before it, on saved rows and while typing
        // alike. Never an entry cell: a total someone can type is a total that
        // can disagree with the figures it is made of.
        total: { label: "Total", width: 100, align: "right", numeric: true },
        // Blank = a points-only correction: the kiosk and the player's game
        // move, no bank does. The Remark then has to say which mistake it fixes.
        bank: {
          label: "Bank",
          width: 220,
          entry: true,
          options: [
            { value: POINTS_ONLY_BANK, hint: "no bank — points only; key the mistake in Remark" },
            ...OUR_ACCOUNTS,
          ],
          placeholder: "our account / blank = points only",
        },
        mode,
        status,
        date,
        time,
        remark: { label: "Remark", width: 200, entry: true, placeholder: "remark" },
        bankdesc: { label: "Bank Description", width: 260 },
      }),
      withdrawal: order("withdrawal", {
        assign,
        member,
        product: { label: "Product", width: 110, entry: true, required: true, options: games, placeholder: "game" },
        username,
        amount: { label: "Amount", width: 100, align: "right", numeric: true, entry: true, required: true, placeholder: "100 / ALL" },
        bank: { label: "Bank", width: 110, entry: true, options: banks, dropdown: true, placeholder: "bank" },
        account: { label: "Bank Account", width: 150, entry: true, dropdown: true, placeholder: "account no." },
        // Whose account the money is going to. Withdrawals don't store a
        // holder: it fills from the player's saved accounts, and a name typed
        // here is saved to them along with the withdrawal.
        holder: { label: "Account Holder", width: 160, entry: true, placeholder: "account holder" },
        // Which of OUR accounts the money leaves. The three columns before it
        // are the player's — where the payout goes — and none of them says
        // what to deduct, so a paid withdrawal moved no balance at all.
        // Or "Forfeit": the points go back to the kiosk and nobody is paid.
        paidfrom: {
          label: "Paid From",
          width: 220,
          entry: true,
          options: [
            { value: FORFEIT_PAID_FROM, hint: "take the points back — no payout, no bank" },
            ...OUR_ACCOUNTS,
          ],
          placeholder: "our account / Forfeit",
        },
        mode,
        status,
        date,
        time,
        remark2: { label: "Remark 2", width: 200, entry: true, placeholder: "remark" },
      }),
      freecredit: order("freecredit", {
        assign,
        member,
        product: { label: "Product", width: 110, entry: true, required: true, options: games, placeholder: "game" },
        username,
        amount: { label: "Amount", width: 100, align: "right", numeric: true, entry: true, required: true, placeholder: "50" },
        mode,
        remark: { label: "Remark", width: 220, entry: true, placeholder: "reason (optional)" },
        status,
        date,
        time,
      }),
      transfer: order("transfer", {
        assign,
        member,
        from: { label: "From Game", width: 110, entry: true, required: true, options: games, placeholder: "from game" },
        username: { label: "From Username", width: 130, entry: true, placeholder: "from login" },
        to: { label: "To Game", width: 110, entry: true, required: true, options: games, placeholder: "to game" },
        to_username: { label: "To Username", width: 130, entry: true, placeholder: "to login" },
        amount: { label: "Amount", width: 100, align: "right", numeric: true, entry: true, required: true, placeholder: "100 / ALL" },
        mode,
        status,
        date,
        time,
        note: { label: "Note", width: 240 },
      }),
      leaderwithdrawal: order("leaderwithdrawal", {
        assign,
        date: { label: "Date", width: 92, align: "center", entry: true, placeholder: "31/8/2026" },
        time: { label: "Time", width: 64, align: "center", entry: true, placeholder: "14:30" },
        account: { label: "Bank Account", width: 220, entry: true, required: true, options: ACCOUNT_SUGGESTIONS, placeholder: "bank account" },
        amount: { label: "Amount", width: 100, align: "right", numeric: true, entry: true, required: true, placeholder: "500" },
        takenby: { label: "Taken By", width: 160, entry: true, required: true, options: TAKEN_BY_SUGGESTIONS, placeholder: "leader or casino" },
        notes: { label: "Notes", width: 240, entry: true, placeholder: "receipt no. (optional)" },
        status: { label: "Status", width: 100 },
      }),
      rebate: order("rebate", {
        plan: { label: "Rebate Plan", width: 150 },
        window: { label: "Window", width: 150 },
        member: { label: "Member Code", width: 110 },
        name: { label: "Name", width: 160 },
        product: { label: "Product", width: 110 },
        username: { label: "Username", width: 130 },
        deposits: { label: "Deposits", width: 100, align: "right", numeric: true },
        withdrawals: { label: "Withdrawals", width: 100, align: "right", numeric: true },
        loss: { label: "Net Loss", width: 100, align: "right", numeric: true },
        pct: { label: "%", width: 56, align: "right" },
        amount: { label: "Rebate", width: 100, align: "right", numeric: true },
        status: { label: "Status", width: 100 },
        paidby: { label: "Paid By", width: 120 },
        paidat: { label: "Paid At", width: 130 },
      }),
      leadertransfer: order("leadertransfer", {
        assign,
        date,
        time,
        from: { label: "From Leader", width: 160, entry: true, required: true, options: SETTLEMENT_LEADER_SUGGESTIONS, placeholder: "from leader" },
        fromcasino: { label: "From Casino", width: 140, entry: true, placeholder: "which casino" },
        fromaccount: { label: "From Account", width: 190, entry: true, options: END_SUGGESTIONS, placeholder: "account / Cash / Bank Transfer" },
        to: { label: "To Leader", width: 160, entry: true, required: true, options: SETTLEMENT_LEADER_SUGGESTIONS, placeholder: "to leader" },
        tocasino: { label: "To Casino", width: 140, entry: true, placeholder: "which casino" },
        toaccount: { label: "To Account", width: 190, entry: true, options: END_SUGGESTIONS, placeholder: "account / Cash / Bank Transfer" },
        amount: { label: "Amount", width: 100, align: "right", numeric: true, entry: true, required: true, placeholder: "1000" },
        note: { label: "Note", width: 260, entry: true, placeholder: "what it settles (optional)" },
      }),
      expense: order("expense", {
        assign,
        date: { label: "Date", width: 92, align: "center", entry: true, required: true, placeholder: "31/8/2026" },
        category: { label: "Category", width: 130, entry: true, required: true, options: NEW_EXPENSE_CATEGORIES.map((c) => EXPENSE_CATEGORY_LABEL[c]), placeholder: "category" },
        description: { label: "Description", width: 260, entry: true, required: true, placeholder: "what it's for" },
        amount: { label: "Amount", width: 100, align: "right", numeric: true, entry: true, required: true, placeholder: "100" },
        // Key stays `company` — it is the column id the parser and the saved
        // rows use. The label is what the desk reads, and these are casinos.
        company: { label: "Casino", width: 150, entry: true, options: companies.map((c) => c.company_name), placeholder: "casino" },
        paidfrom: { label: "Paid From", width: 190, entry: true, options: PAID_FROM_SUGGESTIONS, placeholder: "bank account / company cash" },
        notes: { label: "Notes", width: 240, entry: true, placeholder: "notes (optional)" },
      }),
      claim: order("claim", {
        assign,
        date: { label: "Date", width: 92, align: "center", entry: true, required: true, placeholder: "31/8/2026" },
        claimant: { label: "Owed To", width: 150, entry: true, required: true, options: LEADER_SUGGESTIONS, placeholder: "who the company owes" },
        company: { label: "Owed By", width: 150, entry: true, required: true, options: companies.map((c) => c.company_name), placeholder: "which casino owes it" },
        amount: { label: "Amount", width: 100, align: "right", numeric: true, entry: true, required: true, placeholder: "1000" },
        reason: { label: "Reason", width: 260, entry: true, required: true, placeholder: "what the money was for" },
        paidinto: { label: "Paid Into", width: 170, entry: true, options: ACCOUNT_SUGGESTIONS, placeholder: "bank account (optional)" },
        // Set by settling, not typed: paying it back moves money, so it goes
        // through the action bar where the account can be named.
        status: { label: "Status", width: 110, align: "center" },
        notes: { label: "Notes", width: 240, entry: true, placeholder: "optional" },
      }),
    };
  }, [games, banks, companies, isAdmin, OUR_ACCOUNTS, memberSuggestions, MODE_SUGGESTIONS, ASSIGN_SUGGESTIONS, ACCOUNT_SUGGESTIONS, LEADER_SUGGESTIONS, TAKEN_BY_SUGGESTIONS, SETTLEMENT_LEADER_SUGGESTIONS, END_SUGGESTIONS, PAID_FROM_SUGGESTIONS]);

  const columns = columnsByTab[tab];

  // ---- drafts, one set per tab so switching loses nothing ----

  /** Commits the cell being typed, so ⌘S doesn't save the row without it. */
  const flushEdit = useRef<
    null | (() => { draftIndex: number; col: number; value: string } | null)
  >(null);

  const [draftsByTab, setDraftsByTab] = useState<Record<TabKey, string[][]>>(() => ({
    deposit: padDrafts([], "deposit"),
    withdrawal: padDrafts([], "withdrawal"),
    freecredit: padDrafts([], "freecredit"),
    transfer: padDrafts([], "transfer"),
    leaderwithdrawal: padDrafts([], "leaderwithdrawal"),
    rebate: padDrafts([], "rebate"),
    leadertransfer: padDrafts([], "leadertransfer"),
    expense: padDrafts([], "expense"),
    claim: padDrafts([], "claim"),
  }));
  // Server rejections from the last save, keyed by the draft row's identity.
  const [commitErrors, setCommitErrors] = useState<Map<string, string>>(new Map());

  const drafts = draftsByTab[tab];
  /** The entry rows as last drawn, for a save that has been waiting on the network. */
  const draftsRef = useRef(draftsByTab);
  useLayoutEffect(() => {
    draftsRef.current = draftsByTab;
  }, [draftsByTab]);
  /** Entry rows under the grid's selection, by index. */
  const selectedDraftsRef = useRef<number[]>([]);
  /** The entry row being typed in, if any. */
  const editingDraftRef = useRef<number | null>(null);
  const onSelectedDraftsChange = useCallback((indices: number[]) => {
    selectedDraftsRef.current = indices;
  }, []);

  // ---- lookups ----

  const playerByCode = useMemo(() => {
    // Casinos reuse codes, and the cache holds whoever was looked at. Members
    // of the casino on screen go in last, so theirs is the one a code means.
    const m = new Map<string, Player>();
    for (const inScope of [false, true]) {
      for (const p of players) {
        if (companyInScope(p.company_entity_id) === inScope) {
          m.set(p.username.trim().toLowerCase(), p);
        }
      }
    }
    return m;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [players, companyInScope, selectedCompanyId, selectedLeaderId]);

  /**
   * Product name → catalogue name, including the operator's own spellings.
   *
   * Aliases are folded in after the catalogue, so a real game can never be
   * shadowed by an alias pointing somewhere else, and an alias whose target
   * has been removed from the catalogue is ignored rather than writing a name
   * nothing else knows.
   */
  const gameByName = useMemo(() => {
    const m = new Map<string, string>();
    for (const g of games) m.set(g.toLowerCase(), g);
    for (const [alias, target] of Object.entries(gameAliases)) {
      const key = alias.trim().toLowerCase();
      if (!key || m.has(key)) continue;
      const canonical = games.find((g) => g.toLowerCase() === target.toLowerCase());
      if (canonical) m.set(key, canonical);
    }
    return m;
  }, [games, gameAliases]);

  const companyByName = useMemo(() => {
    const m = new Map<string, number>();
    for (const c of companies) m.set(c.company_name.trim().toLowerCase(), c.company_id);
    return m;
  }, [companies]);

  const companyNameById = useMemo(() => {
    const m = new Map<number, string>();
    for (const c of companies) m.set(c.company_id, c.company_name);
    return m;
  }, [companies]);

  const playerById = useMemo(() => {
    const m = new Map<number, Player>();
    for (const p of players) m.set(p.player_id, p);
    return m;
  }, [players]);

  /**
   * Every deposit the sheet can show, by id: the range fetch, with the store's
   * copy on top. The sheet draws the range, but the store only holds the
   * newest 500 — looking rows up there alone left anything older uneditable,
   * and the store is where an edit or a claim lands first.
   */
  const depositById = useMemo(() => {
    const m = new Map<number, Deposit>();
    for (const d of (rangeRows.deposit?.rows ?? []) as Deposit[]) m.set(d.deposit_id, d);
    for (const d of deposits) m.set(d.deposit_id, d);
    return m;
  }, [deposits, rangeRows.deposit]);
  const withdrawalById = useMemo(() => {
    const m = new Map<number, Withdrawal>();
    for (const w of (rangeRows.withdrawal?.rows ?? []) as Withdrawal[]) m.set(w.withdrawal_id, w);
    for (const w of withdrawals) m.set(w.withdrawal_id, w);
    return m;
  }, [withdrawals, rangeRows.withdrawal]);

  /**
   * The player's saved bank account a payout is going to.
   *
   * A withdrawal stores only a bank name and an account number, so the holder
   * — the name CS checks against before releasing money — has to be matched
   * back off the player. The account number identifies it; the bank name is
   * the fallback for rows entered before the number was recorded.
   */
  /** One of our accounts by id, for showing which one a saved row used. */
  /**
   * The game a typed login belongs to, for this member. A login that is theirs
   * on the row's current game keeps it; one that is theirs on exactly one other
   * game moves the row there, so changing Username alone can switch Mega888 to
   * 918Kiss. Otherwise null — the server says what's wrong with it.
   */
  const gameOfLogin = useCallback(
    (playerId: number | null | undefined, login: string, current: string | null | undefined) => {
      const v = login.trim().toLowerCase();
      if (!v || playerId == null) return null;
      const games = (playerById.get(playerId)?.game_accounts ?? [])
        .filter((a) => (a.game_username ?? "").trim().toLowerCase() === v)
        .map((a) => a.game_name);
      if (current && games.some((g) => g.toLowerCase() === current.toLowerCase())) return current;
      return new Set(games.map((g) => g.toLowerCase())).size === 1 ? games[0] : null;
    },
    [playerById],
  );

  const ourAccountById = useCallback(
    (accountId?: number | null) =>
      accountId == null
        ? undefined
        : bankAccounts.find((a) => a.account_id === accountId),
    [bankAccounts],
  );

  const payoutAccountOf = useCallback(
    (player: Player | undefined, bankName?: string | null, accountNumber?: string | null) => {
      const accounts = player?.bank_accounts ?? [];
      const num = accountNumber?.trim();
      const bank = bankName?.trim().toLowerCase();
      return (
        (num ? accounts.find((b) => b.account_number.trim() === num) : undefined) ??
        (bank ? accounts.find((b) => b.bank_name.trim().toLowerCase() === bank) : undefined)
      );
    },
    [],
  );

  /**
   * When a row's Member Code changes and resolves, pre-fill the rest of the
   * row from the player record — their last added game and its username, their
   * saved bank for a payout, their name. Only empty cells are filled, so a
   * typed or pasted value always wins, and it fires only on the member cell
   * actually changing, so clearing an auto-filled cell doesn't re-fill it.
   */
  const enrichMemberChanges = useCallback(
    (prev: string[][], next: string[][], known?: Map<string, Player>): string[][] => {
      const memberCol = (COL[tab] as Record<string, number | undefined>).member;
      if (memberCol === undefined) return next; // no player on this sheet
      return next.map((row, i) => {
        const member = row[memberCol]?.trim().toLowerCase() ?? "";
        const prevMember = prev[i]?.[memberCol]?.trim().toLowerCase() ?? "";
        const pl = member ? (known?.get(member) ?? playerByCode.get(member)) : undefined;
        if (!pl) return row;
        const out = [...row];
        /**
         * The login cell follows the game cell.
         *
         * Filling only an empty login was not enough: switching Mega888 to
         * 918Kiss left the Mega login sitting beside the new game, which reads
         * as an account the player does not have and books the transaction
         * against the wrong one. A login the sheet itself filled for the game
         * that was just replaced is stale, not typed, so it gets replaced too
         * — and cleared outright when the player holds no account on the new
         * game, since a wrong login is worse than an empty one. Anything CS
         * actually typed still wins.
         */
        let touched = false;
        for (const pair of LOGIN_PAIRS[tab]) {
          const game = out[pair.gameCol]?.trim().toLowerCase() ?? "";
          const prevGame = prev[i]?.[pair.gameCol]?.trim().toLowerCase() ?? "";
          if (game === prevGame) continue; // the game cell didn't move
          const accounts = pl.game_accounts ?? [];
          const login = out[pair.userCol]?.trim() ?? "";
          const isOf = (g: string) =>
            !!g &&
            accounts.some(
              (a) =>
                a.game_name.toLowerCase() === g &&
                a.game_username.toLowerCase() === login.toLowerCase(),
            );
          // Keep a login the player really holds on the new game, and keep
          // anything typed that the record doesn't recognise at all.
          if (login && (isOf(game) || !isOf(prevGame))) continue;
          let onGame = accounts.filter((a) => a.game_name.toLowerCase() === game);
          // A transfer within one game goes to the member's other login. With
          // more than one other, CS picks — a guess could be the wrong wallet.
          if (tab === "transfer" && pair.gameCol === COL.transfer.to) {
            const c = COL.transfer;
            const from = out[c.username]?.trim().toLowerCase() ?? "";
            if (game && game === (out[c.from]?.trim().toLowerCase() ?? "")) {
              onGame = onGame.filter((a) => a.game_username.toLowerCase() !== from);
              if (onGame.length > 1) onGame = [];
            }
          }
          const next = onGame[0]?.game_username ?? "";
          if (next !== (out[pair.userCol] ?? "")) {
            out[pair.userCol] = next;
            touched = true;
          }
        }
        /**
         * Keep the payout cells telling one story.
         *
         * Holder re-reads off the player's saved accounts whenever the bank
         * or the number changes — it can't sit stale beside a different
         * account. Only a name CS typed stays, on a number not on file. And
         * the two identifying cells
         * follow each other: a number identifies an account outright, so the
         * bank follows it; a bank with a single account on file brings its
         * number along. The row must never name one bank and another bank's
         * account — that is a payment to the wrong place.
         */
        if (tab === "withdrawal") {
          const c = COL.withdrawal;
          const bankNow = out[c.bank]?.trim() ?? "";
          const acctNow = out[c.account]?.trim() ?? "";
          const bankBefore = prev[i]?.[c.bank]?.trim() ?? "";
          const acctBefore = prev[i]?.[c.account]?.trim() ?? "";
          const accounts = pl.bank_accounts ?? [];
          const holderNow = out[c.holder]?.trim() ?? "";
          // Typed or pasted, rather than filled in for the account before this.
          const typedHolder =
            holderNow !== (prev[i]?.[c.holder]?.trim() ?? "") ||
            !accounts.some(
              (b) => b.account_number.trim() === acctBefore && b.account_holder.trim() === holderNow,
            )
              ? holderNow
              : "";

          if (acctNow !== acctBefore) {
            const match = accounts.find((b) => b.account_number.trim() === acctNow);
            if (match) {
              out[c.bank] = match.bank_name;
              out[c.holder] = match.account_holder;
            } else {
              // A number that isn't on file: only CS can say whose it is.
              out[c.holder] = typedHolder;
            }
            touched = true;
          } else if (bankNow !== bankBefore) {
            const atBank = accounts.filter(
              (b) => b.bank_name.trim().toLowerCase() === bankNow.toLowerCase(),
            );
            if (atBank.length === 1) {
              out[c.account] = atBank[0].account_number;
              out[c.holder] = atBank[0].account_holder;
            } else {
              // Several accounts at that bank, or none on file: the number is
              // CS's to pick, and it's left alone rather than guessed at.
              out[c.holder] =
                accounts.find((b) => b.account_number.trim() === acctNow)?.account_holder ??
                typedHolder;
            }
            touched = true;
          }
        }
        if (member === prevMember) return touched ? out : row;
        /**
         * Same rule when the member cell changes: a game and login the sheet
         * filled in for the member who was there a moment ago belong to that
         * member, and left standing they would book this row against another
         * player's account. Cleared here so the fill below re-reads them off
         * the member who is actually in the cell now; a pair the new member
         * also holds, or one CS typed that no record knows, is left alone.
         */
        const prevPl = prevMember ? playerByCode.get(prevMember) : undefined;
        if (prevPl && prevPl.player_id !== pl.player_id) {
          // The payout account too: saved with this row, the last member's
          // account and name would go onto this member's record.
          if (tab === "withdrawal") {
            const c = COL.withdrawal;
            const number = out[c.account]?.trim() ?? "";
            const has = (who: typeof pl) =>
              (who.bank_accounts ?? []).some((b) => b.account_number.trim() === number);
            if (number && has(prevPl) && !has(pl)) {
              out[c.bank] = "";
              out[c.account] = "";
              out[c.holder] = "";
            }
          }
          const held = (
            who: typeof pl,
            game: string,
            login: string,
          ) =>
            (who.game_accounts ?? []).some(
              (a) =>
                a.game_name.toLowerCase() === game.toLowerCase() &&
                a.game_username.toLowerCase() === login.toLowerCase(),
            );
          for (const pair of LOGIN_PAIRS[tab]) {
            const game = out[pair.gameCol]?.trim() ?? "";
            const login = out[pair.userCol]?.trim() ?? "";
            if (!game && !login) continue;
            if (held(pl, game, login)) continue; // the new member holds it too
            if (!held(prevPl, game, login)) continue; // typed, not filled
            out[pair.gameCol] = "";
            out[pair.userCol] = "";
          }
        }
        const fill = (idx: number, val: string | undefined | null) => {
          if (val && !out[idx]?.trim()) out[idx] = val;
        };
        // The game last linked, on its current login. Not simply the tail of
        // the list: a game's older logins sit after the one in use.
        const lastGame = currentGameAccount(pl.game_accounts);
        // Bank accounts are appended as CS links them, so the tail is the latest.
        const lastBank = pl.bank_accounts?.length
          ? pl.bank_accounts[pl.bank_accounts.length - 1]
          : undefined;
        if (tab === "deposit") {
          const c = COL.deposit;
          fill(c.username, lastGame?.game_username);
          fill(c.product, lastGame?.game_name);
        } else if (tab === "withdrawal") {
          const c = COL.withdrawal;
          fill(c.username, lastGame?.game_username);
          fill(c.product, lastGame?.game_name);
          // One account, whole: a number already typed is not the last one's.
          const number = out[c.account]?.trim();
          const bank = out[c.bank]?.trim().toLowerCase();
          // Nor is it, when the bank or name already typed is a different one.
          const name = out[c.holder]?.trim();
          const payTo = number
            ? pl.bank_accounts?.find((b) => b.account_number.trim() === number)
            : (!bank || bank === lastBank?.bank_name.trim().toLowerCase()) &&
                (!name || name === lastBank?.account_holder.trim())
              ? lastBank
              : undefined;
          fill(c.bank, payTo?.bank_name);
          fill(c.account, payTo?.account_number);
          fill(c.holder, payTo?.account_holder);
        } else if (tab === "freecredit") {
          const c = COL.freecredit;
          fill(c.username, lastGame?.game_username);
          fill(c.product, lastGame?.game_name);
        } else if (tab === "transfer") {
          const c = COL.transfer;
          fill(c.username, lastGame?.game_username);
          fill(c.from, lastGame?.game_name);
        }
        return out;
      });
    },
    [tab, playerByCode],
  );

  /** Login (lower case) → the member it filled in, so a corrected login can take them back out. */
  const filledByLogin = useRef(new Map<string, Player>());
  /** Entry rows completed from a lookup → the rows before it, for the grid's undo. */
  const [filledFrom] = useState(() => new WeakMap<string[][], string[][]>());

  /**
   * Member Code from a game login: the way in when CS has the ID off a slip
   * but not the code. Only a blank member cell is filled, and only when one
   * member in scope holds the login.
   */
  const fillMembersByLogin = useCallback(
    async (logins: string[]) => {
      const memberCol = (COL[tab] as Record<string, number | undefined>).member;
      if (memberCol === undefined || !logins.length) return;
      const pairs = LOGIN_PAIRS[tab];
      const reply = await playersByLogin(logins, { companyId: selectedCompanyId });
      if (!reply) {
        toast.error("Could not look up the game ID", {
          description: "Fill Member Code by hand, or enter the game ID again.",
        });
        return;
      }
      const found = reply.players.filter((p) => companyInScope(p.company_entity_id));
      /** Codes that mean different people in the casinos on screen. */
      const codeCount = new Map<string, number>();
      for (const s of reply.sameCode) {
        if (companyInScope(s.company_entity_id)) {
          codeCount.set(s.code, (codeCount.get(s.code) ?? 0) + 1);
        }
      }
      const codeClash = (p: Player) => (codeCount.get(p.username.trim().toLowerCase()) ?? 0) > 1;
      const asked = new Set(logins.map((l) => l.toLowerCase()));
      const canonical = (g: string) => gameByName.get(g.trim().toLowerCase()) ?? g;
      const waiting = (row: string[]) =>
        !row[memberCol]?.trim() &&
        pairs.some((p) => asked.has(row[p.userCol]?.trim().toLowerCase() ?? ""));
      const known = new Map(found.map((p) => [p.username.trim().toLowerCase(), p]));

      // Said once per login, off the rows as they stand now.
      const unknown = new Set<string>();
      const shared = new Set<string>();
      const clash = new Set<string>();
      for (const row of draftsRef.current[tab]) {
        if (!waiting(row)) continue;
        const ids = pairs.map((p) => row[p.userCol]?.trim()).filter(Boolean);
        const m = matchRow(row, pairs, found, canonical);
        if (m.kind === "none") unknown.add(ids.join(" + "));
        else if (m.kind === "several") {
          shared.add(`${ids.join(" + ")}: ${m.players.map((p) => p.username).join(", ")}`);
        } else if (codeClash(m.player)) {
          clash.add(
            `${ids.join(" + ")}: ${m.player.username}, ${companyNameById.get(m.player.company_entity_id) ?? ""}`,
          );
        } else {
          for (const id of ids) filledByLogin.current.set(id.toLowerCase(), m.player);
        }
      }
      const some = (s: Set<string>) =>
        [...s].slice(0, 5).join("\n") + (s.size > 5 ? `\nand ${s.size - 5} more` : "");
      if (shared.size) {
        toast.warning("More than one member has this game ID. Pick the Member Code.", {
          description: some(shared),
          duration: 15_000,
        });
      }
      if (clash.size) {
        toast.warning("Two casinos use this Member Code. Choose the casino at the top first.", {
          description: some(clash),
          duration: 15_000,
        });
      }
      if (unknown.size) {
        toast.warning("No member has this game ID", { description: some(unknown), duration: 10_000 });
      }

      setDraftsByTab((prev) => {
        const unsure = new Map<number, number[]>();
        const filled = prev[tab].map((row, i) => {
          if (!waiting(row)) return row;
          const m = matchRow(row, pairs, found, canonical);
          if (m.kind !== "one" || codeClash(m.player)) return row;
          const f = fillFromLogin(row, memberCol, pairs, m.player);
          unsure.set(i, f.unsure);
          return f.row;
        });
        if (!unsure.size) return prev;
        let processed = enrichMemberChanges(prev[tab], filled, known).map((row, i) => {
          // On several of their games: which one is CS's to say.
          const blank = unsure.get(i);
          return blank?.length ? row.map((v, c) => (blank.includes(c) ? "" : v)) : row;
        });
        if (tab === "deposit") processed = computeDepositDerived(processed);
        const done = padDrafts(processed, tab);
        filledFrom.set(done, prev[tab]);
        return { ...prev, [tab]: done };
      });
    },
    [tab, playersByLogin, selectedCompanyId, companyInScope, companyNameById, gameByName,
     enrichMemberChanges, filledFrom],
  );

  const onDraftsChange = useCallback(
    (next: string[][]) => {
      const memberCol = (COL[tab] as Record<string, number | undefined>).member;
      const before = draftsRef.current[tab];
      let rows = next;
      let logins: string[] = [];
      if (memberCol !== undefined && LOGIN_PAIRS[tab].length) {
        const payout =
          tab === "withdrawal"
            ? [COL.withdrawal.bank, COL.withdrawal.account, COL.withdrawal.holder]
            : [];
        rows = dropStaleMembers(
          before, next, memberCol, LOGIN_PAIRS[tab], payout, filledByLogin.current,
        );
        logins = loginsToLookUp(before, rows, memberCol, LOGIN_PAIRS[tab]);
      }
      setDraftsByTab((prev) => {
        let processed = enrichMemberChanges(prev[tab], rows);
        if (tab === "deposit") processed = computeDepositDerived(processed);
        return { ...prev, [tab]: padDrafts(processed, tab) };
      });
      if (logins.length) void fillMembersByLogin(logins);
    },
    [tab, enrichMemberChanges, fillMembersByLogin],
  );


  // ---- committed rows ----

  const matchesSearch = useCallback(
    (cells: string[]) => {
      const q = search.trim().toLowerCase();
      if (!q) return true;
      return cells.some((c) => c.toLowerCase().includes(q));
    },
    [search],
  );

  /**
   * The "Assign to me" cell of a saved row: Yes if mine, else the holder.
   *
   * A row nobody holds shows who keyed it instead of a blank. Rows pasted in
   * from Excel overwrite the cell's "Yes" and save with no holder, and the
   * desk read the blank as "nobody did this" when the keyer was on record.
   * Who may approve or pull still goes by the holder, not this cell.
   */
  const assignCell = useCallback(
    (userId: number | null | undefined, keyedBy?: number | null): string =>
      userId
        ? userId === me?.user_id
          ? "Yes"
          : userName(userId)
        : keyedBy
          ? userName(keyedBy)
          : "",
    [me?.user_id, userName],
  );

  const depositRows = useMemo<SheetRow[]>(() => {
    return inRangeOr<Deposit>("deposit", deposits)
      .map((d) => depositById.get(d.deposit_id) ?? d)
      .filter((d) => d.company_entity_id === null || companyInScope(d.company_entity_id))
      .filter((d) => inRange(d.deposit_date, range))
      .filter((d) => statusFilters.size === 0 || statusFilters.has(d.status))
      .sort((a, b) => byInstant(a.deposit_date, b.deposit_date))
      .map((d) => {
        const p = d.player_id ? playerById.get(d.player_id) : undefined;
        const pct = d.bonus_percentage;
        return {
          id: d.deposit_id,
          tone: depositTone(d.status),
          cells: toCells("deposit", {
            id: String(d.deposit_id),
            assign: assignCell(d.assigned_to_user_id, d.handled_by_user_id),
            member: d.player_username ?? p?.username ?? "",
            product: d.selected_game ?? "",
            username: d.selected_game_username || gameUsername(p, d.selected_game),
            amount: fmtAmount(d.deposit_amount),
            bonuspct: pct ? `${pct}%` : "—",
            bonus: d.bonus_amount ? fmtAmount(d.bonus_amount) : "—",
            total: fmtAmount(d.total_amount),
            bank: (() => {
              const a = ourAccountById(d.received_into_account_id);
              return a ? accountCell(a) : d.bank_name;
            })(),
            mode: modeCell(d.skip_bot),
            status: DEPOSIT_STATUS_LABEL[d.status],
            // Bot-matched rows carry the bank's own timestamp; a sheet-entered
            // row only knows its date.
            date: sheetDate(d.deposit_date),
            time: d.deposit_time_known ? formatClock(d.deposit_date) : "",
            // What the desk typed, and — once someone has corrected the row —
            // who changed what.
            remark: [d.remark, d.edit_note].filter(Boolean).join(" · "),
            bankdesc: d.bank_description ?? "",
          }),
        };
      })
      .filter((r) => matchesSearch(r.cells));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deposits, depositById, playerById, range, statusFilters, matchesSearch, assignCell, selectedCompanyId, selectedLeaderId, inRangeOr]);

  const withdrawalRows = useMemo<SheetRow[]>(() => {
    return inRangeOr<Withdrawal>("withdrawal", withdrawals)
      .map((w) => withdrawalById.get(w.withdrawal_id) ?? w)
      .filter((w) => {
        const p = playerById.get(w.player_id);
        return !p || companyInScope(p.company_entity_id);
      })
      .filter((w) => inRange(w.created_at, range))
      .filter((w) => statusFilters.size === 0 || statusFilters.has(w.status))
      .sort((a, b) => byInstant(a.created_at, b.created_at))
      .map((w) => {
        const p = playerById.get(w.player_id);
        const amount =
          w.status === "paid" || w.status === "credits_pulled"
            ? w.credit_pulled_amount || w.requested_amount
            : w.requested_amount;
        return {
          id: w.withdrawal_id,
          tone: withdrawalTone(w.status),
          cells: toCells("withdrawal", {
            id: String(w.withdrawal_id),
            assign: assignCell(w.assigned_to_user_id, w.handled_by_user_id),
            member: p?.username ?? "",
            product: w.game_name,
            username: gameUsername(p, w.game_name),
            amount: w.withdraw_all && !amount ? "ALL" : fmtAmount(amount),
            bank: w.bank_name ?? "",
            account: w.bank_account_number ?? "",
            holder:
              payoutAccountOf(p, w.bank_name, w.bank_account_number)?.account_holder ?? "",
            paidfrom: (() => {
              if (isForfeit(w)) return FORFEIT_PAID_FROM;
              const a = ourAccountById(w.paid_from_account_id);
              return a ? accountCell(a) : "";
            })(),
            mode: modeCell(w.skip_bot),
            status:
              isForfeit(w) && w.status === "credits_pulled"
                ? "Forfeited"
                : WITHDRAWAL_STATUS_LABEL[w.status],
            date: sheetDate(w.created_at),
            time: formatClock(w.created_at),
            remark2: [w.remark, w.edit_note, p?.full_name ?? ""].filter(Boolean).join(" · "),
          }),
        };
      })
      .filter((r) => matchesSearch(r.cells));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [withdrawals, withdrawalById, playerById, range, statusFilters, matchesSearch, assignCell, payoutAccountOf, selectedCompanyId, selectedLeaderId, inRangeOr]);

  const freeCreditRows = useMemo<SheetRow[]>(() => {
    // Live status for agent-queued rows comes off the referenced transfer.
    const transferById = new Map(gameTransfers.map((t) => [t.transfer_id, t]));
    // The status a row shows: credited by hand, or wherever its agent transfer is.
    const statusOf = (f: FreeCredit) => {
      if (f.source === "manual") return "credited";
      if (f.failed) return "failed";
      const t = f.game_transfer_id != null ? transferById.get(f.game_transfer_id) : undefined;
      return t ? t.status : "queued";
    };
    return [...inRangeOr<FreeCredit>("freecredit", freeCredits)]
      .filter((f) => f.entity_id === null || companyInScope(f.entity_id))
      .filter((f) => inRange(f.created_at, range))
      .filter((f) => statusFilters.size === 0 || statusFilters.has(statusOf(f)))
      .sort((a, b) => byInstant(a.created_at, b.created_at))
      .map((f) => {
        const p = f.player_id ? playerById.get(f.player_id) : undefined;
        const transfer =
          f.game_transfer_id != null ? transferById.get(f.game_transfer_id) : undefined;
        const manual = f.source === "manual";
        // A completed transfer's figure is what the agent really moved.
        const amount =
          transfer && transfer.status === "completed"
            ? transfer.transfer_amount
            : f.amount;
        return {
          id: f.transaction_id,
          tone: manual
            ? ("success" as const)
            : f.failed
              ? ("danger" as const)
              : transfer
                ? transferTone(transfer.status)
                : ("warning" as const),
          cells: toCells("freecredit", {
            id: String(f.transaction_id),
            assign: assignCell(f.user_id),
            member: p?.username ?? "",
            product: f.game_name ?? "",
            username: gameUsername(p, f.game_name),
            amount: fmtAmount(amount),
            mode: manual ? "manual" : "bot",
            remark: f.reason ?? "",
            status: manual
              ? "Credited"
              : f.failed
                ? "Failed"
                : transfer
                  ? TRANSFER_STATUS_LABEL[transfer.status]
                  : "Queued",
            date: sheetDate(f.created_at),
            time: formatClock(f.created_at),
          }),
        };
      })
      .filter((r) => matchesSearch(r.cells));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [freeCredits, gameTransfers, playerById, range, statusFilters, matchesSearch, assignCell, selectedCompanyId, selectedLeaderId, inRangeOr]);

  const transferRows = useMemo<SheetRow[]>(() => {
    return inRangeOr<GameTransfer>("transfer", gameTransfers)
      .filter((t) => {
        const p = playerById.get(t.player_id);
        return !p || companyInScope(p.company_entity_id);
      })
      .filter((t) => inRange(t.created_at, range))
      .filter((t) => statusFilters.size === 0 || statusFilters.has(t.status))
      .sort((a, b) => byInstant(a.created_at, b.created_at))
      .map((t) => {
        const p = playerById.get(t.player_id);
        return {
          id: t.transfer_id,
          tone: transferTone(t.status),
          cells: toCells("transfer", {
            id: String(t.transfer_id),
            assign: assignCell(t.assigned_to_user_id, t.handled_by_user_id),
            member: p?.username ?? "",
            from: t.from_game,
            username: t.from_game_username ?? gameUsername(p, t.from_game),
            to: t.to_game,
            to_username: t.to_game_username ?? gameUsername(p, t.to_game),
            amount: t.transfer_all && !t.transfer_amount ? "ALL" : fmtAmount(t.transfer_amount),
            mode: modeCell(t.skip_bot),
            status: TRANSFER_STATUS_LABEL[t.status],
            date: sheetDate(t.created_at),
            time: formatClock(t.created_at),
            note: t.note ?? "",
          }),
        };
      })
      .filter((r) => matchesSearch(r.cells));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gameTransfers, playerById, range, statusFilters, matchesSearch, assignCell, selectedCompanyId, selectedLeaderId, inRangeOr]);

  /** How an end reads back: the account's label, "Cash", or an em dash. */
  const transferEndLabel = useCallback(
    (accountId: number | null | undefined, cash: boolean | undefined, bank?: boolean) => {
      if (cash) return CASH;
      if (bank) return BANK_TRANSFER;
      if (accountId == null) return "—";
      const a = transferAccounts.find((x) => x.account_id === accountId);
      return a ? accountCell(a) : `#${accountId}`;
    },
    [transferAccounts],
  );

  const expenseRows = useMemo<SheetRow[]>(() => {
    return inRangeOr<Expense>("expense", expenses)
      .filter((e) => e.company_entity_id === null || companyInScope(e.company_entity_id))
      .filter((e) => inRange(e.expense_date, range))
      .filter((e) => statusFilters.size === 0 || statusFilters.has(e.category))
      .sort((a, b) => byInstant(a.expense_date, b.expense_date))
      .map((e: Expense) => ({
        id: e.expense_id,
        tone: "default" as const,
        cells: toCells("expense", {
          id: String(e.expense_id),
          assign: assignCell(e.recorded_by_user_id),
          date: sheetDate(e.expense_date),
          category: EXPENSE_CATEGORY_LABEL[e.category] ?? e.category,
          description: e.description,
          amount: fmtAmount(e.amount),
          company: e.company_entity_id ? (companyNameById.get(e.company_entity_id) ?? "") : "",
          paidfrom:
            e.paid_from_account_id != null
              ? transferEndLabel(e.paid_from_account_id, false)
              : e.paid_from_cash_entity_id != null
                ? `${entityName(e.paid_from_cash_entity_id)} ${CASH_SUFFIX}`
                : "",
          notes: e.notes ?? "",
        }),
      }))
      .filter((r) => matchesSearch(r.cells));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [expenses, companyNameById, range, matchesSearch, assignCell, selectedCompanyId, selectedLeaderId, transferEndLabel, entityName, inRangeOr, statusFilters]);

  const claimRows = useMemo<SheetRow[]>(() => {
    return inRangeOr<Claim>("claim", claims)
      .filter((c) => companyInScope(c.entity_id))
      .filter((c) => inRange(c.occurred_at, range))
      .filter((c) => statusFilters.size === 0 || statusFilters.has(c.status))
      .sort((a, b) => byInstant(a.occurred_at, b.occurred_at))
      .map((c: Claim) => ({
        id: c.claim_id,
        // A settled claim is history; an outstanding one is money owed, and
        // the sheet should say so at a glance.
        tone: c.status === "settled" ? ("muted" as const) : ("default" as const),
        cells: toCells("claim", {
          id: String(c.claim_id),
          assign: assignCell(c.recorded_by_user_id),
          date: sheetDate(c.occurred_at),
          claimant: userName(c.claimed_by_user_id),
          company: companyNameById.get(c.entity_id) ?? "",
          amount: fmtAmount(c.amount),
          reason: c.reason,
          paidinto: c.paid_into_account_id != null ? transferEndLabel(c.paid_into_account_id, false) : "",
          status: c.status,
          notes: c.notes ?? "",
        }),
      }))
      .filter((r) => matchesSearch(r.cells));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [claims, companyNameById, userName, range, matchesSearch, assignCell, selectedCompanyId, selectedLeaderId, transferEndLabel, inRangeOr, statusFilters]);

  const accountById = useMemo(
    () => new Map(bankAccounts.map((a) => [a.account_id, a])),
    [bankAccounts],
  );

  const leaderWithdrawalRows = useMemo<SheetRow[]>(() => {
    return inRangeOr<BankCashOut>("leaderwithdrawal", cashOuts)
      .filter((c) => companyInScope(c.entity_id))
      .filter((c) => inRange(c.occurred_at, range))
      .filter(
        (c) =>
          statusFilters.size === 0 || statusFilters.has(c.reversed_at ? "reversed" : "debited"),
      )
      .sort((a, b) => byInstant(a.occurred_at, b.occurred_at))
      .map((c) => {
        const a = accountById.get(c.account_id);
        return {
          id: c.cash_out_id,
          tone: c.reversed_at ? ("muted" as const) : ("default" as const),
          cells: toCells("leaderwithdrawal", {
            id: String(c.cash_out_id),
            assign: assignCell(c.recorded_by_user_id),
            date: sheetDate(c.occurred_at),
            time: formatClock(c.occurred_at),
            account: a ? `${a.bank_name} ${a.account_number}` : `#${c.account_id}`,
            amount: fmtAmount(c.amount),
            takenby: c.taken_by,
            notes: c.notes ?? "",
            status: c.reversed_at ? "Reversed" : "Debited",
          }),
        };
      })
      .filter((r) => matchesSearch(r.cells));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cashOuts, accountById, range, statusFilters, matchesSearch, assignCell, selectedCompanyId, selectedLeaderId, inRangeOr]);

  const rebateRows = useMemo<SheetRow[]>(() => {
    const tone = (st: RebateLiveStatus): SheetRow["tone"] =>
      st === "credited"
        ? "success"
        : st === "failed"
          ? "danger"
          : st === "pending"
            ? "warning"
            : st === "skipped"
              ? "muted"
              : "default";
    return rebatePayouts
      .filter((r) => r.company_entity_id === null || companyInScope(r.company_entity_id))
      .filter((r) => inRange(r.window_end, range))
      .filter((r) => rebatePlanFilter.size === 0 || rebatePlanFilter.has(r.plan_id))
      .filter((r) => rebateWindowFilter === "all" || r.window_start === rebateWindowFilter)
      .filter((r) => statusFilters.size === 0 || statusFilters.has(r.live_status))
      .sort((a, b) => byInstant(a.window_end, b.window_end) || b.net_loss - a.net_loss)
      .map((r) => ({
        id: r.payout_id,
        tone: tone(r.live_status),
        cells: toCells("rebate", {
          id: String(r.payout_id),
          plan: `${r.plan_name} · ${BONUS_PERIOD_LABELS[r.period]}`,
          window: `${sheetDate(r.window_start)} – ${sheetDate(r.window_end)}`,
          member: r.username,
          name: r.full_name,
          product: r.game_name ?? "",
          username: r.game_username ?? "",
          deposits: fmtAmount(r.deposits_total),
          withdrawals: fmtAmount(r.withdrawals_total),
          loss: fmtAmount(r.net_loss),
          pct: `${r.percentage}%`,
          amount: fmtAmount(r.amount),
          status: REBATE_STATUS_LABEL[r.live_status],
          paidby: r.paid_by_user_id ? userName(r.paid_by_user_id) : "",
          paidat: r.paid_at ? `${sheetDate(r.paid_at)} ${formatClock(r.paid_at)}` : "",
        }),
      }))
      .filter((r) => matchesSearch(r.cells));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rebatePayouts, range, statusFilters, rebatePlanFilter, rebateWindowFilter, matchesSearch, userName, selectedCompanyId, selectedLeaderId]);

  /** A saved end's casino, by name; blank on rows keyed before it was asked. */
  const casinoCell = useCallback(
    (id: number | null | undefined) =>
      id == null ? "" : (casinoNameById.get(id) ?? entityName(id)),
    [casinoNameById, entityName],
  );

  const leaderTransferRows = useMemo<SheetRow[]>(() => {
    return inRangeOr<LeaderTransferRow>("leadertransfer", leaderTransfers)
      .filter((t) => inRange(t.created_at, range))
      .sort((a, b) => byInstant(a.created_at, b.created_at))
      .map((t) => ({
        id: t.transfer_id,
        tone: "default" as const,
        cells: toCells("leadertransfer", {
          id: String(t.transfer_id),
          assign: assignCell(t.created_by_user_id),
          date: sheetDate(t.created_at),
          time: formatClock(t.created_at),
          from: userName(t.from_leader_user_id),
          fromcasino: casinoCell(t.from_company_entity_id),
          fromaccount: transferEndLabel(t.from_account_id, t.from_cash, t.from_bank_transfer),
          to: userName(t.to_leader_user_id),
          tocasino: casinoCell(t.to_company_entity_id),
          toaccount: transferEndLabel(t.to_account_id, t.to_cash, t.to_bank_transfer),
          amount: fmtAmount(t.amount),
          note: t.note ?? "",
        }),
      }))
      .filter((r) => matchesSearch(r.cells));
  }, [leaderTransfers, range, matchesSearch, assignCell, userName, transferEndLabel, casinoCell, inRangeOr]);

  const rowsByTab: Record<TabKey, SheetRow[]> = {
    deposit: depositRows,
    withdrawal: withdrawalRows,
    freecredit: freeCreditRows,
    transfer: transferRows,
    leaderwithdrawal: leaderWithdrawalRows,
    rebate: rebateRows,
    leadertransfer: leaderTransferRows,
    expense: expenseRows,
    claim: claimRows,
  };
  // Rows a staff penalty names go yellow, so the desk spots them.
  const flagIds =
    tab === "deposit"
      ? staffErrorFlags?.deposit
      : tab === "withdrawal"
        ? staffErrorFlags?.withdrawal
        : tab === "freecredit"
          ? staffErrorFlags?.free_credit
          : undefined;
  const tabRows = rowsByTab[tab];
  const rows = useMemo(() => {
    if (!flagIds?.size) return tabRows;
    return tabRows.map((r) => (flagIds.has(Number(r.id)) ? { ...r, flag: "staff_error" as const } : r));
  }, [tabRows, flagIds]);

  /**
   * Sums over the rows on screen — after the dates, status pills and search.
   * Failed rows never moved money, nor did a reversed leader withdrawal or a
   * skipped rebate, so they are counted apart rather than added in. A settled
   * claim is still money, so claims keep their muted rows.
   */
  const wholeRange = olderCount > 0 && !narrowed ? shownRange?.totals : undefined;
  const rowCount = wholeRange?.rows ?? rows.length;
  const rowSums = useMemo(() => {
    const keys: string[] = tab === "deposit" ? ["amount", "bonus", "total"] : ["amount"];
    const label = (k: string) => (k === "amount" ? "Amount" : k === "bonus" ? "Bonus" : "Total");
    // Not every row is here: the server's sums, counted the same way.
    if (wholeRange) {
      return {
        parts: keys.map((k) => ({ label: label(k), value: wholeRange[k as "amount" | "bonus" | "total"] ?? 0 })),
        left: wholeRange.excluded ?? 0,
      };
    }
    const col = COL[tab] as Record<string, number | undefined>;
    const sums = keys.map(() => 0);
    let left = 0;
    for (const r of rows) {
      if (r.tone === "danger" || (r.tone === "muted" && tab !== "claim")) {
        left++;
        continue;
      }
      keys.forEach((k, i) => {
        const at = col[k];
        const v = at === undefined ? null : parseAmount(r.cells[at] ?? "");
        if (v !== null) sums[i] += v;
      });
    }
    return {
      parts: keys.map((k, i) => ({ label: label(k), value: sums[i] })),
      left,
    };
  }, [rows, tab, wholeRange]);

  // ---- bonus-plan typeahead for the deposit Bonus % cell ----

  // Eligibility fetched per player+amount, cached for the session. The value
  // that lands in the cell is just the percentage; the dropdown carries the
  // plan name and the computed bonus so the pick is informed.
  const [bonusOptionsCache, setBonusOptionsCache] = useState<Map<string, BonusOption[]>>(
    () => new Map(),
  );
  const bonusFetchInFlight = useRef<Set<string>>(new Set());

  const loadBonusOptions = useCallback(
    (playerId: number, amount: number, depositId?: number) => {
      const key = `${playerId}:${amount}:${depositId ?? 0}`;
      if (bonusOptionsCache.has(key) || bonusFetchInFlight.current.has(key)) return;
      bonusFetchInFlight.current.add(key);
      void fetchBonusOptions({ playerId, amount, depositId }).then((res) => {
        bonusFetchInFlight.current.delete(key);
        if (res.ok && res.options) {
          const options = res.options;
          setBonusOptionsCache((prev) => new Map(prev).set(key, options));
        }
      });
    },
    [bonusOptionsCache, fetchBonusOptions],
  );

  const handleEditStart = useCallback(
    (rowIndex: number, colIndex: number) => {
      if (tab !== "deposit" || colIndex !== COL.deposit.bonuspct) return;
      if (rowIndex >= rows.length) {
        const d = drafts[rowIndex - rows.length];
        const pl = d
          ? playerByCode.get(d[COL.deposit.member]?.trim().toLowerCase() ?? "")
          : undefined;
        if (pl) loadBonusOptions(pl.player_id, parseAmount(d[COL.deposit.amount] ?? "") ?? 0);
      } else {
        // In-place edit on a saved pending deposit — pass the deposit id so a
        // recurring bonus doesn't count this very deposit against itself.
        const dep = depositById.get(Number(rows[rowIndex]?.id));
        if (dep?.player_id) {
          loadBonusOptions(dep.player_id, dep.deposit_amount, dep.deposit_id);
        }
      }
    },
    [tab, drafts, rows, playerByCode, depositById, loadBonusOptions],
  );

  /** BonusPicker-style rows from the fetched eligibility. */
  const buildBonusSuggestions = useCallback(
    (options: BonusOption[] | undefined, amt: number, rates: number[]): SheetSuggestion[] => {
      if (!options) {
        return [
          { value: "", title: "Checking what this player qualifies for…", disabled: true },
        ];
      }
      const list: SheetSuggestion[] = [{ value: "", title: "No bonus" }];
      for (const o of options) {
        const badge = o.period ? BONUS_PERIOD_LABELS[o.period] : BONUS_TYPE_LABELS[o.type];
        if (o.eligible) {
          list.push({
            value: `${o.percentage}%`,
            title: o.name,
            badge,
            detail: `${o.percentage}% of ${
              o.type === "rebate" ? `${formatRM(o.basis_amount)} lost` : "the deposit"
            }`,
            figure: amt > 0 ? formatRM(o.bonus_amount) : `${o.percentage}%`,
          });
        } else {
          list.push({
            value: "",
            title: o.name,
            badge,
            detail: o.reason ?? "Not eligible",
            detailTone: "warning",
            figure: "—",
            disabled: true,
          });
        }
      }
      /**
       * The house's own rates, under whatever plans the player qualifies for.
       *
       * A plan is a rule — claimable once per period, once ever for a welcome —
       * and most of what this desk pays has no rule at all: 5% and 10% go on
       * almost every deposit, several times a day. Those cannot be plans, so
       * without this the dropdown offered two welcome bonuses and nothing else,
       * and the everyday rate had to be typed from memory.
       */
      for (const pct of rates) {
        if (pct <= 0) continue;
        list.push({
          value: `${pct}%`,
          title: `General bonus ${pct}%`,
          badge: "General",
          detail: "No rule attached — available on any deposit, any number of times",
          figure: amt > 0 ? formatRM(bonusOn(amt, pct)) : `${pct}%`,
        });
      }
      return list;
    },
    [],
  );

  /**
   * A login cell's list: the member's logins under that game, then a way to
   * link one they don't have on file yet.
   */
  const loginSuggestions = useCallback(
    (pl: Player, gameLower: string): SheetSuggestion[] => [
      ...(pl.game_accounts ?? [])
        .filter((a) => a.game_name.toLowerCase() === gameLower)
        .map((a) => ({ value: a.game_username, hint: a.game_name })),
      ...(isViewer
        ? []
        : [
            {
              value: ADD_GAME_ACCOUNT,
              title: "\u002B  Add game account",
              detail: `Type the new login, then pick this to link it to ${pl.username}`,
              action: true,
            } satisfies SheetSuggestion,
          ]),
    ],
    [isViewer],
  );

  const committedSuggestions = useCallback(
    (rowIndex: number, colIndex: number) => {
      const loginPair = LOGIN_PAIRS[tab].find((pair) => pair.userCol === colIndex);
      const memberCol = (COL[tab] as Record<string, number | undefined>).member;
      if (loginPair && memberCol !== undefined) {
        const cells = rows[rowIndex]?.cells;
        const pl = playerByCode.get(cells?.[memberCol]?.trim().toLowerCase() ?? "");
        const game = cells?.[loginPair.gameCol]?.trim().toLowerCase() ?? "";
        return pl && game ? loginSuggestions(pl, game) : undefined;
      }
      if (tab !== "deposit" || colIndex !== COL.deposit.bonuspct) return undefined;
      const dep = depositById.get(Number(rows[rowIndex]?.id));
      if (!dep?.player_id) return undefined;
      return buildBonusSuggestions(
        bonusOptionsCache.get(`${dep.player_id}:${dep.deposit_amount}:${dep.deposit_id}`),
        dep.deposit_amount,
        houseRates,
      );
    },
    [tab, rows, depositById, bonusOptionsCache, buildBonusSuggestions, houseRates, playerByCode, loginSuggestions],
  );

  const draftSuggestions = useCallback(
    (draftIndex: number, colIndex: number) => {
      const d = drafts[draftIndex];
      /**
       * Leader Transfer account cells: only accounts that leader may use.
       *
       * The server refuses a settlement paid out of a company the leader does
       * not hold, so offering every account in the house meant the sheet
       * suggested rows it would then reject. The list narrows to the companies
       * on that side of the row — plus Cash, which belongs to nobody.
       */
      // Casino cells: the casinos that row's leader runs.
      if (
        tab === "leadertransfer" &&
        (colIndex === COL.leadertransfer.fromcasino || colIndex === COL.leadertransfer.tocasino)
      ) {
        const leaderCell =
          d?.[
            colIndex === COL.leadertransfer.fromcasino
              ? COL.leadertransfer.from
              : COL.leadertransfer.to
          ]
            ?.trim()
            .toLowerCase() ?? "";
        const leaderId = leaderCell ? leaderByName.get(leaderCell) : undefined;
        if (!leaderId) return undefined;
        return (leaderCasinos[leaderId] ?? []).map((c) => ({ value: c.name, hint: "casino" }));
      }

      if (
        tab === "leadertransfer" &&
        (colIndex === COL.leadertransfer.fromaccount ||
          colIndex === COL.leadertransfer.toaccount)
      ) {
        const leaderCell =
          d?.[
            colIndex === COL.leadertransfer.fromaccount
              ? COL.leadertransfer.from
              : COL.leadertransfer.to
          ]
            ?.trim()
            .toLowerCase() ?? "";
        const leaderId = leaderCell ? leaderByName.get(leaderCell) : undefined;
        // No leader named yet — the full list, rather than an empty dead end.
        if (!leaderId) return undefined;
        const allowed = transferAccounts.filter(
          (a) => a.status === "active" && heldByLeader(leaderId, a),
        );
        return [
          { value: CASH, hint: "changed hands as cash — no account involved" },
          { value: BANK_TRANSFER, hint: "paid by bank, not from/into one of our accounts" },
          ...allowed.map((a) => ({
            // With its number: two casinos both have an "MBB 2-ENT".
            value: accountCell(a),
            hint: `${a.entity_name ?? entityName(a.entity_id)} · ${fmtAmount(a.current_balance)}`,
          })),
        ];
      }

      // Login picker: the player's linked logins for the row's game, so CS can
      // choose which account under that game the transaction hits.
      const loginCfg = LOGIN_PAIRS[tab].find((pair) => pair.userCol === colIndex);
      const memberCol = (COL[tab] as Record<string, number | undefined>).member;
      const memberOf = (row: string[] | undefined) =>
        row && memberCol !== undefined
          ? playerByCode.get(row[memberCol]?.trim().toLowerCase() ?? "")
          : undefined;
      /**
       * Game cells: the games this player actually holds an account on, so CS
       * picks from the four the member has rather than scrolling every kiosk
       * the house runs and choosing one the transaction can't land in.
       *
       * Falls back to the column's full list when the row has no player yet,
       * or the player has nothing linked — an empty dropdown would be a dead
       * end, and the list is a suggestion, not a restriction: a typed game
       * still goes through.
       */
      const gameCols = new Set(LOGIN_PAIRS[tab].map((pair) => pair.gameCol));
      if (gameCols.has(colIndex)) {
        const pl = memberOf(d);
        const accounts = pl?.game_accounts ?? [];
        if (!accounts.length) return undefined;
        const byGame = new Map<string, string[]>();
        for (const a of accounts) {
          const list = byGame.get(a.game_name) ?? [];
          list.push(a.game_username);
          byGame.set(a.game_name, list);
        }
        return [...byGame].map(([game, logins]) => ({
          value: game,
          hint: logins.length > 1 ? `${logins.length} logins` : logins[0],
        }));
      }
      if (loginCfg) {
        const pl = memberOf(d);
        const gameCell = d?.[loginCfg.gameCol]?.trim().toLowerCase() ?? "";
        if (!pl || !gameCell) return undefined;
        return loginSuggestions(pl, gameCell);
      }
      /**
       * Payout bank cells: the player's own saved accounts, holder and all —
       * so CS pays the account on file instead of retyping one off a chat,
       * and can see which of several it is. Falls through to the column's
       * plain bank list when the row has no player yet, or the player has
       * nothing on file.
       */
      if (
        tab === "withdrawal" &&
        (colIndex === COL.withdrawal.bank || colIndex === COL.withdrawal.account)
      ) {
        const pl = memberOf(d);
        const accounts = pl?.bank_accounts ?? [];
        if (!accounts.length) return undefined;
        const isBankCell = colIndex === COL.withdrawal.bank;
        // On the account cell, a bank already chosen narrows the list to it.
        const bankCell = d?.[COL.withdrawal.bank]?.trim().toLowerCase() ?? "";
        const shown =
          !isBankCell && bankCell
            ? accounts.filter((b) => b.bank_name.trim().toLowerCase() === bankCell)
            : accounts;
        const list = shown.length ? shown : accounts;
        return list.map((b) => ({
          value: isBankCell ? b.bank_name : b.account_number,
          title: isBankCell ? b.bank_name : b.account_number,
          detail: b.account_holder,
          figure: isBankCell ? b.account_number : b.bank_name,
        }));
      }
      if (tab !== "deposit" || colIndex !== COL.deposit.bonuspct) return undefined;
      const pl = memberOf(d);
      if (!pl) {
        // No player yet — eligibility is meaningless without one, so the
        // dropdown says only that, mirroring the Deposits page's picker.
        return [
          {
            value: "",
            title: "Please select a player first",
            detail: "Enter the Member Code — bonuses depend on the player",
            detailTone: "warning" as const,
            disabled: true,
          },
        ];
      }
      const amt = parseAmount(d[COL.deposit.amount] ?? "") ?? 0;
      return buildBonusSuggestions(
        bonusOptionsCache.get(`${pl.player_id}:${amt}:0`),
        amt,
        houseRates,
      );
    },
    [tab, drafts, playerByCode, bonusOptionsCache, buildBonusSuggestions, houseRates,
     transferAccounts, heldByLeader, entityName, leaderByName, leaderCasinos],
  );

  // ---- validation ----

  type Parsed =
    | { ok: true; payload: Record<string, unknown> }
    | { ok: false; error: string };

  const parseDepositDraft = useCallback(
    (d: string[]): Parsed => {
      const c = COL.deposit;
      const member = d[c.member] ?? "";
      const username = d[c.username] ?? "";
      const product = d[c.product] ?? "";
      const bonuspct = d[c.bonuspct] ?? "";
      const bank = d[c.bank] ?? "";
      const amount = d[c.amount] ?? "";
      const assign = parseAssign(d[c.assign] ?? "");
      if (assign === null)
        return { ok: false, error: `Assign to me must be yes or no, not "${d[c.assign]?.trim()}"` };
      const player = playerByCode.get(member.trim().toLowerCase());
      if (!player) return { ok: false, error: `Unknown member code "${member.trim()}"` };
      // The typeahead never offers an archived member, but playerByCode is
      // built from whoever the sheet has hydrated — including members archived
      // since the rows below were booked. Refuse before the row is saved
      // rather than letting the API reject it after the fact.
      if (player.status === "archived") {
        return {
          ok: false,
          error: `"${member.trim()}" is archived — restore the member to book against them`,
        };
      }
      const amt = parseAmount(amount);
      if (amt === null || amt <= 0) return { ok: false, error: `Bad amount "${amount}"` };
      const remark = (d[c.remark] ?? "").trim();
      // No bank: a points-only correction for points keyed wrong. Nothing
      // lands in an account, so it must carry the code of the mistake it fixes.
      // Typed out in full counts the same: it is what a saved row shows in
      // this column, and the desk copies it.
      const pointsOnly =
        !bank.trim() || bank.trim().toLowerCase() === POINTS_ONLY_BANK.toLowerCase();
      if (pointsOnly && !remark)
        return { ok: false, error: "No bank = points-only adjustment — key the mistake's code in Remark" };
      // The cell names one of our accounts. Resolving it here is what lets the
      // completion credit a balance rather than just record a bank's name.
      const into = pointsOnly
        ? null
        : accountByLabel.get(bank.trim().toLowerCase(), player.company_entity_id);
      if (!pointsOnly && !into)
        return {
          ok: false,
          error: `"${bank.trim()}" is not one of our accounts — pick one from the list`,
        };
      let selected_game: string | undefined;
      if (product.trim()) {
        const g = gameByName.get(product.trim().toLowerCase());
        if (!g) return { ok: false, error: `Unknown product "${product.trim()}"` };
        selected_game = g;
      }
      const pct = parseBonusPct(bonuspct);
      if (pct === null) return { ok: false, error: `Bad bonus % "${bonuspct}"` };
      const mode = parseMode(d[c.mode]);
      if (!mode.ok) return mode;
      return {
        ok: true,
        payload: {
          player_id: player.player_id,
          amount: amt,
          ...(into
            ? { bank_name: into.bank_name, received_into_account_id: into.account_id }
            : { bank_name: POINTS_ONLY_BANK }),
          ...(remark ? { remark } : {}),
          // Entered from the workbook = the money is already in the bank, so it
          // goes straight to the CS queue instead of waiting for a bank match.
          status: "pending",
          ...(selected_game ? { selected_game } : {}),
          ...(selected_game && username.trim()
            ? { selected_game_username: username.trim() }
            : {}),
          ...(pct ? { bonus_percentage: pct } : {}),
          skip_bot: mode.skip_bot,
          ...(assign ? { assign_to_me: true } : {}),
        },
      };
    },
    [playerByCode, gameByName, accountByLabel],
  );

  const parseWithdrawalDraft = useCallback(
    (d: string[]): Parsed => {
      const c = COL.withdrawal;
      const member = d[c.member] ?? "";
      const username = d[c.username] ?? "";
      const product = d[c.product] ?? "";
      const bank = d[c.bank] ?? "";
      const amount = d[c.amount] ?? "";
      const account = d[c.account] ?? "";
      const assign = parseAssign(d[c.assign] ?? "");
      if (assign === null)
        return { ok: false, error: `Assign to me must be yes or no, not "${d[c.assign]?.trim()}"` };
      const player = playerByCode.get(member.trim().toLowerCase());
      if (!player) return { ok: false, error: `Unknown member code "${member.trim()}"` };
      // The typeahead never offers an archived member, but playerByCode is
      // built from whoever the sheet has hydrated — including members archived
      // since the rows below were booked. Refuse before the row is saved
      // rather than letting the API reject it after the fact.
      if (player.status === "archived") {
        return {
          ok: false,
          error: `"${member.trim()}" is archived — restore the member to book against them`,
        };
      }
      const g = gameByName.get(product.trim().toLowerCase());
      if (!g) return { ok: false, error: `Unknown product "${product.trim()}"` };
      const all = amount.trim().toLowerCase() === "all";
      const amt = all ? null : parseAmount(amount);
      if (!all && (amt === null || amt <= 0))
        return { ok: false, error: `Bad amount "${amount}" (number or ALL)` };
      const mode = parseMode(d[c.mode]);
      if (!mode.ok) return mode;
      const remark = (d[c.remark2] ?? "").trim();
      const holder = (d[c.holder] ?? "").trim();
      const paidCell = (d[c.paidfrom] ?? "").trim();
      // "Forfeit" in Paid From: the points come back to the kiosk, nobody is
      // paid, no bank moves, and no withdrawal total counts it.
      if (paidCell.toLowerCase() === FORFEIT_PAID_FROM.toLowerCase()) {
        if (all) return { ok: false, error: "A forfeit needs the figure taken, not ALL" };
        if (!mode.skip_bot) return { ok: false, error: "A forfeit is keyed as Manual" };
        if (!remark) return { ok: false, error: "Forfeit — say why in Remark" };
        return {
          ok: true,
          payload: {
            player_id: player.player_id,
            game_name: g,
            skip_bot: true,
            forfeit: true,
            remark,
            requested_amount: amt,
            ...(username.trim() ? { game_username: username.trim() } : {}),
            ...(assign ? { assign_to_me: true } : {}),
          },
        };
      }
      const paidFrom = paidCell
        ? accountByLabel.get(paidCell.toLowerCase(), player.company_entity_id)
        : undefined;
      if (paidCell && !paidFrom)
        return {
          ok: false,
          error: `"${paidCell}" is not one of our accounts — pick one from the list`,
        };
      // A manual row with a figure is pulled and paid the moment it saves —
      // but only if it says which account paid. Without one it stopped at
      // Credits pulled with the bank never deducted, and the warning that said
      // so was easy to miss. An ALL row still waits: nobody knows the figure.
      if (mode.skip_bot && !all && !paidFrom)
        return { ok: false, error: "Fill Paid From — the account the money left from" };
      if (holder && !account.trim())
        return { ok: false, error: "Fill Bank Account — the holder's name is saved against it" };
      // Sent only when it says something new, so a name another desk has just
      // corrected isn't put back by a row that filled in the old one.
      const newHolder =
        withHolder(player.bank_accounts, { bank, number: account, holder }) !== null;
      return {
        ok: true,
        payload: {
          player_id: player.player_id,
          game_name: g,
          skip_bot: mode.skip_bot,
          ...(paidFrom ? { paid_from_account_id: paidFrom.account_id } : {}),
          ...(username.trim() ? { game_username: username.trim() } : {}),
          ...(all ? { withdraw_all: true } : { requested_amount: amt }),
          ...(bank.trim() ? { bank_name: bank.trim() } : {}),
          ...(account.trim() ? { bank_account_number: account.trim() } : {}),
          ...(newHolder ? { bank_account_holder: holder } : {}),
          ...(remark ? { remark } : {}),
          ...(assign ? { assign_to_me: true } : {}),
        },
      };
    },
    [playerByCode, gameByName, accountByLabel],
  );

  const parseFreeCreditDraft = useCallback(
    (d: string[]): Parsed => {
      const c = COL.freecredit;
      if (parseAssign(d[c.assign] ?? "") === null)
        return { ok: false, error: `Assign to me must be yes or no, not "${d[c.assign]?.trim()}"` };
      const member = d[c.member] ?? "";
      const username = d[c.username] ?? "";
      const product = d[c.product] ?? "";
      const amount = d[c.amount] ?? "";
      const mode = d[c.mode] ?? "";
      const remark = d[c.remark] ?? "";
      const player = playerByCode.get(member.trim().toLowerCase());
      if (!player) return { ok: false, error: `Unknown member code "${member.trim()}"` };
      // The typeahead never offers an archived member, but playerByCode is
      // built from whoever the sheet has hydrated — including members archived
      // since the rows below were booked. Refuse before the row is saved
      // rather than letting the API reject it after the fact.
      if (player.status === "archived") {
        return {
          ok: false,
          error: `"${member.trim()}" is archived — restore the member to book against them`,
        };
      }
      const g = gameByName.get(product.trim().toLowerCase());
      if (!g) return { ok: false, error: `Unknown product "${product.trim()}"` };
      // Mirror the server's check so the row errors before it is sent: the
      // credit must land in an account the player actually holds.
      const hasGame = (player.game_accounts ?? []).some(
        (a) => a.game_name.toLowerCase() === g.toLowerCase(),
      );
      if (!hasGame)
        return { ok: false, error: `${player.username} has no ${g} account linked` };
      const amt = parseAmount(amount);
      if (amt === null || amt <= 0) return { ok: false, error: `Bad amount "${amount}"` };
      const parsedMode = parseMode(mode);
      if (!parsedMode.ok) return parsedMode;
      const skip_bot = parsedMode.skip_bot;
      return {
        ok: true,
        payload: {
          player_id: player.player_id,
          game_name: g,
          ...(username.trim() ? { game_username: username.trim() } : {}),
          amount: amt,
          skip_bot,
          ...(remark.trim() ? { reason: remark.trim() } : {}),
        },
      };
    },
    [playerByCode, gameByName],
  );

  const parseTransferDraft = useCallback(
    (d: string[]): Parsed => {
      const c = COL.transfer;
      const member = d[c.member] ?? "";
      const username = d[c.username] ?? "";
      const from = d[c.from] ?? "";
      const to = d[c.to] ?? "";
      const toUsername = d[c.to_username] ?? "";
      const amount = d[c.amount] ?? "";
      const assign = parseAssign(d[c.assign] ?? "");
      if (assign === null)
        return { ok: false, error: `Assign to me must be yes or no, not "${d[c.assign]?.trim()}"` };
      const player = playerByCode.get(member.trim().toLowerCase());
      if (!player) return { ok: false, error: `Unknown member code "${member.trim()}"` };
      // The typeahead never offers an archived member, but playerByCode is
      // built from whoever the sheet has hydrated — including members archived
      // since the rows below were booked. Refuse before the row is saved
      // rather than letting the API reject it after the fact.
      if (player.status === "archived") {
        return {
          ok: false,
          error: `"${member.trim()}" is archived — restore the member to book against them`,
        };
      }
      const fromGame = gameByName.get(from.trim().toLowerCase());
      if (!fromGame) return { ok: false, error: `Unknown game "${from.trim()}"` };
      const toGame = gameByName.get(to.trim().toLowerCase());
      if (!toGame) return { ok: false, error: `Unknown game "${to.trim()}"` };
      const withinGame = fromGame === toGame;
      if (withinGame) {
        if (!username.trim() || !toUsername.trim())
          return { ok: false, error: `Pick both ${fromGame} IDs — From and To Username` };
        if (username.trim().toLowerCase() === toUsername.trim().toLowerCase())
          return { ok: false, error: "From and To are the same game ID" };
      }
      const all = amount.trim().toLowerCase() === "all";
      const amt = all ? null : parseAmount(amount);
      if (!all && (amt === null || amt <= 0))
        return { ok: false, error: `Bad amount "${amount}" (number or ALL)` };
      const mode = parseMode(d[c.mode]);
      if (!mode.ok) return mode;
      return {
        ok: true,
        payload: {
          player_id: player.player_id,
          from_game: fromGame,
          to_game: toGame,
          skip_bot: mode.skip_bot,
          ...(username.trim() ? { from_game_username: username.trim() } : {}),
          ...(toUsername.trim() ? { to_game_username: toUsername.trim() } : {}),
          ...(all ? { transfer_all: true } : { amount: amt }),
          ...(assign ? { assign_to_me: true } : {}),
        },
      };
    },
    [playerByCode, gameByName],
  );

  /**
   * A typed "Paid From": one of our accounts by label, or "<leader> cash".
   * Blank leaves it unrecorded, as every expense entered before the column.
   */
  const resolvePaidFrom = useCallback(
    (
      raw: string,
    ):
      | { ok: true; account_id?: number; cash_entity_id?: number }
      | { ok: false } => {
      const v = raw.trim();
      if (!v) return { ok: true };
      // Exact first — "MBB 2-ENT · Maybank 562076551494", or "Maybank
      // 562076551494" — then a bare label only when one account carries it. A
      // label two casinos share is never guessed.
      const lower = v.toLowerCase();
      const account =
        bankAccounts.find(
          (a) =>
            accountCell(a).toLowerCase() === lower ||
            `${a.bank_name} ${a.account_number}`.toLowerCase() === lower,
        ) ??
        (() => {
          const byLabel = bankAccounts.filter((a) => (a.label ?? "").trim().toLowerCase() === lower);
          return byLabel.length === 1 ? byLabel[0] : undefined;
        })();
      if (account) return { ok: true, account_id: account.account_id };
      // "<leader> cash" — the suffix is what marks it as cash rather than an
      // account, so a leader named after a bank can't be mistaken for one.
      if (lower.endsWith(` ${CASH_SUFFIX}`)) {
        const name = v.slice(0, -(CASH_SUFFIX.length + 1)).trim().toLowerCase();
        const id = leaderByName.get(name);
        if (id) return { ok: true, cash_entity_id: id };
      }
      return { ok: false };
    },
    [bankAccounts, leaderByName],
  );

  const parseExpenseDraft = useCallback(
    (d: string[]): Parsed => {
      const c = COL.expense;
      if (parseAssign(d[c.assign] ?? "") === null)
        return { ok: false, error: `Assign to me must be yes or no, not "${d[c.assign]?.trim()}"` };
      const date = d[c.date] ?? "";
      const category = d[c.category] ?? "";
      const description = d[c.description] ?? "";
      const amount = d[c.amount] ?? "";
      const company = d[c.company] ?? "";
      const notes = d[c.notes] ?? "";
      const expense_date = date.trim()
        ? parseSheetDate(date)
        : new Date().toISOString().slice(0, 10);
      if (!expense_date) return { ok: false, error: `Bad date "${date.trim()}" (use 31/8/2026)` };
      const cat = category.trim().toLowerCase().replace(/[\s-]+/g, "_");
      if (cat === "salary") return { ok: false, error: SALARY_MOVED };
      if (!(EXPENSE_CATEGORIES as readonly string[]).includes(cat))
        return { ok: false, error: `Unknown category "${category.trim()}"` };
      if (!description.trim()) return { ok: false, error: "Description is required" };
      // As the workbooks write it: 15 is money out, -4.85 is money in — the
      // bank's interest or smart bonus, kept on the same sheet.
      const amt = parseAmount(amount);
      if (amt === null || amt === 0) return { ok: false, error: `Bad amount "${amount}"` };
      let company_entity_id: number | null = null;
      if (company.trim()) {
        const id = companyByName.get(company.trim().toLowerCase());
        if (!id) return { ok: false, error: `Unknown company "${company.trim()}"` };
        company_entity_id = id;
      }
      const paidCell = (d[c.paidfrom] ?? "").trim();
      const paid = resolvePaidFrom(paidCell);
      if (!paid.ok)
        return {
          ok: false,
          error: `Unknown source "${paidCell}" — pick an account, or "<leader> cash"`,
        };
      return {
        ok: true,
        payload: {
          expense_date,
          category: cat,
          description: description.trim(),
          amount: amt,
          company_entity_id,
          ...(paid.account_id ? { paid_from_account_id: paid.account_id } : {}),
          ...(paid.cash_entity_id
            ? { paid_from_cash_entity_id: paid.cash_entity_id }
            : {}),
          ...(notes.trim() ? { notes: notes.trim() } : {}),
        },
      };
    },
    [companyByName, resolvePaidFrom],
  );

  const parseClaimDraft = useCallback(
    (d: string[]): Parsed => {
      const c = COL.claim;
      if (parseAssign(d[c.assign] ?? "") === null)
        return { ok: false, error: `Assign to me must be yes or no, not "${d[c.assign]?.trim()}"` };
      const dateCell = (d[c.date] ?? "").trim();
      const occurred_at = dateCell
        ? parseSheetDate(dateCell)
        : new Date().toISOString().slice(0, 10);
      if (!occurred_at) return { ok: false, error: `Bad date "${dateCell}" (use 31/8/2026)` };

      const claimantCell = (d[c.claimant] ?? "").trim();
      if (!claimantCell) return { ok: false, error: "Say who the company owes" };
      const claimed_by_user_id = leaderByName.get(claimantCell.toLowerCase());
      if (!claimed_by_user_id)
        return { ok: false, error: `Unknown claimant "${claimantCell}" — pick a leader from the list` };

      const companyCell = (d[c.company] ?? "").trim();
      if (!companyCell) return { ok: false, error: "Say which casino owes it" };
      const entity_id = companyByName.get(companyCell.toLowerCase());
      if (!entity_id) return { ok: false, error: `Unknown casino "${companyCell}"` };

      const amt = parseAmount(d[c.amount] ?? "");
      if (amt === null || amt <= 0) return { ok: false, error: `Bad amount "${d[c.amount]}"` };

      const reason = (d[c.reason] ?? "").trim();
      if (!reason) return { ok: false, error: "Say what the money was for" };

      /**
       * The account the money landed in, if we track it. Optional on purpose:
       * a claim can be cash handed to an agent, and a claim with no account is
       * still a debt.
       */
      let paid_into_account_id: number | null = null;
      const intoCell = (d[c.paidinto] ?? "").trim();
      if (intoCell) {
        const account = accountByLabel.get(intoCell.toLowerCase());
        if (!account) return { ok: false, error: `Unknown bank account "${intoCell}"` };
        if (!companyInScope(account.entity_id))
          return { ok: false, error: `${account.bank_name} ${account.account_number} is outside your scope` };
        paid_into_account_id = account.account_id;
      }

      const notes = (d[c.notes] ?? "").trim();
      return {
        ok: true,
        payload: {
          entity_id,
          claimed_by_user_id,
          amount: amt,
          occurred_at,
          reason,
          ...(paid_into_account_id ? { paid_into_account_id } : {}),
          ...(notes ? { notes } : {}),
        },
      };
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [leaderByName, companyByName, accountByLabel, selectedCompanyId, selectedLeaderId],
  );

  const parseLeaderWithdrawalDraft = useCallback(
    (d: string[], editing = false): Parsed => {
      const c = COL.leaderwithdrawal;
      if (parseAssign(d[c.assign] ?? "") === null)
        return { ok: false, error: `Assign to me must be yes or no, not "${d[c.assign]?.trim()}"` };
      const accountCell = (d[c.account] ?? "").trim();
      const account = accountByLabel.get(accountCell.toLowerCase());
      if (!account) return { ok: false, error: `Unknown bank account "${accountCell}"` };
      if (!companyInScope(account.entity_id))
        return { ok: false, error: `${account.bank_name} ${account.account_number} is outside your scope` };
      const amt = parseAmount(d[c.amount] ?? "");
      if (amt === null || amt <= 0) return { ok: false, error: `Bad amount "${d[c.amount]}"` };
      // On an edit the balance already has this row taken out of it; the server
      // re-books and refuses a shortfall itself.
      if (!editing && amt > account.current_balance)
        return { ok: false, error: `Exceeds the account balance (${fmtAmount(account.current_balance)})` };
      const takenCell = (d[c.takenby] ?? "").trim();
      if (!takenCell) return { ok: false, error: "Say who took the cash" };
      /**
       * Who physically took the cash — a person.
       *
       * Sent as a name, not an id: bank_cash_outs.taken_by is the name field
       * the workbook always used ("kc"), while taken_by_entity_id expects a
       * `leader` entity, which a person is not. A leader picked from the list
       * arrives as their full name; anything else typed is kept as written, so
       * a runner who has no login can still be named.
       */
      if (!takenCell) return { ok: false, error: "Say who took the cash" };
      // A casino picked from the list goes as its entity, so it can never be
      // read as a leader's name; a leader or anyone else stays a name.
      const takenKey = takenCell.toLowerCase();
      const takenCasinoId = leaderByName.has(takenKey) ? null : companyByName.get(takenKey) ?? null;
      const dateCell = (d[c.date] ?? "").trim();
      const ymd = dateCell ? parseSheetDate(dateCell) : new Date().toISOString().slice(0, 10);
      if (!ymd) return { ok: false, error: `Bad date "${dateCell}" (use 31/8/2026)` };
      const timeCell = (d[c.time] ?? "").trim();
      const hm = timeCell ? parseSheetTime(timeCell) : null;
      if (timeCell && !hm) return { ok: false, error: `Bad time "${timeCell}" (use 14:30)` };
      const [y, m, day] = ymd.split("-").map(Number);
      // No time typed = now on that date, so the record isn't stamped at midnight.
      const nowD = new Date();
      const occurred = hm
        ? new Date(y, m - 1, day, hm[0], hm[1])
        : new Date(y, m - 1, day, nowD.getHours(), nowD.getMinutes());
      if (occurred.getTime() > Date.now() + 5 * 60_000)
        return { ok: false, error: "The withdrawal time can't be in the future" };
      const notes = (d[c.notes] ?? "").trim();
      return {
        ok: true,
        payload: {
          account_id: account.account_id,
          amount: amt,
          taken_by: takenCell,
          taken_by_entity_id: takenCasinoId,
          occurred_at: occurred.toISOString(),
          ...(notes ? { notes } : {}),
        },
      };
    },
    [accountByLabel, companyInScope, leaderByName, companyByName],
  );

  /**
   * A typed end: the word "cash", one of our accounts by label, or blank for
   * an end nobody recorded. Matched on label first, then on "bank number", so
   * either spelling from the dropdown resolves.
   */
  const resolveTransferEnd = useCallback(
    (
      raw: string,
      leaderId: number,
    ): { ok: true; account_id?: number; cash?: boolean; bank?: boolean } | { ok: false } => {
      const v = raw.trim();
      if (!v) return { ok: true };
      if (v.toLowerCase() === CASH.toLowerCase()) return { ok: true, cash: true };
      if (v.toLowerCase() === BANK_TRANSFER.toLowerCase()) return { ok: true, bank: true };
      // The full "label · bank number" names exactly one account; a bare label
      // or number, typed or pasted, can name several.
      const exact = transferAccounts.find((a) => accountCell(a).toLowerCase() === v.toLowerCase());
      if (exact) return { ok: true, account_id: exact.account_id };
      const named = transferAccounts.filter(
        (a) =>
          (a.label ?? "").trim().toLowerCase() === v.toLowerCase() ||
          `${a.bank_name} ${a.account_number}`.toLowerCase() === v.toLowerCase(),
      );
      // Labels repeat across casinos ("BSN 2"), so the leader on this side of
      // the row picks which one was meant.
      const hit = named.find((a) => heldByLeader(leaderId, a)) ?? named[0];
      return hit ? { ok: true, account_id: hit.account_id } : { ok: false };
    },
    [transferAccounts, heldByLeader],
  );

  const parseLeaderTransferDraft = useCallback(
    (d: string[]): Parsed => {
      const c = COL.leadertransfer;
      if (parseAssign(d[c.assign] ?? "") === null)
        return { ok: false, error: `Assign to me must be yes or no, not "${d[c.assign]?.trim()}"` };
      const fromCell = (d[c.from] ?? "").trim();
      const toCell = (d[c.to] ?? "").trim();
      const fromId = leaderByName.get(fromCell.toLowerCase());
      if (!fromId) return { ok: false, error: `Unknown leader "${fromCell}"` };
      const toId = leaderByName.get(toCell.toLowerCase());
      if (!toId) return { ok: false, error: `Unknown leader "${toCell}"` };
      const amt = parseAmount(d[c.amount] ?? "");
      if (amt === null || amt <= 0) return { ok: false, error: `Bad amount "${d[c.amount]}"` };
      const note = (d[c.note] ?? "").trim();
      const fromEndCell = (d[c.fromaccount] ?? "").trim();
      const toEndCell = (d[c.toaccount] ?? "").trim();
      const fromEnd = resolveTransferEnd(fromEndCell, fromId);
      if (!fromEnd.ok)
        return { ok: false, error: `Unknown account "${fromEndCell}" — pick one from the list, Cash or Bank Transfer` };
      const toEnd = resolveTransferEnd(toEndCell, toId);
      if (!toEnd.ok)
        return { ok: false, error: `Unknown account "${toEndCell}" — pick one from the list, Cash or Bank Transfer` };
      /**
       * The casino each end is for. Blank is allowed here: the server fills it
       * from the account named or the leader's only casino, and says so when a
       * leader with several needs one picked. Refusing blank on the sheet
       * would make every row keyed before the column existed uneditable.
       */
      const casinoOf = (cell: string, leaderId: number, side: string) => {
        const name = cell.trim().toLowerCase();
        if (!name) return { ok: true as const, id: undefined };
        const hit = (leaderCasinos[leaderId] ?? []).find((x) => x.name.trim().toLowerCase() === name);
        return hit
          ? { ok: true as const, id: hit.id }
          : { ok: false as const, error: `${side} Casino "${cell.trim()}" is not one that leader runs — pick from the list` };
      };
      const fromCasino = casinoOf(d[c.fromcasino] ?? "", fromId, "From");
      if (!fromCasino.ok) return { ok: false, error: fromCasino.error };
      const toCasino = casinoOf(d[c.tocasino] ?? "", toId, "To");
      if (!toCasino.ok) return { ok: false, error: toCasino.error };
      // One leader moving money to themselves is fine — bank to cash, cash to
      // bank, one account to another — as long as the two ends differ. Same
      // leader, same end moves nothing.
      if (
        fromId === toId &&
        ((fromEnd.account_id != null && fromEnd.account_id === toEnd.account_id) ||
          (fromEnd.cash && toEnd.cash) ||
          (fromEnd.bank && toEnd.bank) ||
          (!fromEndCell && !toEndCell))
      ) {
        return {
          ok: false,
          error: `${fromCell} to themselves needs two different ends — account to account, or account to Cash`,
        };
      }
      return {
        ok: true,
        payload: {
          from_leader_user_id: fromId,
          to_leader_user_id: toId,
          amount: amt,
          ...(fromEnd.account_id ? { from_account_id: fromEnd.account_id } : {}),
          ...(fromEnd.cash ? { from_cash: true } : {}),
          ...(fromEnd.bank ? { from_bank_transfer: true } : {}),
          ...(toEnd.account_id ? { to_account_id: toEnd.account_id } : {}),
          ...(toEnd.cash ? { to_cash: true } : {}),
          ...(toEnd.bank ? { to_bank_transfer: true } : {}),
          ...(fromCasino.id ? { from_company_entity_id: fromCasino.id } : {}),
          ...(toCasino.id ? { to_company_entity_id: toCasino.id } : {}),
          ...(note ? { note } : {}),
        },
      };
    },
    [leaderByName, resolveTransferEnd, leaderCasinos],
  );

  // Rebates aren't typed in — they're generated on the Rebates page.
  const parseRebateDraft = useCallback(
    (): Parsed => ({ ok: false, error: "Rebates are generated on the Rebates page, not typed here" }),
    [],
  );

  const parseByTab = useMemo<Record<TabKey, (d: string[]) => Parsed>>(
    () => ({
      deposit: parseDepositDraft,
      withdrawal: parseWithdrawalDraft,
      freecredit: parseFreeCreditDraft,
      transfer: parseTransferDraft,
      leaderwithdrawal: parseLeaderWithdrawalDraft,
      rebate: parseRebateDraft,
      leadertransfer: parseLeaderTransferDraft,
      expense: parseExpenseDraft,
      claim: parseClaimDraft,
    }),
    [
      parseDepositDraft, parseWithdrawalDraft, parseFreeCreditDraft, parseTransferDraft,
      parseLeaderWithdrawalDraft, parseRebateDraft, parseLeaderTransferDraft,
      parseExpenseDraft, parseClaimDraft,
    ],
  );

  /**
   * Saved rows that edit by re-reading the whole row.
   *
   * These sheets had no in-place editing at all. Rather than a hand-written
   * branch per column, an edit swaps the one cell into the row as it reads now
   * and runs it through the same parser a new entry goes through — so a saved
   * row is held to exactly the rules a new one is. The two readings are then
   * diffed and only what changed is sent; a field that drops out (a cleared
   * note) goes as null. The server re-books whatever money the change moves.
   *
   * Status is not an entry column, so each sheet says how its words map onto
   * the server's; Date/Time on a leader settlement map onto its created_at.
   */
  const REPARSE_EDIT = useMemo<
    Partial<
      Record<
        TabKey,
        {
          url: (id: number) => string;
          manual: (id: number) => boolean;
          status?: (v: string) => Record<string, unknown> | string;
          /** Columns that stay read-only even on a manual row. */
          locked?: string[];
          /** Date and Time are two halves of one timestamp, sent as this field. */
          stampField?: string;
        }
      >
    >
  >(
    () => ({
      expense: { url: (id) => `/api/expenses/${id}`, manual: () => true },
      leaderwithdrawal: {
        url: (id) => `/api/bank-accounts/cash-outs/${id}`,
        manual: () => true,
        status: (v) =>
          /^debited|active$/i.test(v)
            ? { status: "active" }
            : /^reversed?$/i.test(v)
              ? { status: "reversed" }
              : `Status is Debited or Reversed, not "${v}"`,
      },
      leadertransfer: {
        url: (id) => `/api/leader-transfers/${id}`,
        manual: () => true,
        stampField: "created_at",
      },
      // Manual means typed by a person and never handed to the agent; a rebate
      // payout's member and amount are the rebate's, which the server enforces.
      freecredit: {
        url: (id) => `/api/free-credits/${id}`,
        manual: (id) => {
          const f = freeCredits.find((x) => x.transaction_id === id);
          return !!f && f.source === "manual" && f.game_transfer_id == null;
        },
        // A manual free credit is credited by construction — undoing one is Delete.
        locked: ["mode", "status"],
        stampField: "created_at",
      },
      transfer: {
        url: (id) => `/api/game-transfers/${id}`,
        manual: (id) => {
          // The range rows too — the store holds only the newest 200.
          const t =
            ((rangeRows.transfer?.rows ?? []) as GameTransfer[]).find((x) => x.transfer_id === id) ??
            gameTransfers.find((x) => x.transfer_id === id);
          return !!t && t.skip_bot === true && (t.status === "completed" || t.status === "failed");
        },
        locked: ["mode"],
        stampField: "created_at",
        status: (v) => {
          const st = v.toLowerCase();
          return st === "completed" || st === "failed"
            ? { status: st }
            : `Status is Completed or Failed, not "${v}"`;
        },
      },
      claim: {
        url: (id) => `/api/claims/${id}`,
        manual: () => true,
        status: (v) => {
          const st = v.toLowerCase();
          return ["outstanding", "settled", "cancelled"].includes(st)
            ? { status: st }
            : `Status is outstanding, settled or cancelled, not "${v}"`;
        },
      },
    }),
    [freeCredits, gameTransfers, rangeRows.transfer],
  );

  const editByReparse = useCallback(
    async (rowIndex: number, colIndex: number, value: string) => {
      const cfg = REPARSE_EDIT[tab];
      const row = rows[rowIndex];
      const id = Number(row?.id);
      if (!cfg || !row || !Number.isFinite(id)) return;
      const cols = COL[tab] as Record<string, number | undefined>;
      const v = value.trim();
      if (v === (row.cells[colIndex] ?? "").trim()) return;

      let patch: Record<string, unknown>;
      if (colIndex === cols.status) {
        const st = cfg.status?.(v);
        if (st === undefined) return;
        if (typeof st === "string") return void toast.error(st);
        patch = st;
      } else if (cfg.stampField && (colIndex === cols.date || colIndex === cols.time)) {
        // A settlement has one timestamp; the two cells are halves of it.
        const dateCell = colIndex === cols.date ? v : row.cells[cols.date!];
        const timeCell = colIndex === cols.time ? v : row.cells[cols.time!];
        const ymd = parseSheetDate(dateCell ?? "");
        const hm = parseSheetTime(timeCell ?? "");
        if (!ymd) return void toast.error(`Bad date "${dateCell}" (use 31/8/2026)`);
        if (!hm) return void toast.error(`Bad time "${timeCell}" (use 14:30)`);
        const [y, m, d] = ymd.split("-").map(Number);
        patch = { [cfg.stampField]: new Date(y, m - 1, d, hm[0], hm[1]).toISOString() };
      } else {
        // The claim cell shows a name, which no parser reads as yes/no.
        const before = row.cells.map((c, i) => (i === cols.assign ? "" : c));
        const after = before.map((c, i) => (i === colIndex ? value : c));
        const parse = tab === "leaderwithdrawal"
          ? (d: string[]) => parseLeaderWithdrawalDraft(d, true)
          : parseByTab[tab];
        const next = parse(after);
        if (!next.ok) return void toast.error(next.error);
        const prev = parse(before);
        patch = {};
        if (prev.ok) {
          for (const [k, val] of Object.entries(next.payload)) {
            if (JSON.stringify(val) !== JSON.stringify(prev.payload[k])) patch[k] = val;
          }
          for (const k of Object.keys(prev.payload)) if (!(k in next.payload)) patch[k] = null;
        } else {
          // The row as saved no longer passes on its own (an account since
          // deactivated, say) — send the whole corrected reading.
          patch = next.payload;
        }
        // A leader settlement's two ends are each one choice: send both halves —
        // and only for the end whose cell was edited. Labels repeat across
        // casinos, so re-reading an untouched account cell under a different
        // leader could quietly land on another casino's account.
        if (tab === "leadertransfer") {
          // A casino is sent only from its own cell; the server re-reads it
          // when that end's leader or account changes.
          for (const end of ["from", "to"] as const) {
            const key = `${end}_company_entity_id`;
            if (colIndex !== cols[`${end}casino`]) delete patch[key];
            else patch[key] = next.payload[key] ?? null;
          }
          for (const end of ["from", "to"] as const) {
            const keys = [`${end}_account_id`, `${end}_cash`, `${end}_bank_transfer`];
            if (colIndex !== cols[`${end}account`]) {
              for (const k of keys) delete patch[k];
            } else if (keys.some((k) => k in patch)) {
              patch[`${end}_account_id`] = next.payload[`${end}_account_id`] ?? null;
              patch[`${end}_cash`] = next.payload[`${end}_cash`] ?? false;
              patch[`${end}_bank_transfer`] = next.payload[`${end}_bank_transfer`] ?? false;
            }
          }
        }
        // An expense's source is one choice in two fields, same as above.
        if (tab === "expense" && ("paid_from_account_id" in patch || "paid_from_cash_entity_id" in patch)) {
          patch.paid_from_account_id = next.payload.paid_from_account_id ?? null;
          patch.paid_from_cash_entity_id = next.payload.paid_from_cash_entity_id ?? null;
        }
        if (!Object.keys(patch).length) return;
      }

      const res = await fetch(cfg.url(id), {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
      });
      const data = (await res.json().catch(() => null)) as { error?: string } | null;
      if (!res.ok) {
        toast.error(data?.error ?? "Could not save the change");
        return;
      }
      void reloadRows(tab, { ids: [id] });
      void refresh();
    },
    [tab, rows, REPARSE_EDIT, parseByTab, parseLeaderWithdrawalDraft, reloadRows, refresh],
  );
  const parseDraft = parseByTab[tab];
  // The parsers as of the latest render, for a save that waited on a lookup.
  const parseByTabRef = useRef(parseByTab);
  useLayoutEffect(() => {
    parseByTabRef.current = parseByTab;
  }, [parseByTab]);

  const draftKey = useCallback((d: string[]) => `${tab}:${d.join(" ")}`, [tab]);

  const draftStatus = useCallback(
    (d: string[]): DraftStatus => {
      if (isBlankDraft(tab, d)) return { state: "empty" };
      const rejected = commitErrors.get(draftKey(d));
      if (rejected) return { state: "error", message: rejected };
      const parsed = parseDraft(d);
      return parsed.ok
        ? { state: "ready" }
        : { state: "error", message: parsed.error };
    },
    [tab, parseDraft, commitErrors, draftKey],
  );

  const readyCount = useMemo(
    () => drafts.filter((d) => draftStatus(d).state === "ready").length,
    [drafts, draftStatus],
  );

  // ---- in-place edits & workflow actions on saved rows ----

  /**
   * Every transfer the sheet can show, by id: the range rows as well as the
   * store's slice, which holds only the newest 200 across every casino. With
   * the slice alone, selecting an older row selected nothing, and Delete and
   * Retry never appeared for it — the same reason depositById merges both.
   */
  const transferByIdMap = useMemo(() => {
    const m = new Map<number, GameTransfer>();
    for (const t of (rangeRows.transfer?.rows ?? []) as GameTransfer[]) m.set(t.transfer_id, t);
    for (const t of gameTransfers) m.set(t.transfer_id, t);
    return m;
  }, [gameTransfers, rangeRows.transfer]);
  const claimById = useMemo(() => {
    const m = new Map<number, Claim>();
    for (const c of claims) m.set(c.claim_id, c);
    return m;
  }, [claims]);
  const expenseById = useMemo(() => {
    const m = new Map<number, Expense>();
    for (const e of expenses) m.set(e.expense_id, e);
    return m;
  }, [expenses]);

  /** Columns of a saved deposit row that edit in place, while it still can. */
  const DEPOSIT_EDITABLE_COLS = useMemo(
    () =>
      new Set([
        COL.deposit.member,
        COL.deposit.product,
        COL.deposit.username,
        COL.deposit.amount,
        COL.deposit.bonuspct,
        COL.deposit.bank,
      ]),
    [],
  );
  /** The same for a withdrawal, which is only correctable before the pull. */
  const WITHDRAWAL_EDITABLE_COLS = useMemo(
    () =>
      new Set([
        COL.withdrawal.product,
        COL.withdrawal.username,
        COL.withdrawal.amount,
        COL.withdrawal.bank,
        COL.withdrawal.account,
      ]),
    [],
  );

  /**
   * Statuses a deposit can still be corrected in.
   *
   * "processing" belongs here: manual deposits are auto-approved on save, so
   * that is where a freshly typed row lands, and leaving it out made every new
   * row read-only the moment it was entered. No money has moved in any of
   * these — it books at completion.
   */
  const DEPOSIT_EDITABLE_STATUS = useMemo(
    () => new Set(["pending_match", "matched", "pending", "approved", "processing"]),
    [],
  );
  /** The saved sheets whose rows carry a claim — their Assign cell edits in place. */
  const ASSIGNABLE_TABS = useMemo(() => new Set<TabKey>(["deposit", "withdrawal", "transfer"]), []);
  const assignColOf = useCallback(
    (t: TabKey): number | undefined =>
      ASSIGNABLE_TABS.has(t) ? (COL[t] as Record<string, number | undefined>).assign : undefined,
    [ASSIGNABLE_TABS],
  );
  /**
   * Who holds a saved row, if anyone. Only the sheets that carry a claim.
   */
  const ownerOf = useCallback(
    (rowIndex: number): number | null | undefined => {
      const id = Number(rows[rowIndex]?.id);
      if (tab === "deposit") return depositById.get(id)?.assigned_to_user_id ?? null;
      if (tab === "withdrawal") return withdrawalById.get(id)?.assigned_to_user_id ?? null;
      if (tab === "transfer")
        return transferByIdMap.get(id)?.assigned_to_user_id ?? null;
      return undefined;                   // this sheet has no claims
    },
    [tab, rows, depositById, withdrawalById, transferByIdMap],
  );

  const committedEditable = useCallback(
    (rowIndex: number, colIndex: number): boolean => {
      if (isViewer) return false;
      if (colIndex === COL[tab].id) return false;

      /**
       * Any manual row's cells edit in place, whoever holds it.
       *
       * The claim used to lock a colleague's row read-only. The desk asked for
       * corrections to be open to anyone instead — the claim still decides who
       * approves, pulls, rejects and deletes, and every edit is logged with
       * who made it. The claim cell itself stays the way in and out: it opens
       * on an unheld row (to take it) and on your own (to release it); a
       * company leader may also take or release a colleague's.
       */
      const owner = ownerOf(rowIndex);
      if (colIndex === assignColOf(tab)) {
        if (owner === undefined) return true;
        const mine = owner !== null && owner === me?.user_id;
        return owner === null || mine || me?.role === "company_leader";
      }
      const reparse = REPARSE_EDIT[tab];
      if (reparse) {
        const cols = COL[tab] as Record<string, number | undefined>;
        if (colIndex === cols.assign) return false;
        if (reparse.locked?.some((k) => cols[k] === colIndex)) return false;
        return reparse.manual(Number(rows[rowIndex]?.id));
      }
      if (tab === "deposit") {
        const dep = depositById.get(Number(rows[rowIndex]?.id));
        if (!dep) return false;
        // A manual row is the desk's own record: every typed cell and its
        // status correct in place, at any status — the server re-books.
        if (dep.skip_bot) {
          return (
            DEPOSIT_EDITABLE_COLS.has(colIndex) ||
            colIndex === COL.deposit.status ||
            colIndex === COL.deposit.date ||
            colIndex === COL.deposit.time ||
            colIndex === COL.deposit.remark
          );
        }
        if (!DEPOSIT_EDITABLE_COLS.has(colIndex)) return false;
        // An auto row's amount and bank are the bank statement's, not ours.
        if (!dep.skip_bot && (colIndex === COL.deposit.amount || colIndex === COL.deposit.bank)) {
          return false;
        }
        if (DEPOSIT_EDITABLE_STATUS.has(dep.status)) return true;
        // A completed row a person entered is still correctable: the server
        // unwinds the credit it booked and lays down the new one. A row the
        // agent completed is its own record of what happened at the provider,
        // so it stays frozen — and so does a failed one, which booked nothing.
        return dep.status === "completed" && !!dep.skip_bot;
      }
      if (tab === "withdrawal") {
        const w = withdrawalById.get(Number(rows[rowIndex]?.id));
        if (!w) return false;
        // A manual row: every typed cell, Paid From and status, at any status
        // — the server undoes and re-lays the pull and the payout.
        if (w.skip_bot) {
          const c = COL.withdrawal;
          return (
            WITHDRAWAL_EDITABLE_COLS.has(colIndex) ||
            [c.member, c.holder, c.paidfrom, c.status, c.date, c.time, c.remark2].includes(colIndex)
          );
        }
        if (!WITHDRAWAL_EDITABLE_COLS.has(colIndex)) return false;
        if (w.status === "requested") return true;
        // A manual row is created already pulled, so it stays correctable —
        // the server re-books the float and the wallet. The agent's own pulls
        // stay as the agent reported them, and a paid row has left a bank.
        return w.status === "credits_pulled" && !!w.skip_bot;
      }
      return false;
    },
    [
      tab,
      REPARSE_EDIT,
      isViewer,
      me,
      ownerOf,
      DEPOSIT_EDITABLE_COLS,
      DEPOSIT_EDITABLE_STATUS,
      WITHDRAWAL_EDITABLE_COLS,
      depositById,
      withdrawalById,
      rows,
      assignColOf,
    ],
  );

  /** A row's Date and Time cells are two halves of one timestamp; given the edited half, the instant. */
  const stampFrom = (
    cells: string[],
    cols: { date: number; time: number },
    colIndex: number,
    value: string,
  ): { ok: true; iso: string } | { ok: false; error: string } => {
    const dateCell = colIndex === cols.date ? value : cells[cols.date] ?? "";
    const timeCell = colIndex === cols.time ? value : cells[cols.time] ?? "";
    const ymd = parseSheetDate(dateCell);
    if (!ymd) return { ok: false, error: `Bad date "${dateCell}" (use 31/8/2026)` };
    const hm = parseSheetTime(timeCell);
    if (!hm) return { ok: false, error: `Bad time "${timeCell}" (use 14:30)` };
    const [y, m, d] = ymd.split("-").map(Number);
    return { ok: true, iso: new Date(y, m - 1, d, hm[0], hm[1]).toISOString() };
  };

  /**
   * The Remark cell reads remark · correction trail · name, but only the remark
   * is the desk's to type — so that is what the editor opens with.
   */
  const committedEditValue = useCallback(
    (rowIndex: number, colIndex: number): string | undefined => {
      const id = Number(rows[rowIndex]?.id);
      if (tab === "deposit" && colIndex === COL.deposit.remark) {
        return depositById.get(id)?.remark ?? "";
      }
      if (tab === "withdrawal" && colIndex === COL.withdrawal.remark2) {
        return withdrawalById.get(id)?.remark ?? "";
      }
      return undefined;
    },
    [tab, rows, depositById, withdrawalById],
  );

  /**
   * "+ Add game account" on a login cell: link the login typed in the cell to
   * the row's member under the row's game, then put it in the cell.
   *
   * The member is mid-transaction with a login the CRM hasn't seen — a fresh
   * kiosk account, or one the import never carried. Until now that meant
   * leaving the sheet for the member's page. The typed text is the login, so
   * there's no extra form: type it, pick the row, done.
   */
  const commitEditRef = useRef<
    ((rowIndex: number, colIndex: number, value: string) => Promise<void>) | null
  >(null);
  const addGameAccount = useCallback(
    async ({ draftIndex, rowIndex, colIndex, typed }: {
      draftIndex: number | null;
      rowIndex: number;
      colIndex: number;
      typed: string;
    }) => {
      const pair = LOGIN_PAIRS[tab].find((x) => x.userCol === colIndex);
      const memberCol = (COL[tab] as Record<string, number | undefined>).member;
      if (!pair || memberCol === undefined) return;
      const cells = draftIndex !== null ? drafts[draftIndex] : rows[rowIndex]?.cells;
      const pl = playerByCode.get(cells?.[memberCol]?.trim().toLowerCase() ?? "");
      const game = cells?.[pair.gameCol]?.trim() ?? "";
      const login = typed.trim();
      if (!pl) return void toast.error("Fill Member Code first — the login is linked to that member");
      if (!game) return void toast.error("Fill the game first — the login is linked under it");
      if (!login) {
        return void toast.error("Type the new login in the cell, then pick + Add game account");
      }
      const accounts = pl.game_accounts ?? [];
      const held = accounts.some(
        (a) =>
          a.game_name.toLowerCase() === game.toLowerCase() &&
          a.game_username.toLowerCase() === login.toLowerCase(),
      );
      if (!held) {
        const res = await fetch(`/api/players/${pl.player_id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            game_accounts: linkGameAccount(accounts, { game_name: game, game_username: login }),
          }),
        });
        const data = (await res.json().catch(() => null)) as
          | { error?: string; player?: Player }
          | null;
        if (!res.ok || !data?.player) {
          return void toast.error(data?.error ?? "Could not add the game account");
        }
        const saved = data.player;
        useStore.setState((st) => ({
          players: st.players.map((x) => (x.player_id === saved.player_id ? { ...x, ...saved } : x)),
        }));
        toast.success(`${game} login ${login} linked to ${pl.username}`);
      }
      // Into the cell that asked: a draft takes it directly, a saved row edits.
      if (draftIndex !== null) {
        setDraftsByTab((prev) => {
          const list = [...prev[tab]];
          const row = [...(list[draftIndex] ?? [])];
          row[colIndex] = login;
          list[draftIndex] = row;
          return { ...prev, [tab]: list };
        });
      } else {
        await commitEditRef.current?.(rowIndex, colIndex, login);
      }
    },
    [tab, drafts, rows, playerByCode],
  );

  const onSuggestionAction = useCallback(
    ({ draftIndex, rowIndex, colIndex, value, typed }: {
      draftIndex: number | null;
      rowIndex: number;
      colIndex: number;
      value: string;
      typed: string;
    }) => {
      if (value === ADD_GAME_ACCOUNT) {
        void addGameAccount({ draftIndex, rowIndex, colIndex, typed });
        return;
      }
      if (value !== NEW_PLAYER) return;
      openCreatePlayer(draftIndex === null ? null : { draftIndex, col: colIndex }, typed);
    },
    [openCreatePlayer, addGameAccount],
  );

  const onCommittedEdit = useCallback(
    async (rowIndex: number, colIndex: number, value: string) => {
      if (colIndex === assignColOf(tab)) {
        // The cell shows "Yes" / a colleague's name / blank; what's typed is
        // yes or no. A name typed back in is a no-op, not an error.
        const want = parseAssign(value);
        if (want === null) {
          const trimmed = value.trim();
          if (trimmed && trimmed !== (rows[rowIndex]?.cells[colIndex] ?? "")) {
            toast.error(`Assign to me takes yes or no, not "${trimmed}"`);
          }
          return;
        }
        const id = Number(rows[rowIndex]?.id);
        if (!Number.isFinite(id)) return;
        const res = await setAssignment({
          kind: tab === "deposit" ? "deposit" : tab === "withdrawal" ? "withdrawal" : "game_transfer",
          id,
          assign: want,
        });
        if (!res.ok) toast.error(res.error ?? (want ? "Could not claim the row" : "Could not release the row"));
        return;
      }
      if (REPARSE_EDIT[tab]) {
        await editByReparse(rowIndex, colIndex, value);
        return;
      }
      // ── withdrawals ─────────────────────────────────────────────────────
      if (tab === "withdrawal") {
        const w = withdrawalById.get(Number(rows[rowIndex]?.id));
        if (!w) return;
        const v = value.trim();
        const c = COL.withdrawal;
        let patch: Record<string, unknown> | null = null;

        /**
         * The holder isn't the withdrawal's — it is the name on the member's
         * saved account the money goes to, and the cell reads it from there.
         * So the edit lands on the member: that account's holder is corrected,
         * or, if the member has no such account saved yet, it is added.
         */
        if (colIndex === c.holder) {
          const pl = playerById.get(w.player_id);
          if (!pl) return void toast.error("That member isn't loaded — refresh and try again");
          if (!v) return void toast.error("Type the account holder's name");
          const accounts = [...(pl.bank_accounts ?? [])];
          // Imported rows often carry the account number with no bank name, so
          // the number is what is required; the bank comes along if there is one.
          const cells = rows[rowIndex]?.cells ?? [];
          const number = (w.bank_account_number ?? cells[c.account] ?? "").trim();
          const bankName = (w.bank_name ?? cells[c.bank] ?? "").trim();
          // By number only: falling back to the bank name would rename the
          // holder on a different account the member has at the same bank.
          const current = number
            ? accounts.find((acc) => acc.account_number.trim() === number)
            : undefined;
          if (current) {
            const i = accounts.indexOf(current);
            accounts[i] = { ...current, account_holder: v };
          } else if (number) {
            accounts.push({ bank_name: bankName, account_number: number, account_holder: v });
          } else {
            return void toast.error("Fill Bank Account first — the holder is saved against it");
          }
          const res = await fetch(`/api/players/${pl.player_id}`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ bank_accounts: accounts }),
          });
          const data = (await res.json().catch(() => null)) as
            | { error?: string; player?: Player }
            | null;
          if (!res.ok || !data?.player) {
            return void toast.error(data?.error ?? "Could not save the holder");
          }
          // The cell reads the holder off the store's copy of the member, which
          // a state refresh doesn't reload — so put the saved member there.
          const saved = data.player;
          useStore.setState((st) => ({
            players: st.players.map((x) => (x.player_id === saved.player_id ? { ...x, ...saved } : x)),
          }));
          toast.success(`Holder saved to ${saved.username}'s bank accounts`);
          return;
        }

        // Paid From: naming it on a pulled row pays it; changing it on a paid
        // row moves the deduction; blanking it is refused server-side unless
        // the status goes back to Credits pulled.
        if (colIndex === c.paidfrom) {
          if (!v) {
            patch = { paid_from_account_id: null };
          } else {
            const account = accountByLabel.get(
              v.toLowerCase(),
              playerById.get(w.player_id)?.company_entity_id,
            );
            if (!account) {
              toast.error(`"${v}" is not one of our accounts — pick one from the list`);
              return;
            }
            patch = { paid_from_account_id: account.account_id };
          }
        } else if (colIndex === c.remark2) {
          patch = { remark: v || null };
        } else if (colIndex === c.member) {
          const pl = playerByCode.get(v.toLowerCase());
          if (!pl) return void toast.error(`Unknown member code "${v}" — not changed`);
          if (pl.status === "archived") return void toast.error(`"${v}" is archived — not changed`);
          patch = { player_id: pl.player_id };
        } else if (colIndex === c.status) {
          const st = v.toLowerCase().replace(/[\s-]+/g, "_");
          if (!["credits_pulled", "paid", "failed"].includes(st)) {
            return void toast.error(`Status is Credits pulled, Paid or Failed, not "${v}"`);
          }
          patch = { status: st };
        } else if (colIndex === c.date || colIndex === c.time) {
          const stamp = stampFrom(rows[rowIndex]?.cells ?? [], c, colIndex, v);
          if (!stamp.ok) return void toast.error(stamp.error);
          patch = { created_at: stamp.iso };
        }

        if (colIndex === c.product) {
          const g = gameByName.get(v.toLowerCase());
          if (!g) {
            toast.error(`Unknown product "${v}" — game not changed`);
            return;
          }
          patch = { game_name: g };
        } else if (colIndex === c.username) {
          const game = gameOfLogin(w.player_id, v, w.game_name);
          patch = {
            game_username: v || null,
            ...(game && game !== w.game_name ? { game_name: game } : {}),
          };
        } else if (colIndex === c.amount) {
          const amt = parseAmount(v);
          if (amt === null || amt <= 0) {
            toast.error(`Bad amount "${v}"`);
            return;
          }
          patch = { requested_amount: amt };
        } else if (colIndex === c.bank) {
          patch = { bank_name: v || null };
        } else if (colIndex === c.account) {
          patch = { bank_account_number: v || null };
        }
        if (!patch) return;

        const res = await fetch(`/api/withdrawals/${w.withdrawal_id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(patch),
        });
        const data = (await res.json().catch(() => null)) as
          | { error?: string; withdrawal?: Withdrawal }
          | null;
        if (!res.ok) {
          toast.error(data?.error ?? "Could not edit the withdrawal");
          return;
        }
        // Put the saved row in both places the sheet reads from, rather than
        // awaiting a full /api/state — that round trip is seconds, the PATCH
        // is milliseconds.
        const saved = data?.withdrawal;
        if (saved) {
          const id = w.withdrawal_id;
          patchRangeRow<Withdrawal>("withdrawal", (r) => r.withdrawal_id === id, (r) => ({ ...r, ...saved }));
          useStore.setState((st) => ({
            withdrawals: st.withdrawals.map((x) => (x.withdrawal_id === id ? { ...x, ...saved } : x)),
          }));
        } else {
          void reloadRows("withdrawal", { ids: [w.withdrawal_id] });
        }
        useStore.getState().refreshSoon();
        return;
      }

      // ── deposits ────────────────────────────────────────────────────────
      const dep = depositById.get(Number(rows[rowIndex]?.id));
      if (!dep) return;
      /**
       * The store only updates its own newest-500 slice, and the sheet draws
       * the range fetch — so without this an edit showed up only on the next
       * poll. Guess on the range row now, take the server's row after.
       */
      const updateDepositDraft = async (depositId: number, patch: DepositPatch) => {
        const match = (r: Deposit) => r.deposit_id === depositId;
        patchRangeRow<Deposit>("deposit", match, (r) =>
          applyDepositPatch(r, patch, useStore.getState().players),
        );
        const res = await updateDeposit(depositId, patch);
        if (res.deposit) {
          const saved = res.deposit;
          patchRangeRow<Deposit>("deposit", match, (r) => ({ ...r, ...saved }));
        } else if (!res.ok) {
          void reloadRows("deposit", { ids: [depositId] });
        }
        return res;
      };
      const v = value.trim();
      /**
       * Correcting a completed row unwinds the credit it booked. When the
       * player has already spent some of it the wallet lands below zero, and
       * the server says so — that is the desk's cue to sync the kiosk, so it
       * gets its own line rather than being folded into a quiet success.
       */
      const report = (res: MutationResult, fallback: string) => {
        if (!res.ok) toast.error(res.error ?? fallback);
        else if (res.warning) toast.warning(res.warning, { duration: 10_000 });
      };
      if (
        colIndex === COL.deposit.status ||
        colIndex === COL.deposit.date ||
        colIndex === COL.deposit.time ||
        colIndex === COL.deposit.remark
      ) {
        let body: Record<string, unknown>;
        if (colIndex === COL.deposit.remark) {
          body = { remark: v || null };
        } else if (colIndex === COL.deposit.status) {
          const st = v.toLowerCase();
          if (st !== "completed" && st !== "failed") {
            return void toast.error(`Status is Completed or Failed, not "${v}"`);
          }
          body = { status: st };
        } else {
          const stamp = stampFrom(rows[rowIndex]?.cells ?? [], COL.deposit, colIndex, v);
          if (!stamp.ok) return void toast.error(stamp.error);
          body = { deposit_date: stamp.iso, deposit_time_known: true };
        }
        const res = await fetch(`/api/deposits/${dep.deposit_id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        const data = (await res.json().catch(() => null)) as
          | { error?: string; warning?: string }
          | null;
        if (!res.ok) toast.error(data?.error ?? "Could not change the deposit");
        else if (data?.warning) toast.warning(data.warning, { duration: 10_000 });
        void reloadRows("deposit", { ids: [dep.deposit_id] });
        useStore.getState().refreshSoon();
        return;
      }
      if (colIndex === COL.deposit.member) {
        const pl = playerByCode.get(v.toLowerCase());
        if (!pl) {
          toast.error(`Unknown member code "${v}" — player not changed`);
          return;
        }
        if (pl.status === "archived") {
          toast.error(`"${v}" is archived — player not changed`);
          return;
        }
        const res = await updateDepositDraft(dep.deposit_id, { player_id: pl.player_id });
        report(res, "Failed to assign player");
      } else if (colIndex === COL.deposit.product) {
        if (!v) {
          const res = await updateDepositDraft(dep.deposit_id, { selected_game: null });
          report(res, "Failed to clear game");
          return;
        }
        const g = gameByName.get(v.toLowerCase());
        if (!g) {
          toast.error(`Unknown product "${v}" — game not changed`);
          return;
        }
        const res = await updateDepositDraft(dep.deposit_id, { selected_game: g });
        report(res, "Failed to set game");
      } else if (colIndex === COL.deposit.bonuspct) {
        const pct = parseBonusPct(value);
        if (pct === null) {
          toast.error(`Bad bonus % "${value}"`);
          return;
        }
        const res = await updateDepositDraft(dep.deposit_id, { bonus_percentage: pct });
        report(res, "Failed to set bonus");
      } else if (colIndex === COL.deposit.username) {
        const game = gameOfLogin(dep.player_id, v, dep.selected_game);
        const res = await updateDepositDraft(dep.deposit_id, {
          selected_game_username: v || null,
          ...(game && game !== dep.selected_game ? { selected_game: game } : {}),
        });
        report(res, "Failed to set the kiosk login");
      } else if (colIndex === COL.deposit.amount) {
        const amt = parseAmount(v);
        if (amt === null || amt <= 0) {
          toast.error(`Bad amount "${v}"`);
          return;
        }
        // The server re-bases the bonus on the new figure, so a corrected
        // amount can't leave a bonus struck on the old one.
        const res = await updateDepositDraft(dep.deposit_id, { deposit_amount: amt });
        report(res, "Failed to set the amount");
      } else if (colIndex === COL.deposit.bank) {
        if (!v) {
          toast.error("Bank is required");
          return;
        }
        // The cell names one of our accounts, same as a new entry — the account
        // is what moves the balance; the bank's name alone moved nothing.
        const into = accountByLabel.get(
          v.toLowerCase(),
          dep?.player_id != null ? playerById.get(dep.player_id)?.company_entity_id : undefined,
        );
        if (!into) {
          toast.error(`"${v}" is not one of our accounts — pick one from the list`);
          return;
        }
        if (into.account_id === dep.received_into_account_id) return;
        const res = await updateDepositDraft(dep.deposit_id, {
          received_into_account_id: into.account_id,
          bank_name: into.bank_name,
        });
        report(res, "Failed to set the bank");
      }
    },
    [
      tab,
      gameOfLogin,
      REPARSE_EDIT,
      editByReparse,
      playerById,
      assignColOf,
      setAssignment,
      depositById,
      withdrawalById,
      rows,
      playerByCode,
      gameByName,
      updateDeposit,
      accountByLabel,
      patchRangeRow,
      reloadRows,
    ],
  );
  useEffect(() => {
    commitEditRef.current = onCommittedEdit;
  }, [onCommittedEdit]);

  const selectedNumericIds = useMemo(
    () => selectedIds.map((id) => Number(id)).filter((n) => Number.isFinite(n)),
    [selectedIds],
  );
  const selectedDeposits = useMemo(
    () =>
      tab === "deposit"
        ? selectedNumericIds.map((id) => depositById.get(id)).filter((d): d is Deposit => !!d)
        : [],
    [tab, selectedNumericIds, depositById],
  );
  const selectedWithdrawals = useMemo(
    () =>
      tab === "withdrawal"
        ? selectedNumericIds
            .map((id) => withdrawalById.get(id))
            .filter((w): w is Withdrawal => !!w)
        : [],
    [tab, selectedNumericIds, withdrawalById],
  );
  const selectedTransfers = useMemo(
    () =>
      tab === "transfer"
        ? selectedNumericIds
            .map((id) => transferByIdMap.get(id))
            .filter((t): t is GameTransfer => !!t)
        : [],
    [tab, selectedNumericIds, transferByIdMap],
  );
  // These three ledgers are only re-read once a minute, while the range rows
  // are patched by every edit: the range copy has to win, or the delete box
  // names the amount from before the edit.
  const freeCreditById = useMemo(() => {
    const m = new Map(freeCredits.map((f) => [f.transaction_id, f]));
    for (const f of (rangeRows.freecredit?.rows ?? []) as FreeCredit[]) m.set(f.transaction_id, f);
    return m;
  }, [freeCredits, rangeRows.freecredit]);
  const selectedFreeCredits = useMemo(
    () =>
      tab === "freecredit"
        ? selectedNumericIds
            .map((id) => freeCreditById.get(id))
            .filter((f): f is FreeCredit => !!f)
        : [],
    [tab, selectedNumericIds, freeCreditById],
  );
  // One deposit, free credit or withdrawal picked: it can be named as a staff mistake.
  const staffErrorSource = useMemo<Omit<PenaltyPrefill, "nonce"> | null>(() => {
    if (selectedDeposits.length === 1 && selectedIds.length === 1) {
      return { source: "deposit", ref: selectedDeposits[0].deposit_id };
    }
    if (selectedFreeCredits.length === 1 && selectedIds.length === 1) {
      return { source: "free_credit", ref: selectedFreeCredits[0].transaction_id };
    }
    if (selectedWithdrawals.length === 1 && selectedIds.length === 1) {
      return { source: "withdrawal", ref: selectedWithdrawals[0].withdrawal_id };
    }
    return null;
  }, [selectedDeposits, selectedFreeCredits, selectedWithdrawals, selectedIds.length]);
  const handleStaffError = useCallback(() => {
    if (!staffErrorSource) return;
    setPenaltyPrefill({ ...staffErrorSource, nonce: Date.now() });
    setStaffTab("penalty");
    setSelectedIds([]);
  }, [staffErrorSource, setPenaltyPrefill, setStaffTab]);

  const selectedClaims = useMemo(
    () =>
      tab === "claim"
        ? selectedNumericIds.map((id) => claimById.get(id)).filter((c): c is Claim => !!c)
        : [],
    [tab, selectedNumericIds, claimById],
  );
  const selectedExpenses = useMemo(
    () =>
      tab === "expense"
        ? selectedNumericIds
            .map((id) => expenseById.get(id))
            .filter((e): e is Expense => !!e)
        : [],
    [tab, selectedNumericIds, expenseById],
  );
  // Rebate sheet filters: the active rebate plans in scope, and the windows
  // present in the (plan-filtered) payouts, newest first.
  const rebatePlans = useMemo(
    () =>
      bonusPlans.filter(
        (b) =>
          b.type === "rebate" &&
          b.status === "active" &&
          (b.company_entity_id === null || companyInScope(b.company_entity_id)),
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [bonusPlans, selectedCompanyId, selectedLeaderId],
  );
  const rebateWindows = useMemo(() => {
    const m = new Map<string, { value: string; label: string; end: string }>();
    for (const r of rebatePayouts) {
      if (rebatePlanFilter.size && !rebatePlanFilter.has(r.plan_id)) continue;
      if (!m.has(r.window_start)) {
        m.set(r.window_start, {
          value: r.window_start,
          label: `${sheetDate(r.window_start)} – ${sheetDate(r.window_end)}`,
          end: r.window_end,
        });
      }
    }
    return [...m.values()].sort((a, b) => (a.end < b.end ? 1 : a.end > b.end ? -1 : 0));
  }, [rebatePayouts, rebatePlanFilter]);
  const toggleRebatePlan = useCallback((planId: number) => {
    setRebatePlanFilter((prev) => {
      const next = new Set(prev);
      if (next.has(planId)) next.delete(planId);
      else next.add(planId);
      return next;
    });
    setRebateWindowFilter("all");
  }, []);
  /** Generate the latest closed window for the one plan lit in the filter. */
  const handleGenerateRebate = useCallback(async () => {
    const ids = [...rebatePlanFilter];
    if (ids.length !== 1 || generatingRebate) return;
    setGeneratingRebate(true);
    try {
      const res = await fetch("/api/rebates/generate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ plan_id: ids[0] }),
      });
      const d = (await res.json().catch(() => null)) as
        | { inserted?: number; replaced?: number; error?: string; payouts_for?: string | null }
        | null;
      if (!res.ok) {
        toast.error(d?.error ?? `Request failed (${res.status})`);
        return;
      }
      toast.success(
        d?.inserted === 0
          ? "No player lost money in the latest window — nothing to pay"
          : `${d?.inserted ?? 0} player${d?.inserted === 1 ? "" : "s"} on the list${
              d?.replaced ? " (previous unpaid list replaced)" : ""
            }`,
      );
      await loadRebatePayouts();
      if (d?.payouts_for) setRebateWindowFilter(d.payouts_for);
    } finally {
      setGeneratingRebate(false);
    }
  }, [rebatePlanFilter, generatingRebate, loadRebatePayouts]);

  const cashOutById = useMemo(() => {
    const m = new Map<number, BankCashOut>();
    for (const c of cashOuts) m.set(c.cash_out_id, c);
    for (const c of (rangeRows.leaderwithdrawal?.rows ?? []) as BankCashOut[]) m.set(c.cash_out_id, c);
    return m;
  }, [cashOuts, rangeRows.leaderwithdrawal]);
  const leaderTransferById = useMemo(() => {
    const m = new Map(leaderTransfers.map((t) => [t.transfer_id, t]));
    for (const t of (rangeRows.leadertransfer?.rows ?? []) as LeaderTransferRow[]) m.set(t.transfer_id, t);
    return m;
  }, [leaderTransfers, rangeRows.leadertransfer]);
  const selectedCashOuts = useMemo(
    () =>
      tab === "leaderwithdrawal"
        ? selectedNumericIds
            .map((id) => cashOutById.get(id))
            .filter((c): c is BankCashOut => !!c)
        : [],
    [tab, selectedNumericIds, cashOutById],
  );
  const selectedLeaderTransfers = useMemo(
    () =>
      tab === "leadertransfer"
        ? selectedNumericIds
            .map((id) => leaderTransferById.get(id))
            .filter((t): t is LeaderTransferRow => !!t)
        : [],
    [tab, selectedNumericIds, leaderTransferById],
  );
  const rebateById = useMemo(() => {
    const m = new Map<number, RebatePayoutLedgerRow>();
    for (const r of rebatePayouts) m.set(r.payout_id, r);
    return m;
  }, [rebatePayouts]);
  const selectedRebates = useMemo(
    () =>
      tab === "rebate"
        ? selectedNumericIds
            .map((id) => rebateById.get(id))
            .filter((r): r is RebatePayoutLedgerRow => !!r)
        : [],
    [tab, selectedNumericIds, rebateById],
  );

  /** Run one store action over ids, sequentially, and report the outcome. */
  const runBulk = useCallback(
    async (
      label: string,
      ids: number[],
      fn: (id: number) => Promise<{ ok: boolean; error?: string }>,
    ) => {
      if (!ids.length || acting) return;
      setActing(true);
      let ok = 0;
      const errors: string[] = [];
      await useStore.getState().batch(async () => {
        for (const id of ids) {
          const res = await fn(id);
          if (res.ok) ok++;
          else errors.push(res.error ?? "failed");
        }
      });
      setActing(false);
      setSelectedIds([]);
      /**
       * Redraw the sheet now, rather than on its next heartbeat.
       *
       * The rows come from /api/worksheet/rows, which polls once a
       * minute; the store's own refresh does not touch them. Without this a
       * deleted row sat on screen until the next poll after the toast said it was gone,
       * which reads as the action having failed.
       */
      await reloadRows(tab, { ids });
      if (errors.length) {
        toast.error(`${label}: ${ok} done, ${errors.length} failed — ${errors[0]}`);
      } else {
        toast.success(`${label}: ${ok} done`);
      }
    },
    [acting, reloadRows, tab],
  );

  const assignKind =
    tab === "deposit" ? "deposit" : tab === "withdrawal" ? "withdrawal" : "game_transfer";

  // Are the selected rows already claimed by the current user? Drives the
  // Assign button flipping to Unassign — the visible proof the claim landed.
  const allMine = useMemo(() => {
    const assignees =
      tab === "deposit"
        ? selectedDeposits.map((d) => d.assigned_to_user_id)
        : tab === "withdrawal"
          ? selectedWithdrawals.map((w) => w.assigned_to_user_id)
          : tab === "transfer"
            ? selectedTransfers.map((t) => t.assigned_to_user_id)
            : [];
    return (
      assignees.length > 0 && assignees.every((a) => a != null && a === me?.user_id)
    );
  }, [tab, selectedDeposits, selectedWithdrawals, selectedTransfers, me]);

  const handleAssignToMe = useCallback(async () => {
    if (!selectedNumericIds.length || acting) return;
    const assign = !allMine; // second press releases the claim
    setActing(true);
    const res = await setAssignment({
      kind: assignKind,
      ids: selectedNumericIds,
      assign,
    });
    setActing(false);
    // Selection is kept on purpose: the button flipping to "Unassign" (and the
    // Assignee column filling in) is how the user sees the claim took.
    if (!res.ok) toast.error(res.error ?? "Failed to assign");
    else if (!assign) {
      toast.success(`${res.changed ?? selectedNumericIds.length} released`);
    } else if (res.skipped) {
      toast.warning(`${res.changed ?? 0} assigned to you — ${res.skipped} held by someone else`);
    } else {
      toast.success(`${res.changed ?? selectedNumericIds.length} assigned to you`);
    }
  }, [selectedNumericIds, acting, allMine, setAssignment, assignKind]);

  // Approve claims each deposit first — the server requires the approver to
  // hold the row, and doing the claim here saves a click on the obvious path.
  const handleApprove = useCallback(async () => {
    // Only rows already claimed by the caller — the button is disabled
    // otherwise, and the keyboard path checks the same flag.
    const ids = selectedDeposits
      .filter(
        (d) => ["pending", "matched"].includes(d.status) && canActOnClaim(me, d.assigned_to_user_id),
      )
      .map((d) => d.deposit_id);
    await runBulk("Approve", ids, approveDeposit);
  }, [selectedDeposits, runBulk, me, approveDeposit]);

  // Approve and Reject act only on rows the caller has claimed — a claim is
  // what says "I'm on this one", and two agents rejecting the same deposit is
  // exactly the collision the claim exists to prevent. The rows are still
  // selectable; the buttons show, disabled, with the hint to claim first. A
  // company leader may act on a colleague's claim (see lib/claims).
  const mine = (userId: number | null | undefined) => canActOnClaim(me, userId);
  // A free credit is removed by whoever issued it, or by a leader or admin —
  // the desk keys a duplicate and the leader is who finds it. The server
  // applies the same rule.
  const canDeleteFreeCredit = useCallback(
    (f: FreeCredit) =>
      !!me &&
      (me.role === "super_admin" || me.role === "company_leader" || f.user_id === me.user_id),
    [me],
  );
  /**
   * A game transfer the server will delete: any failed one (it moved nothing),
   * or a completed manual move that isn't a credit-in — and keyed by me, or
   * I'm a leader or the admin.
   */
  const deletableTf = selectedTransfers.filter(
    (t) =>
      t.status === "failed" ||
      (t.status === "completed" &&
        t.skip_bot === true &&
        !isCreditIn(t)),
  );
  const canDeleteTransfer = useCallback(
    (t: GameTransfer) =>
      !!me &&
      (me.role === "super_admin" || me.role === "company_leader" || t.handled_by_user_id === me.user_id),
    [me],
  );
  const approvable = selectedDeposits.filter((d) => ["pending", "matched"].includes(d.status));
  const rejectableDep = selectedDeposits.filter((d) =>
    ["pending_match", "matched", "pending"].includes(d.status),
  );
  const rejectableWd = selectedWithdrawals.filter((w) => w.status === "requested");
  /**
   * Deletable rows: hand-keyed, and held by whoever is deleting them.
   *
   * The claim is the rule for every other action on this bar, and it matters
   * most here — a delete cannot be walked back, and two desks clearing "the
   * duplicate" at once would take out both copies. A free credit has no
   * assignee column; the person who issued it holds it.
   */
  const deletableDep = selectedDeposits.filter((d) => d.skip_bot);
  const deletableWd = selectedWithdrawals.filter((w) => w.skip_bot);
  const can = useMemo(
    () => ({
      assign:
        (tab === "deposit" || tab === "withdrawal" || tab === "transfer") &&
        selectedNumericIds.length > 0,
      approve: approvable.length > 0,
      approveMine: approvable.length > 0 && approvable.every((d) => mine(d.assigned_to_user_id)),
      complete: selectedDeposits.some((d) => ["approved", "processing"].includes(d.status)),
      retryDep: selectedDeposits.some((d) => d.status === "failed"),
      rejectDep: rejectableDep.length > 0,
      rejectDepMine:
        rejectableDep.length > 0 && rejectableDep.every((d) => mine(d.assigned_to_user_id)),
      pull: selectedWithdrawals.some((w) => w.status === "requested"),
      paid: selectedWithdrawals.some((w) => w.status === "credits_pulled" && !isForfeit(w)),
      rejectWd: rejectableWd.length > 0,
      rejectWdMine:
        rejectableWd.length > 0 && rejectableWd.every((w) => mine(w.assigned_to_user_id)),
      retryTf: selectedTransfers.some((t) => t.status === "failed"),
      delExp: tab === "expense" && selectedExpenses.length > 0,
      // Settling moves no money — the payment itself is entered as its own Clear
      // Bank row — so CS marks these settled too. The server still scopes it to
      // the companies the user works for.
      settleClaim:
        tab === "claim" && selectedClaims.some((c) => c.status === "outstanding"),
      reopenClaim:
        tab === "claim" && selectedClaims.some((c) => c.status === "settled"),
      delClaim: tab === "claim" && selectedClaims.some((c) => c.status !== "settled"),
      // Deleting a keyed-wrong row. Manual only — the server refuses the
      // agent's own rows, so the button is not offered for them either.
      delDep: tab === "deposit" && deletableDep.length > 0,
      delDepMine: deletableDep.length > 0 && deletableDep.every((d) => mine(d.assigned_to_user_id)),
      delWd: tab === "withdrawal" && deletableWd.length > 0,
      delWdMine: deletableWd.length > 0 && deletableWd.every((w) => mine(w.assigned_to_user_id)),
      delFc: tab === "freecredit" && selectedFreeCredits.length > 0,
      delCash: tab === "leaderwithdrawal" && selectedCashOuts.length > 0,
      delLt: tab === "leadertransfer" && selectedLeaderTransfers.length > 0,
      delFcMine:
        selectedFreeCredits.length > 0 && selectedFreeCredits.every(canDeleteFreeCredit),
      delTf: tab === "transfer" && deletableTf.length > 0,
      delTfMine: deletableTf.length > 0 && deletableTf.every(canDeleteTransfer),
      // Reversing a cash-out is a leader's call; paying/skipping a rebate is CS work.
      revCash:
        tab === "leaderwithdrawal" &&
        (me?.role === "super_admin" || me?.role === "company_leader") &&
        selectedCashOuts.some((c) => !c.reversed_at),
      payReb: selectedRebates.some((r) => r.live_status === "pending"),
      skipReb: selectedRebates.some((r) => r.live_status === "pending"),
      unskipReb: selectedRebates.some((r) => r.live_status === "skipped"),
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      tab, me, selectedNumericIds, selectedDeposits, selectedWithdrawals, selectedTransfers,
      selectedExpenses, selectedCashOuts, selectedRebates, selectedFreeCredits,
      selectedLeaderTransfers,
      deletableDep, deletableWd,
    ],
  );

  // The player behind the current selection — set only when every selected row
  // points at the same one, so "View player" is unambiguous. Free-credit rows
  // aren't selectable, so this covers deposit/withdrawal/transfer.
  const selectedPlayerId = useMemo(() => {
    const ids = new Set<number>();
    for (const d of selectedDeposits) if (d.player_id) ids.add(d.player_id);
    for (const w of selectedWithdrawals) ids.add(w.player_id);
    for (const t of selectedTransfers) ids.add(t.player_id);
    for (const r of selectedRebates) ids.add(r.player_id);
    return ids.size === 1 ? [...ids][0] : null;
  }, [selectedDeposits, selectedWithdrawals, selectedTransfers, selectedRebates]);

  const handleViewPlayer = useCallback(() => {
    if (selectedPlayerId) openPlayer(selectedPlayerId);
  }, [selectedPlayerId, openPlayer]);

  const handleComplete = useCallback(
    () =>
      runBulk(
        "Complete",
        selectedDeposits
          .filter((d) => ["approved", "processing"].includes(d.status))
          .map((d) => d.deposit_id),
        completeDeposit,
      ),
    [runBulk, selectedDeposits, completeDeposit],
  );
  const handleRetryDeposits = useCallback(
    () =>
      runBulk(
        "Retry",
        selectedDeposits.filter((d) => d.status === "failed").map((d) => d.deposit_id),
        reprocessDeposit,
      ),
    [runBulk, selectedDeposits, reprocessDeposit],
  );
  const handleRejectDeposits = useCallback(
    () =>
      setConfirming({
        kind: "reject-deposit",
        ids: selectedDeposits
          .filter(
            (d) =>
              ["pending_match", "matched", "pending"].includes(d.status) &&
              canActOnClaim(me, d.assigned_to_user_id),
          )
          .map((d) => d.deposit_id),
      }),
    [selectedDeposits, me],
  );
  const handlePull = useCallback(
    () =>
      runBulk(
        "Pull credits",
        selectedWithdrawals
          .filter((w) => w.status === "requested")
          .map((w) => w.withdrawal_id),
        pullCreditsForWithdrawal,
      ),
    [runBulk, selectedWithdrawals, pullCreditsForWithdrawal],
  );
  const handleMarkPaid = useCallback(
    () =>
      runBulk(
        "Mark paid",
        selectedWithdrawals
          .filter((w) => w.status === "credits_pulled" && !isForfeit(w))
          .map((w) => w.withdrawal_id),
        (id) => markWithdrawalPaid(id),
      ),
    [runBulk, selectedWithdrawals, markWithdrawalPaid],
  );
  const handleRejectWithdrawals = useCallback(
    () =>
      setConfirming({
        kind: "reject-withdrawal",
        ids: selectedWithdrawals
          .filter((w) => w.status === "requested" && canActOnClaim(me, w.assigned_to_user_id))
          .map((w) => w.withdrawal_id),
      }),
    [selectedWithdrawals, me],
  );
  const handleRetryTransfers = useCallback(
    () =>
      runBulk(
        "Retry",
        selectedTransfers.filter((t) => t.status === "failed").map((t) => t.transfer_id),
        reprocessGameTransfer,
      ),
    [runBulk, selectedTransfers, reprocessGameTransfer],
  );
  const handleSettleClaims = useCallback(
    () =>
      setConfirming({
        kind: "settle-claim",
        ids: selectedClaims.filter((c) => c.status === "outstanding").map((c) => c.claim_id),
      }),
    [selectedClaims],
  );
  const handleReopenClaims = useCallback(
    () =>
      setConfirming({
        kind: "reopen-claim",
        ids: selectedClaims.filter((c) => c.status === "settled").map((c) => c.claim_id),
      }),
    [selectedClaims],
  );
  const handleDeleteClaims = useCallback(
    () =>
      setConfirming({
        kind: "delete-claim",
        ids: selectedClaims.filter((c) => c.status !== "settled").map((c) => c.claim_id),
      }),
    [selectedClaims],
  );
  const handleDeleteExpenses = useCallback(
    () =>
      setConfirming({
        kind: "delete-expense",
        ids: selectedExpenses.map((e) => e.expense_id),
      }),
    [selectedExpenses],
  );
  /**
   * Delete keys off the rows a person entered, never the agent's.
   *
   * A row the agent handled is its record of what it did at the provider; the
   * server refuses those too, and offering a button that always fails would
   * only teach the desk to distrust it.
   */
  const handleDeleteDeposits = useCallback(
    () =>
      setConfirming({
        kind: "delete-deposit",
        ids: selectedDeposits
          .filter((d) => d.skip_bot && canActOnClaim(me, d.assigned_to_user_id))
          .map((d) => d.deposit_id),
      }),
    [selectedDeposits, me],
  );
  const handleDeleteWithdrawals = useCallback(
    () =>
      setConfirming({
        kind: "delete-withdrawal",
        ids: selectedWithdrawals
          .filter((w) => w.skip_bot && canActOnClaim(me, w.assigned_to_user_id))
          .map((w) => w.withdrawal_id),
      }),
    [selectedWithdrawals, me],
  );
  const handleDeleteFreeCredits = useCallback(
    () =>
      setConfirming({
        kind: "delete-freecredit",
        ids: selectedFreeCredits.filter(canDeleteFreeCredit).map((f) => f.transaction_id),
      }),
    [selectedFreeCredits, canDeleteFreeCredit],
  );
  const handleDeleteTransfers = useCallback(
    () =>
      setConfirming({
        kind: "delete-transfer",
        ids: deletableTf.filter(canDeleteTransfer).map((t) => t.transfer_id),
      }),
    [deletableTf, canDeleteTransfer],
  );
  const handleDeleteCashOuts = useCallback(
    () =>
      setConfirming({
        kind: "delete-cashout",
        ids: selectedCashOuts.map((c) => c.cash_out_id),
      }),
    [selectedCashOuts],
  );
  const handleDeleteLeaderTransfers = useCallback(
    () =>
      setConfirming({
        kind: "delete-leadertransfer",
        ids: selectedLeaderTransfers.map((t) => t.transfer_id),
      }),
    [selectedLeaderTransfers],
  );
  const handleReverseCashOuts = useCallback(
    () =>
      setConfirming({
        kind: "reverse-cashout",
        ids: selectedCashOuts.filter((c) => !c.reversed_at).map((c) => c.cash_out_id),
      }),
    [selectedCashOuts],
  );
  const handlePayRebates = useCallback(
    (byHand: boolean) =>
      setConfirming({
        kind: byHand ? "pay-rebate-manual" : "pay-rebate",
        ids: selectedRebates.filter((r) => r.live_status === "pending").map((r) => r.payout_id),
      }),
    [selectedRebates],
  );
  /** Skip / unskip go straight through — nothing moves money. */
  const setRebateStatus = useCallback(
    async (status: "pending" | "skipped") => {
      const from = status === "skipped" ? "pending" : "skipped";
      const ids = selectedRebates.filter((r) => r.live_status === from).map((r) => r.payout_id);
      await runBulk(status === "skipped" ? "Skip" : "Unskip", ids, async (id) => {
        const res = await fetch(`/api/rebates/${id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ status }),
        });
        if (res.ok) return { ok: true };
        const d = (await res.json().catch(() => null)) as { error?: string } | null;
        return { ok: false, error: d?.error ?? `Request failed (${res.status})` };
      });
      await loadRebatePayouts();
    },
    [selectedRebates, runBulk, loadRebatePayouts],
  );

  // Single-letter shortcuts, live while saved rows are selected and no editor
  // is open. Capture phase, so the grid's type-to-edit never sees these keys.
  useEffect(() => {
    if (isViewer || !selectedIds.length) return;
    const onKey = (e: KeyboardEvent) => {
      if (acting || confirming) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
      const k = e.key.toLowerCase();
      // Esc clears bare; every action rides Ctrl so plain typing never fires one.
      if (k === "escape" && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
        e.preventDefault();
        e.stopPropagation();
        setSelectedIds([]);
        return;
      }
      let run: (() => void) | null = null;
      /**
       * The row actions read their keys from ACTION_KEYS: ⌘P advances a row
       * (approve a deposit, pull a withdrawal) and ⌘B finishes it, ⌘I
       * retries. Open-player and Assign moved off ⌘↵ / ⌘A to ⌘L / ⌘J, since
       * those two are Google Sheets keys the grid now honours.
       *
       * None may ever be ⌘C (the grid's copy — this listener captures, so it
       * would beat the copy), ⌘T (new tab, never reaches the page), ⌘M
       * (minimise on macOS) or ⌘R (the grid's fill right). Reject has no key
       * on purpose: a destructive action must never sit on a reflex keystroke.
       */
      if (matchesAction(e, "viewPlayer") && selectedPlayerId) run = handleViewPlayer;
      else if (matchesAction(e, "assign") && can.assign) run = handleAssignToMe;
      else if (tab === "deposit") {
        if (matchesAction(e, "advance") && can.approveMine) run = handleApprove;
        else if (matchesAction(e, "finish") && can.complete) run = handleComplete;
        else if (matchesAction(e, "retry") && can.retryDep) run = handleRetryDeposits;
      } else if (tab === "withdrawal") {
        if (matchesAction(e, "advance") && can.pull) run = handlePull;
        else if (matchesAction(e, "finish") && can.paid) run = handleMarkPaid;
      } else if (tab === "transfer") {
        if (matchesAction(e, "retry") && can.retryTf) run = handleRetryTransfers;
      }
      /**
       * An action key that has nothing to do on this selection still belongs
       * to the CRM while rows are selected. Passed through, ⌘P opened the
       * print dialog and ⌘B the browser's bookmarks, which reads as the
       * shortcut being broken; say instead why it didn't run.
       */
      if (!run) {
        const why = matchesAction(e, "advance")
          ? tab === "deposit"
            ? can.approve
              ? "Assign these deposits to yourself first, then approve them."
              : "Nothing to approve — approving works on pending deposits."
            : tab === "withdrawal"
              ? "Nothing to pull — pulling credits works on requested withdrawals."
              : "Approve / Pull credits works on the Deposit and Withdrawal tabs."
          : matchesAction(e, "finish")
            ? tab === "deposit"
              ? "Nothing to complete — completing works on approved deposits."
              : tab === "withdrawal"
                ? "Nothing to mark paid — that works once credits are pulled."
                : "Complete / Mark paid works on the Deposit and Withdrawal tabs."
            : matchesAction(e, "retry")
              ? "Nothing to retry — retrying works on failed deposits and transfers."
              : null;
        if (why) {
          e.preventDefault();
          e.stopPropagation();
          toast.info(why);
          return;
        }
      }
      const mod = IS_MAC ? e.metaKey : e.ctrlKey;
      const wrongMod = IS_MAC ? e.ctrlKey : e.metaKey;
      // Delete rides Shift as well as the modifier — see DEL_LABEL.
      const del = mod && !wrongMod && !e.altKey && e.shiftKey && k === "d";
      if (del) {
        if (tab === "deposit" && can.delDep) run = handleDeleteDeposits;
        else if (tab === "withdrawal" && can.delWd) run = handleDeleteWithdrawals;
        else if (tab === "freecredit" && can.delFc) run = handleDeleteFreeCredits;
        else if (tab === "transfer" && can.delTf && can.delTfMine) run = handleDeleteTransfers;
        else if (tab === "expense" && can.delExp) run = handleDeleteExpenses;
        else if (tab === "claim" && can.delClaim) run = handleDeleteClaims;
        else if (tab === "leaderwithdrawal" && can.delCash) run = handleDeleteCashOuts;
        else if (tab === "leadertransfer" && can.delLt) run = handleDeleteLeaderTransfers;
      }
      if (run) {
        e.preventDefault();
        e.stopPropagation();
        void run();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [
    isViewer, selectedIds.length, tab, acting, confirming, can,
    selectedPlayerId, handleViewPlayer,
    handleAssignToMe, handleApprove, handleComplete, handleRetryDeposits,
    handlePull, handleMarkPaid, handleRetryTransfers, handleDeleteExpenses, handleDeleteClaims,
    handleDeleteDeposits, handleDeleteWithdrawals, handleDeleteFreeCredits, handleDeleteTransfers,
    handleDeleteCashOuts, handleDeleteLeaderTransfers,
  ]);

  /**
   * Shift+Cmd/Ctrl+PgUp/PgDn cycles the worksheet tabs, as it does in Google
   * Sheets — global, so it works whether the focus is in the grid, a filter,
   * or nowhere.
   *
   * Shift+Cmd/Ctrl+←/→ did this first and still does outside the grid, but in
   * the grid it is Sheets' "extend the selection to the edge", so it is left
   * to the grid there. Skips while a text field is focused so it never fights
   * caret movement.
   */
  useEffect(() => {
    const order: TabKey[] = [
      "deposit",
      "withdrawal",
      "rebate",
      "freecredit",
      "transfer",
      "leaderwithdrawal",
      // Both tabs are open to the desk (see the tab list), so their keys are too.
      "leadertransfer",
      "expense",
    ];
    const onKey = (e: KeyboardEvent) => {
      const mod = IS_MAC ? e.metaKey : e.ctrlKey;
      const wrongMod = IS_MAC ? e.ctrlKey : e.metaKey;
      if (!e.shiftKey || !mod || wrongMod || e.altKey) return;
      const t = e.target as HTMLElement | null;
      const dir = sheetTabStep(e, t);
      if (!dir) return;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
      e.preventDefault();
      e.stopPropagation();
      const next = order.indexOf(tab) + dir;
      // Wrap around, so the ends meet like flipping through sheet tabs.
      switchTab(order[(next + order.length) % order.length]);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [tab, isAdmin, switchTab]);

  // ---- commit ----

  const COMMIT_PATH: Record<TabKey, string> = {
    deposit: "/api/deposits",
    withdrawal: "/api/withdrawals",
    freecredit: "/api/free-credits",
    transfer: "/api/game-transfers",
    leaderwithdrawal: "/api/bank-accounts/cash-outs",
    rebate: "/api/rebates/payouts", // never posted to — the sheet is read-only
    leadertransfer: "/api/leader-transfers",
    expense: "/api/expenses",
    claim: "/api/claims",
  };

  const handleCommit = useCallback(async () => {
    if (savingRef.current || saving || isViewer) return;
    savingRef.current = true;
    try {
    /**
     * Land the cell still under the cursor first.
     *
     * The shortcut is caught on window before the editor sees it, so without
     * this the row is parsed as it was one keystroke ago — which is why typing
     * an amount and pressing ⌘S reported "Bad amount """. Flushed synchronously
     * so the grid files it as its own step, and draftsRef holds it on return.
     */
    flushSync(() => {
      flushEdit.current?.();
    });
    let drafts = draftsRef.current[tab];
    let parse = parseDraft;

    /**
     * Resolve any member code we have not met before saving.
     *
     * Codes usually arrive through the typeahead, which caches whatever it
     * returned. A pasted code, or one typed faster than the debounce, would
     * otherwise parse as "unknown member" purely because the browser had never
     * been told about them — the roster is no longer held locally.
     */
    const memberCol = (COL[tab] as Record<string, number | undefined>).member;
    if (memberCol !== undefined) {
      const unknown = [
        ...new Set(
          drafts
            .map((d) => d[memberCol]?.trim() ?? "")
            .filter((code) => code && !playerByCode.has(code.toLowerCase())),
        ),
      ];
      if (unknown.length) {
        // The save has begun as far as the desk can see: say so while it waits.
        setSaving(true);
        await playersByCode(unknown, { companyId: selectedCompanyId });
        // `parseDraft` belongs to the render before the lookup and can't see
        // who it found. Let the render that can land, and use its parser.
        flushSync(() => {});
        parse = parseByTabRef.current[tab];
        // The desk may have kept typing while that was out. No second flush:
        // it would cut a "50" being typed into a "5" and a "0".
        drafts = draftsRef.current[tab];
      }
    }

    const jobs = drafts
      .map((d, i) => ({ d, i, parsed: parse(d) }))
      .filter((j) => !isBlankDraft(tab, j.d) && j.parsed.ok) as Array<{
      d: string[];
      i: number;
      parsed: { ok: true; payload: Record<string, unknown> };
    }>;
    if (!jobs.length) {
      // The reason was only ever a tooltip on the ! marker, which is a hard
      // place to find an answer when the save just refused. Say it outright.
      const why = drafts
        .map((d, i) => ({ d, i, parsed: parse(d) }))
        .filter((j) => !isBlankDraft(tab, j.d) && !j.parsed.ok)
        .map((j) => `Row ${j.i + 1}: ${(j.parsed as { error?: string }).error ?? "incomplete"}`);
      toast.error("No rows saved", {
        description: why.length ? why.slice(0, 3).join("\n") : "Nothing filled in yet.",
        duration: 15_000,
      });
      return;
    }
    setSaving(true);
    /**
     * The rows being sent leave the entry area now, not when the server
     * answers. Whatever is typed from here on is a new row this save knows
     * nothing about, so finishing it must not write the entry area back.
     * Blanked in place rather than removed: the rows below stay where they
     * are, under a cursor that may already be typing in one.
     */
    const sent = new Set(jobs.map((j) => j.i));
    setDraftsByTab((prev) => ({
      ...prev,
      [tab]: padDrafts(prev[tab].map((d, i) => (sent.has(i) ? blankRow(tab) : d)), tab),
    }));
    // Whatever this save makes comes after every row already here.
    const newestId = newestRowId(tab);
    const path = COMMIT_PATH[tab];
    const succeeded = new Set<number>();
    const failures = new Map<string, string>(commitErrors);
    // Sequential on purpose: keeps server order = sheet order, and one clear
    // error per row instead of a burst of races.
    const warnings: string[] = [];
    for (const job of jobs) {
      const res = await post(path, job.parsed.payload);
      if (res.ok) {
        succeeded.add(job.i);
        failures.delete(draftKey(job.d));
        if (res.warning) warnings.push(res.warning);
      } else {
        failures.set(draftKey(job.d), res.error ?? "Save failed");
      }
    }
    const rejected = jobs
      .filter((j) => !succeeded.has(j.i))
      .map((j) => ({ at: j.i, draft: j.d }));
    if (rejected.length) {
      setDraftsByTab((prev) => ({
        ...prev,
        [tab]: padDrafts(
          restoreDrafts(
            prev[tab],
            rejected,
            (d) => isBlankDraft(tab, d),
            selectedDraftsRef.current,
            editingDraftRef.current,
          ),
          tab,
        ),
      }));
    }
    setCommitErrors(failures);
    setSaving(false);
    // A holder saved with the row is on the member, which a refresh doesn't
    // re-read — and the saved row's cell reads it from there.
    const renamed = jobs
      .filter((j) => succeeded.has(j.i) && j.parsed.payload.bank_account_holder)
      .map((j) => j.d[COL.withdrawal.member].trim());
    await Promise.all([
      refresh(),
      loadLedgers(),
      reloadRows(tab, { after: newestId }),
      ...(renamed.length
        ? [playersByCode([...new Set(renamed)], { companyId: selectedCompanyId })]
        : []),
    ]);
    const failed = jobs.length - succeeded.size;
    const noun = {
      deposit: "deposit",
      withdrawal: "withdrawal",
      freecredit: "free credit",
      transfer: "transfer",
      leaderwithdrawal: "cash withdrawal",
      rebate: "rebate",
      leadertransfer: "leader transfer",
      claim: "claim",
      expense: "expense",
    }[tab];
    if (failed) {
      // One line per distinct reason — five rows refused for the same reason
      // is one thing to fix, not five.
      const reasons = [
        ...new Set(
          jobs
            .filter((j) => !succeeded.has(j.i))
            .map((j) => failures.get(draftKey(j.d)))
            .filter((r): r is string => !!r),
        ),
      ];
      toast.error(`${succeeded.size} saved, ${failed} rejected`, {
        description: reasons.slice(0, 3).join("\n") || "Rejected rows stay below, marked !.",
        duration: 15_000,
      });
    } else {
      toast.success(`${succeeded.size} ${noun}${succeeded.size === 1 ? "" : "s"} saved`);
    }
    // Saved-but-unfinished rows: one warning per distinct reason, so five
    // deposits short on the same kiosk say it once.
    for (const w of new Set(warnings)) {
      toast.warning(`${w} — saved, waiting at Processing.`, { duration: 10_000 });
    }
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [saving, isViewer, parseDraft, tab, commitErrors, draftKey, refresh, loadLedgers, reloadRows, newestRowId, playerByCode, playersByCode, selectedCompanyId]);

  // Cmd/Ctrl+S saves the ready entry rows from anywhere on the page — and
  // preventDefault stops the browser's own "save this page" dialog.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = IS_MAC ? e.metaKey : e.ctrlKey;
      const wrongMod = IS_MAC ? e.ctrlKey : e.metaKey;
      if (!mod || wrongMod || e.altKey || e.shiftKey) return;
      if (e.key.toLowerCase() !== "s") return;
      e.preventDefault();
      e.stopPropagation();
      // The entry rows aren't on screen under Salary / Staff Penalty; saving
      // them from there would commit rows nobody is looking at.
      if (!isViewer && !staffTab) void handleCommit();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [isViewer, handleCommit, staffTab]);

  // ---- filters ----

  const statusOptionsByTab: Record<TabKey, [string, string][]> = {
    deposit: Object.entries(DEPOSIT_STATUS_LABEL),
    withdrawal: Object.entries(WITHDRAWAL_STATUS_LABEL),
    freecredit: [
      ["credited", "Credited"],
      ["queued", "Queued"],
      ...Object.entries(TRANSFER_STATUS_LABEL),
    ],
    transfer: Object.entries(TRANSFER_STATUS_LABEL),
    leaderwithdrawal: [
      ["debited", "Debited"],
      ["reversed", "Reversed"],
    ],
    rebate: Object.entries(REBATE_STATUS_LABEL),
    leadertransfer: [],
    // Expenses have no status — what the desk filters by is the category, so
    // the same pills carry those instead.
    expense: EXPENSE_CATEGORIES.map((c) => [c, EXPENSE_CATEGORY_LABEL[c]] as [string, string]),
    claim: [
      ["outstanding", "Outstanding"],
      ["settled", "Settled"],
      ["cancelled", "Cancelled"],
    ],
  };
  const statusOptions = statusOptionsByTab[tab];

  // What the confirm dialog shows and does, per pending destructive action.
  const confirmData = useMemo(() => {
    if (!confirming) return null;
    if (confirming.kind === "reject-deposit") {
      const list = confirming.ids
        .map((id) => depositById.get(id))
        .filter((d): d is Deposit => !!d);
      return {
        title: `Reject ${list.length} deposit${list.length === 1 ? "" : "s"}?`,
        description: "Rejected deposits are marked failed; nothing is credited.",
        confirmLabel: "Reject",
        summary: [
          { label: "Deposits", value: String(list.length) },
          {
            label: "Total amount",
            value: fmtAmount(list.reduce((a, d) => a + d.deposit_amount, 0)),
            emphasis: true,
          },
        ] as SummaryRow[],
        items: list.map((d) => ({
          key: d.deposit_id,
          label: d.player_username ?? "Unassigned",
          meta: d.bank_name,
          value: fmtAmount(d.deposit_amount),
        })),
        run: () => runBulk("Reject", list.map((d) => d.deposit_id), rejectDeposit),
      };
    }
    if (confirming.kind === "reject-withdrawal") {
      const list = confirming.ids
        .map((id) => withdrawalById.get(id))
        .filter((w): w is Withdrawal => !!w);
      return {
        title: `Reject ${list.length} withdrawal${list.length === 1 ? "" : "s"}?`,
        description: "The player keeps their credits; the request is marked failed.",
        confirmLabel: "Reject",
        summary: [
          { label: "Withdrawals", value: String(list.length) },
          {
            label: "Total requested",
            value: fmtAmount(list.reduce((a, w) => a + w.requested_amount, 0)),
            emphasis: true,
          },
        ] as SummaryRow[],
        items: list.map((w) => ({
          key: w.withdrawal_id,
          label: playerById.get(w.player_id)?.username ?? `#${w.withdrawal_id}`,
          meta: w.game_name,
          value: w.withdraw_all && !w.requested_amount ? "ALL" : fmtAmount(w.requested_amount),
        })),
        run: () =>
          runBulk("Reject", list.map((w) => w.withdrawal_id), rejectWithdrawal),
      };
    }
    if (confirming.kind === "delete-deposit") {
      const list = confirming.ids
        .map((id) => depositById.get(id))
        .filter((d): d is Deposit => !!d);
      return {
        title: `Delete ${list.length} deposit${list.length === 1 ? "" : "s"}?`,
        description:
          "The row goes, and everything it moved comes back: the bank gives up " +
          "the money, the kiosk float gets its credit back, and the member's " +
          "balance and total deposits drop by it.",
        confirmLabel: "Delete",
        summary: [
          { label: "Deposits", value: String(list.length) },
          {
            label: "Off the banks",
            value: fmtAmount(list.reduce((a, d) => a + d.deposit_amount, 0)),
            emphasis: true,
          },
          {
            label: "Back to the float",
            value: fmtAmount(list.reduce((a, d) => a + d.total_amount, 0)),
          },
        ] as SummaryRow[],
        items: list.map((d) => ({
          key: d.deposit_id,
          label: d.player_username ?? "Unassigned",
          meta: `${d.bank_name} · ${d.selected_game ?? "no game"}`,
          value: fmtAmount(d.deposit_amount),
        })),
        run: () => runBulk("Delete", list.map((d) => d.deposit_id), deleteDeposit),
      };
    }
    if (confirming.kind === "delete-withdrawal") {
      const list = confirming.ids
        .map((id) => withdrawalById.get(id))
        .filter((w): w is Withdrawal => !!w);
      return {
        title: `Delete ${list.length} withdrawal${list.length === 1 ? "" : "s"}?`,
        description:
          "The row goes, and whatever it moved comes back: the bank is repaid, " +
          "the credit comes off the float, and the member's balance and total " +
          "withdrawals are restored.",
        confirmLabel: "Delete",
        summary: [
          { label: "Withdrawals", value: String(list.length) },
          {
            label: "Back to the banks",
            value: fmtAmount(
              list.filter((w) => w.status === "paid").reduce((a, w) => a + w.credit_pulled_amount, 0),
            ),
            emphasis: true,
          },
        ] as SummaryRow[],
        items: list.map((w) => ({
          key: w.withdrawal_id,
          label: playerById.get(w.player_id)?.username ?? `#${w.player_id}`,
          meta: `${w.game_name} · ${w.status}`,
          value: fmtAmount(w.credit_pulled_amount || w.requested_amount),
        })),
        run: () => runBulk("Delete", list.map((w) => w.withdrawal_id), deleteWithdrawal),
      };
    }
    if (confirming.kind === "delete-freecredit") {
      const list = confirming.ids
        .map((id) => freeCreditById.get(id))
        .filter((f): f is FreeCredit => !!f);
      return {
        title: `Delete ${list.length} free credit${list.length === 1 ? "" : "s"}?`,
        description:
          "A credit already given is taken back out of the member's game and " +
          "returned to the kiosk float. One still queued for the agent is just " +
          "cancelled.",
        confirmLabel: "Delete",
        summary: [
          { label: "Free credits", value: String(list.length) },
          {
            label: "Total amount",
            value: fmtAmount(list.reduce((a, f) => a + f.amount, 0)),
            emphasis: true,
          },
        ] as SummaryRow[],
        items: list.map((f) => ({
          key: f.transaction_id,
          label: (f.player_id ? playerById.get(f.player_id)?.username : null) ?? "Unassigned",
          meta: `${f.game_name ?? "no game"}${f.reason ? ` · ${f.reason}` : ""}`,
          value: fmtAmount(f.amount),
        })),
        run: async () => {
          await runBulk("Delete", list.map((f) => f.transaction_id), deleteFreeCredit);
          await loadFreeCredits();
        },
      };
    }
    if (confirming.kind === "delete-transfer") {
      const list = confirming.ids
        .map((id) => transferByIdMap.get(id))
        .filter((t): t is GameTransfer => !!t);
      return {
        title: `Delete ${list.length} game transfer${list.length === 1 ? "" : "s"}?`,
        description:
          "A completed transfer is undone: the points go back to the game they " +
          "came from and both kiosks are put back. A failed one moved nothing, " +
          "so it is just removed.",
        confirmLabel: "Delete",
        summary: [
          { label: "Transfers", value: String(list.length) },
          {
            label: "Total amount",
            value: fmtAmount(list.reduce((a, t) => a + t.transfer_amount, 0)),
            emphasis: true,
          },
        ] as SummaryRow[],
        items: list.map((t) => ({
          key: t.transfer_id,
          label: playerById.get(t.player_id)?.username ?? `#${t.player_id}`,
          meta: `${t.from_game} → ${t.to_game} · ${t.status}`,
          value: fmtAmount(t.transfer_amount),
        })),
        run: () => runBulk("Delete", list.map((t) => t.transfer_id), deleteGameTransfer),
      };
    }
    if (confirming.kind === "delete-cashout") {
      const list = confirming.ids
        .map((id) => cashOutById.get(id))
        .filter((c): c is BankCashOut => !!c);
      const stillDebited = list.filter((c) => !c.reversed_at);
      return {
        title: `Delete ${list.length} clear bank row${list.length === 1 ? "" : "s"}?`,
        description:
          "For a row that should not exist — mistyped, or entered twice. The money " +
          "goes back on the account and the row is gone. To record that the cash " +
          "really was returned, use Reverse instead: that keeps the row.",
        confirmLabel: "Delete",
        summary: [
          { label: "Rows", value: String(list.length) },
          {
            label: "Back on the banks",
            value: fmtAmount(stillDebited.reduce((a, c) => a + c.amount, 0)),
            emphasis: true,
          },
        ] as SummaryRow[],
        items: list.map((c) => {
          const a = accountById.get(c.account_id);
          return {
            key: c.cash_out_id,
            label: c.taken_by,
            meta: a ? `${a.bank_name} ${a.account_number}` : `#${c.account_id}`,
            value: fmtAmount(c.amount),
          };
        }),
        run: async () => {
          await runBulk("Delete", list.map((c) => c.cash_out_id), deleteCashOut);
          await loadCashOuts();
        },
      };
    }
    if (
      confirming.kind === "settle-claim" ||
      confirming.kind === "reopen-claim" ||
      confirming.kind === "delete-claim"
    ) {
      const settling = confirming.kind === "settle-claim";
      const reopening = confirming.kind === "reopen-claim";
      const list = confirming.ids
        .map((id) => claimById.get(id))
        .filter((c): c is Claim => !!c);
      const total = list.reduce((a, c) => a + c.amount, 0);
      return {
        title: settling
          ? `Mark ${list.length} claim${list.length === 1 ? "" : "s"} settled?`
          : reopening
            ? `Reopen ${list.length} claim${list.length === 1 ? "" : "s"}?`
            : `Delete ${list.length} claim${list.length === 1 ? "" : "s"}?`,
        /**
         * Settling here records the debt as cleared and moves no bank balance.
         * The payment itself is money leaving an account, so it goes on the Clear
         * Bank sheet, which is what debits it. Booking it as an expense would
         * count the money as a cost, and it is not one: it was spent when they
         * paid it, and this is the company handing it back.
         */
        description: settling
          ? "Records that they have been paid back. No bank balance moves here — " +
            "enter the payment itself on the Clear Bank sheet, which debits the account."
          : reopening
            ? "Puts the claim back to outstanding. Use this when the payment did not go through."
            : "Removes the claim. Only claims that were never settled can be deleted.",
        confirmLabel: settling ? "Mark settled" : reopening ? "Reopen" : "Delete",
        summary: [
          { label: "Claims", value: String(list.length) },
          { label: "Total amount", value: fmtAmount(total), emphasis: true },
        ] as SummaryRow[],
        items: list.map((c) => ({
          key: c.claim_id,
          label: userName(c.claimed_by_user_id),
          meta: c.reason,
          value: fmtAmount(c.amount),
        })),
        run: async () => {
          if (settling || reopening) {
            await runBulk(
              settling ? "Settle" : "Reopen",
              list.map((c) => c.claim_id),
              (id: number) => setClaimStatus(id, settling ? "settled" : "outstanding"),
            );
          } else {
            await runBulk("Delete", list.map((c) => c.claim_id), deleteClaim);
          }
        },
      };
    }
    if (confirming.kind === "delete-leadertransfer") {
      const list = confirming.ids
        .map((id) => leaderTransferById.get(id))
        .filter((t): t is LeaderTransferRow => !!t);
      return {
        title: `Delete ${list.length} settlement${list.length === 1 ? "" : "s"}?`,
        description:
          "The row goes and both banks go back: the sending account is refunded " +
          "and the receiving one gives it up. Cash ends moved nothing and need nothing.",
        confirmLabel: "Delete",
        summary: [
          { label: "Settlements", value: String(list.length) },
          {
            label: "Total amount",
            value: fmtAmount(list.reduce((a, t) => a + t.amount, 0)),
            emphasis: true,
          },
        ] as SummaryRow[],
        items: list.map((t) => ({
          key: t.transfer_id,
          label: `${userName(t.from_leader_user_id)} → ${userName(t.to_leader_user_id)}`,
          meta: `${transferEndLabel(t.from_account_id, t.from_cash, t.from_bank_transfer)} → ${transferEndLabel(t.to_account_id, t.to_cash, t.to_bank_transfer)}`,
          value: fmtAmount(t.amount),
        })),
        run: async () => {
          await runBulk("Delete", list.map((t) => t.transfer_id), deleteLeaderTransfer);
          await loadLeaderTransfers();
        },
      };
    }
    if (confirming.kind === "reverse-cashout") {
      const list = confirming.ids
        .map((id) => cashOutById.get(id))
        .filter((c): c is BankCashOut => !!c);
      return {
        title: `Reverse ${list.length} cash withdrawal${list.length === 1 ? "" : "s"}?`,
        description: "The amounts go back on their bank accounts. The rows stay, marked reversed.",
        confirmLabel: "Reverse",
        summary: [
          { label: "Withdrawals", value: String(list.length) },
          {
            label: "Total amount",
            value: fmtAmount(list.reduce((a, c) => a + c.amount, 0)),
            emphasis: true,
          },
        ] as SummaryRow[],
        items: list.map((c) => {
          const a = accountById.get(c.account_id);
          return {
            key: c.cash_out_id,
            label: c.taken_by,
            meta: a ? `${a.bank_name} ${a.account_number}` : `#${c.account_id}`,
            value: fmtAmount(c.amount),
          };
        }),
        run: async () => {
          await runBulk("Reverse", list.map((c) => c.cash_out_id), reverseBankCashOut);
          await loadCashOuts();
        },
      };
    }
    if (confirming.kind === "pay-rebate" || confirming.kind === "pay-rebate-manual") {
      const byHand = confirming.kind === "pay-rebate-manual";
      const list = confirming.ids
        .map((id) => rebateById.get(id))
        .filter((r): r is RebatePayoutLedgerRow => !!r);
      return {
        title: `Pay ${list.length} rebate${list.length === 1 ? "" : "s"}?`,
        description: byHand
          ? "Booked as already credited in the back-office — the agent does nothing."
          : "Each rebate is queued as a free credit for the agent to put into the player's game.",
        confirmLabel: byHand ? "Book as credited" : "Queue for the agent",
        summary: [
          { label: "Rebates", value: String(list.length) },
          {
            label: "Total amount",
            value: fmtAmount(list.reduce((a, r) => a + r.amount, 0)),
            emphasis: true,
          },
        ] as SummaryRow[],
        items: list.map((r) => ({
          key: r.payout_id,
          label: r.username,
          meta: `${r.plan_name} · ${r.game_name ?? "no game"}`,
          value: fmtAmount(r.amount),
        })),
        run: async () => {
          await runBulk("Pay", list.map((r) => r.payout_id), async (id) => {
            const res = await fetch("/api/rebates/pay", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ payouts: [{ payout_id: id }], skip_bot: byHand }),
            });
            const d = (await res.json().catch(() => null)) as
              | { paid?: number; failed?: Array<{ error: string }>; error?: string }
              | null;
            if (!res.ok) return { ok: false, error: d?.error ?? `Request failed (${res.status})` };
            if (d?.failed?.length) return { ok: false, error: d.failed[0].error };
            return { ok: true };
          });
          await loadRebatePayouts();
        },
      };
    }
    const list = confirming.ids
      .map((id) => expenseById.get(id))
      .filter((e): e is Expense => !!e);
    return {
      title: `Delete ${list.length} expense${list.length === 1 ? "" : "s"}?`,
      description: "Deleted expenses are removed permanently.",
      confirmLabel: "Delete",
      summary: [
        { label: "Expenses", value: String(list.length) },
        {
          label: "Total amount",
          value: fmtAmount(list.reduce((a, e) => a + e.amount, 0)),
          emphasis: true,
        },
      ] as SummaryRow[],
      items: list.map((e) => ({
        key: e.expense_id,
        label: e.description,
        meta: e.category,
        value: fmtAmount(e.amount),
      })),
      run: () => runBulk("Delete", list.map((e) => e.expense_id), deleteExpense),
    };
  }, [
    confirming, depositById, withdrawalById, expenseById, claimById, playerById,
    setClaimStatus, deleteClaim,
    cashOutById, rebateById, accountById, freeCreditById, transferByIdMap,
    runBulk, rejectDeposit, rejectWithdrawal, deleteExpense, reverseBankCashOut,
    deleteDeposit, deleteWithdrawal, deleteFreeCredit, deleteGameTransfer, deleteCashOut, deleteLeaderTransfer,
    leaderTransferById, userName, transferEndLabel,
    loadCashOuts, loadRebatePayouts, loadFreeCredits, loadLeaderTransfers,
  ]);

  // ---- Crawl banks (deposit tab): ask the agent to re-read the banks now ----
  // The crawl that matters to what's on screen: the newest one covering the
  // selected company (an unscoped crawl covers every bank, this one included).
  const latestCrawl = useMemo(
    () =>
      botCommands.find(
        (c) =>
          c.command === "crawl_bank" &&
          (c.company_entity_id === null || companyInScope(c.company_entity_id)),
      ) ?? null,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [botCommands, selectedCompanyId, selectedLeaderId],
  );
  const crawling =
    crawlRequesting ||
    (latestCrawl !== null && OPEN_BOT_COMMAND_STATUSES.includes(latestCrawl.status));

  const handleCrawl = useCallback(async () => {
    setCrawlRequesting(true);
    const res = await requestBankCrawl({ company_entity_id: selectedCompanyId });
    setCrawlRequesting(false);
    if (!res.ok) {
      toast.error(res.error ?? "Couldn't request a bank crawl");
      return;
    }
    if (res.deduped) {
      toast.info("A bank crawl is already in progress");
      return;
    }
    if (!res.agentOnline) {
      toast.warning(
        "Crawl queued, but no agent is online. It runs as soon as one is back, or expires in 10 minutes.",
      );
      return;
    }
    toast.success("Bank crawl requested — the agent picks it up within ~30s");
  }, [requestBankCrawl, selectedCompanyId]);

  /**
   * The free-credit headroom for whatever the header has scoped to, ready to
   * show above the sheet. The cap is enforced per company, so several
   * companies in scope means several separate allowances — totalled for the
   * figure, listed in the tooltip, because a company can be out of room while
   * the total still looks healthy.
   */
  const fcHeadroom = useMemo(() => {
    if (fcCapPct <= 0) return null;
    const rows = fcAllowance.filter(
      (a) => a.left !== null && companyInScope(a.company_entity_id),
    );
    if (!rows.length) return null;
    const left = rows.reduce((a, r) => a + (r.left ?? 0), 0);
    const allowance = rows.reduce((a, r) => a + (r.allowance ?? 0), 0);
    const month = new Date(`${rows[0].month}T00:00:00`).toLocaleString("en-MY", {
      month: "short",
    });
    return {
      left,
      allowance,
      month,
      // Any single company out of room matters even when the total does not.
      someExhausted: rows.some((r) => (r.left ?? 0) <= 0),
      rows,
    };
  }, [fcAllowance, fcCapPct, companyInScope]);

  const tabs: { key: TabKey; label: string }[] = [
    { key: "deposit", label: "Deposit" },
    { key: "withdrawal", label: "Withdrawal" },
    { key: "rebate", label: "Rebate" },
    { key: "freecredit", label: "Free Credit" },
    { key: "transfer", label: "Game Transfer" },
    { key: "leaderwithdrawal", label: "Clear Bank" },
    // Both are open to the desk now: expenses for bank charges, settlements
    // because CS records them alongside the day's takings. Each is scoped
    // server-side to the caller's own tree, so "open" does not mean "all".
    { key: "leadertransfer" as const, label: "Leader Transfer" },
    { key: "expense" as const, label: "Expenses" },
    { key: "claim" as const, label: "Claims" },
  ];

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      {/* Always-on-top company info, above everything — the workbook's
          frozen block, in the dashboard's card language. */}
      <div className="shrink-0 px-3 pb-1 pt-2">
        <CompanyInfoPanel range={range} />
      </div>

      {/* Worksheet tabs — Excel style. */}
      <div className="flex shrink-0 items-end gap-0.5 border-b border-border bg-muted/40 px-2 pt-1.5">
        {tabs.map(({ key, label }) => (
          <button
            key={key}
            type="button"
            onClick={() => switchTab(key)}
            className={cn(
              "cursor-pointer whitespace-nowrap rounded-t-md border border-b-0 border-border px-4 py-1.5 text-[13px]",
              tab === key && !staffTab
                ? "-mb-px border-t-2 border-t-emerald-600 bg-background font-semibold text-emerald-700 dark:border-t-emerald-400 dark:text-emerald-400"
                : "bg-muted text-muted-foreground hover:bg-muted/70",
            )}
          >
            {label}
          </button>
        ))}
        {([["salary", "Salary"], ["penalty", "Staff Penalty"], ["leave", "Leave"]] as const).map(([key, label]) => (
          <button
            key={key}
            type="button"
            onClick={() => {
              setStaffTab(key);
              setPenaltyPrefill(null);
              setSelectedIds([]);
            }}
            className={cn(
              "cursor-pointer whitespace-nowrap rounded-t-md border border-b-0 border-border px-4 py-1.5 text-[13px]",
              staffTab === key
                ? "-mb-px border-t-2 border-t-emerald-600 bg-background font-semibold text-emerald-700 dark:border-t-emerald-400 dark:text-emerald-400"
                : "bg-muted text-muted-foreground hover:bg-muted/70",
            )}
          >
            {label}
          </button>
        ))}
      </div>

      {staffTab === "salary" ? (
        <SalarySheet />
      ) : staffTab === "penalty" ? (
        <PenaltySheet prefill={penaltyPrefill} />
      ) : staffTab === "leave" ? (
        <LeaveSheet />
      ) : (
      <>
      {/* Toolbar — two rows: search, dates and buttons; then the filter pills. */}
      <div className="shrink-0 space-y-1.5 border-b border-border px-3 py-2">
        <div className="flex flex-wrap items-center gap-2">
        <div className="relative">
          <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            data-page-search
            title="Press ⌘F / Ctrl+F (or /) to jump here"
            placeholder="Search rows…"
            className="h-8 w-52 pl-7 text-[13px]"
          />
        </div>
        {/* Date range: a quick preset, or type the edges (which makes it custom). */}
        <DateRangeControl preset={preset} range={range} onPreset={applyPreset} onEdge={setRangeEdge} />

        <span className="text-xs text-muted-foreground">
          {rowsLoading ? (
            <span className="inline-flex items-center gap-1">
              <Loader2 className="h-3 w-3 animate-spin" />
              Loading…
            </span>
          ) : (
            <>
              {rowCount.toLocaleString()} row{rowCount === 1 ? "" : "s"}
              {rowsLoadingMore && (
                <Loader2 className="ml-1 inline h-3 w-3 animate-spin" aria-label="Loading more" />
              )}
            </>
          )}
        </span>
        {searchCapped && (
          <span className="text-xs text-amber-700 dark:text-amber-400">
            Only the newest {MAX_SEARCH_ROWS.toLocaleString()} of{" "}
            {shownRange?.totals.rows.toLocaleString()} rows were searched — pick a shorter period
          </span>
        )}
        {!rowsLoading && rows.length > 0 && (
          <span
            className="rounded-full border border-border bg-muted/40 px-2.5 py-0.5 text-[11px] tabular-nums text-foreground"
            title={
              "Sum of the rows listed, after the dates, status and search." +
              (rowSums.left
                ? `\n${rowSums.left} failed / reversed / skipped row${rowSums.left === 1 ? " is" : "s are"} left out.`
                : "") +
              (rowsLoadingMore && narrowed ? "\nStill loading — the sum grows as the rest arrives." : "")
            }
          >
            {rowSums.parts.map((p, i) => (
              <span key={p.label}>
                {i > 0 && <span className="text-muted-foreground"> · </span>}
                <span className="text-muted-foreground">{p.label} </span>
                <span className="font-semibold">{fmtAmount(p.value)}</span>
              </span>
            ))}
            {rowSums.left > 0 && (
              <span className="text-muted-foreground"> · {rowSums.left} excluded</span>
            )}
          </span>
        )}

        {/* How much free credit is still giveable this month. The cap has
            always been enforced on save; shown here it stops CS typing rows
            that will bounce. */}
        {tab === "freecredit" && fcHeadroom && (
          <span
            title={
              `Free credit is capped at ${fcCapPct}% of the month's deposits.\n` +
              `Counts the calendar month, not the date range above.\n\n` +
              fcHeadroom.rows
                .map(
                  (r) =>
                    `${entityName(r.company_entity_id)}: ${formatRM(r.left ?? 0)} left ` +
                    `(${formatRM(r.allowance ?? 0)} allowed, ${formatRM(r.issued)} issued)`,
                )
                .join("\n")
            }
            className={cn(
              "rounded-full border px-2.5 py-0.5 text-[11px] font-medium tabular-nums",
              fcHeadroom.left <= 0
                ? "border-red-600/40 bg-red-50 text-red-700 dark:bg-red-950/40 dark:text-red-300"
                : fcHeadroom.someExhausted || fcHeadroom.left < fcHeadroom.allowance * 0.2
                  ? "border-amber-600/40 bg-amber-50 text-amber-800 dark:bg-amber-950/40 dark:text-amber-300"
                  : "border-emerald-600/40 bg-emerald-50 text-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-300",
            )}
          >
            {formatRM(fcHeadroom.left)} left of {formatRM(fcHeadroom.allowance)}
            <span className="ml-1 font-normal opacity-70">
              · {fcCapPct}% of {fcHeadroom.month} deposits
              {fcHeadroom.rows.length > 1 ? ` · ${fcHeadroom.rows.length} companies` : ""}
            </span>
          </span>
        )}

        <div className="ml-auto flex items-center gap-2">
          {tab === "deposit" && !isViewer && (
            <Button
              size="sm"
              variant="outline"
              className="h-8 cursor-pointer gap-1.5"
              onClick={handleCrawl}
              disabled={crawling}
              title={crawlHint(latestCrawl)}
            >
              {crawling ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Radar className="h-3.5 w-3.5" />
              )}
              {crawling
                ? latestCrawl?.status === "running"
                  ? "Crawling…"
                  : "Queued…"
                : "Crawl banks"}
            </Button>
          )}
          {MEMBER_TABS.has(tab) && !isViewer && (
            <Button
              size="sm"
              variant="outline"
              className="h-8 cursor-pointer gap-1.5"
              onClick={() => openCreatePlayer(null)}
              title="Create a member without leaving the sheet"
            >
              <UserPlus className="h-3.5 w-3.5" />
              New player
            </Button>
          )}
          <Button
            size="sm"
            variant="outline"
            className="h-8 cursor-pointer gap-1.5"
            onClick={async () => {
              setRefreshing(true);
              await Promise.all([refresh(), loadLedgers(), loadStaffErrorFlags()]);
              setRefreshing(false);
            }}
          >
            <RefreshCw className={cn("h-3.5 w-3.5", refreshing && "animate-spin")} />
            Refresh
          </Button>
          {!isViewer && (
            <Button
              size="sm"
              className="h-8 cursor-pointer gap-1.5 bg-emerald-700 text-white hover:bg-emerald-800"
              disabled={saving || readyCount === 0}
              onClick={handleCommit}
            >
              {saving ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Save className="h-3.5 w-3.5" />
              )}
              {saving
                ? "Saving…"
                : `Save ${readyCount > 0 ? `${readyCount} row${readyCount === 1 ? "" : "s"}` : "rows"}`}
              <span className="hidden text-[10px] opacity-70 lg:inline">{MOD_LABEL}S</span>
            </Button>
          )}
        </div>
        </div>
        {(statusOptions.length > 0 || tab === "rebate") && (
          <div className="flex flex-wrap items-center gap-2">
        {/* Status pills — click to light any number; none lit = all. */}
        {statusOptions.length > 0 && (
          <div className="flex flex-wrap items-center gap-1" role="group" aria-label="Status">
            {statusOptions.map(([value, label]) => {
              const on = statusFilters.has(value);
              return (
                <button
                  key={value}
                  type="button"
                  aria-pressed={on}
                  onClick={() => toggleStatus(value)}
                  className={cn(
                    "cursor-pointer rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition-colors",
                    on
                      ? "border-emerald-600 bg-emerald-600 text-white dark:border-emerald-500 dark:bg-emerald-500"
                      : "border-border bg-background text-muted-foreground hover:border-emerald-600/50 hover:text-foreground",
                  )}
                >
                  {label}
                </button>
              );
            })}
            {statusFilters.size > 0 && (
              <button
                type="button"
                onClick={() => setStatusFilters(new Set())}
                className="cursor-pointer px-1 text-[11px] text-muted-foreground hover:text-foreground"
                title="Show every status"
              >
                clear
              </button>
            )}
          </div>
        )}

        {/* Rebate sheet: plan pills, window, and generate. */}
        {tab === "rebate" && (
          <>
            <div className="flex flex-wrap items-center gap-1" role="group" aria-label="Rebate plan">
              {rebatePlans.map((b) => {
                const on = rebatePlanFilter.has(b.plan_id);
                return (
                  <button
                    key={b.plan_id}
                    type="button"
                    aria-pressed={on}
                    onClick={() => toggleRebatePlan(b.plan_id)}
                    title={`${BONUS_PERIOD_LABELS[b.period ?? "daily"]} · ${b.percentage}%`}
                    className={cn(
                      "cursor-pointer rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition-colors",
                      on
                        ? "border-sky-600 bg-sky-600 text-white dark:border-sky-500 dark:bg-sky-500"
                        : "border-border bg-background text-muted-foreground hover:border-sky-600/50 hover:text-foreground",
                    )}
                  >
                    {b.name}
                  </button>
                );
              })}
            </div>
            <Select
              value={rebateWindowFilter}
              onValueChange={(v) => setRebateWindowFilter(v ?? "all")}
              items={[{ value: "all", label: "All windows" }, ...rebateWindows]}
            >
              <SelectTrigger className="h-8 w-[220px] cursor-pointer text-[13px]">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all" className="cursor-pointer">
                  All windows
                </SelectItem>
                {rebateWindows.map((w) => (
                  <SelectItem key={w.value} value={w.value} className="cursor-pointer">
                    {w.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {!isViewer && (
              <Button
                size="sm"
                variant="outline"
                className="h-8 cursor-pointer gap-1.5"
                onClick={handleGenerateRebate}
                disabled={generatingRebate || rebatePlanFilter.size !== 1}
                title={
                  rebatePlanFilter.size === 1
                    ? "Build the list for the plan's latest closed window"
                    : "Light exactly one plan pill to generate its latest list"
                }
              >
                {generatingRebate ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <RefreshCw className="h-3.5 w-3.5" />
                )}
                Generate latest list
              </Button>
            )}
          </>
        )}
          </div>
        )}
      </div>

      {/* The grid fills everything that's left. */}
      <SheetGrid
        key={tab}
        // Widths are remembered per sheet: Deposit and Withdrawal hold
        // different things and get shaped differently.
        widthStorageKey={`transactions:${tab}`}
        columns={columns}
        rows={rows}
        drafts={drafts}
        onDraftsChange={onDraftsChange}
        filledFrom={filledFrom}
        draftStatus={draftStatus}
        flushRef={flushEdit}
        editingDraftRef={editingDraftRef}
        readOnly={isViewer || tab === "rebate"}
        committedEditable={committedEditable}
        committedEditValue={committedEditValue}
        onCommittedEdit={onCommittedEdit}
        onSelectedRowsChange={setSelectedIds}
        onSelectedDraftsChange={onSelectedDraftsChange}
        draftSuggestions={draftSuggestions}
        suggestionQuery={suggestionQuery}
        onSuggestionAction={onSuggestionAction}
        committedSuggestions={committedSuggestions}
        onEditStart={handleEditStart}
        // Re-fires after hydration so the initial jump lands on the entry
        // rows once the committed rows are actually there.
        focusKey={`${tab}:${hydrated}`}
        loading={rowsLoading}
        loadingMore={rowsLoadingMore && narrowed}
        // Not while filtering: the rows left out are already on their way.
        olderCount={narrowed ? 0 : olderCount}
        onLoadOlder={onLoadOlder}
        onLoadAll={onLoadAll}
      />
      </>
      )}

      {/* Floating action panel — pinned bottom-center over the sheet while
          saved rows are selected. Letters fire the actions; Esc clears. */}
      {!isViewer && selectedIds.length > 0 && (
        <div className="pointer-events-none absolute inset-x-0 bottom-14 z-40 flex justify-center">
          <div className="pointer-events-auto flex max-w-[92%] flex-wrap items-center justify-center gap-1.5 rounded-lg border border-emerald-600/40 bg-background/95 px-3 py-1.5 shadow-xl backdrop-blur">
            <span className="text-[11px] font-semibold text-emerald-800 dark:text-emerald-300">
              {selectedIds.length} selected
            </span>
            <button
              type="button"
              onClick={() => setSelectedIds([])}
              className="cursor-pointer text-muted-foreground hover:text-foreground"
              title="Clear selection (Esc)"
            >
              <X className="h-3.5 w-3.5" />
            </button>
            {selectedPlayerId && (
              <Button
                size="xs"
                variant="outline"
                onClick={handleViewPlayer}
                title="Open the player's details"
                className="cursor-pointer gap-1"
              >
                <User className="h-3 w-3" />
                Player
                <ActionKbd action="viewPlayer" />
              </Button>
            )}
            {staffErrorSource && (
              <Button
                size="xs"
                variant="outline"
                onClick={handleStaffError}
                title="Record a staff penalty for this row — the CS and credit fill in"
                className="cursor-pointer gap-1"
              >
                <CircleAlert className="h-3 w-3" />
                Staff error
              </Button>
            )}
            {can.assign && (
              <Button
                size="xs"
                variant="outline"
                disabled={acting}
                onClick={handleAssignToMe}
                title={allMine ? "Release your claim on these rows" : "Claim these rows"}
                className="cursor-pointer gap-1"
              >
                {allMine ? (
                  <>
                    <UserMinus className="h-3 w-3" />
                    Unassign
                  </>
                ) : (
                  <>
                    <UserCheck className="h-3 w-3" />
                    Assign to me
                  </>
                )}
                <ActionKbd action="assign" />
              </Button>
            )}
            {can.approve && (
              <Button
                size="xs"
                disabled={acting || !can.approveMine}
                onClick={handleApprove}
                title={can.approveMine ? undefined : "Assign to me first — actions run only on rows you've claimed"}
                className="cursor-pointer gap-1 bg-emerald-700 text-white hover:bg-emerald-800 disabled:cursor-not-allowed"
              >
                <CheckCircle2 className="h-3 w-3" />
                Approve
                <ActionKbd action="advance" light />
              </Button>
            )}
            {can.complete && (
              <Button
                size="xs"
                variant="outline"
                disabled={acting}
                onClick={handleComplete}
                className="cursor-pointer gap-1"
              >
                <CheckCircle2 className="h-3 w-3" />
                Complete
                <ActionKbd action="finish" />
              </Button>
            )}
            {can.retryDep && (
              <Button
                size="xs"
                variant="outline"
                disabled={acting}
                onClick={handleRetryDeposits}
                className="cursor-pointer gap-1"
              >
                <RotateCcw className="h-3 w-3" />
                Retry
                <ActionKbd action="retry" />
              </Button>
            )}
            {can.rejectDep && (
              <Button
                size="xs"
                variant="outline"
                disabled={acting || !can.rejectDepMine}
                title={can.rejectDepMine ? undefined : "Assign to me first — actions run only on rows you've claimed"}
                onClick={handleRejectDeposits}
                className="cursor-pointer gap-1 border-red-300 text-red-700 hover:bg-red-50 dark:text-red-300"
              >
                <Ban className="h-3 w-3" />
                Reject
              </Button>
            )}
            {can.pull && (
              <Button
                size="xs"
                disabled={acting}
                onClick={handlePull}
                className="cursor-pointer gap-1 bg-emerald-700 text-white hover:bg-emerald-800"
              >
                <HandCoins className="h-3 w-3" />
                Pull credits
                <ActionKbd action="advance" light />
              </Button>
            )}
            {can.paid && (
              <Button
                size="xs"
                disabled={acting}
                onClick={handleMarkPaid}
                className="cursor-pointer gap-1 bg-emerald-700 text-white hover:bg-emerald-800"
              >
                <CheckCircle2 className="h-3 w-3" />
                Mark paid
                <ActionKbd action="finish" light />
              </Button>
            )}
            {can.rejectWd && (
              <Button
                size="xs"
                variant="outline"
                disabled={acting || !can.rejectWdMine}
                title={can.rejectWdMine ? undefined : "Assign to me first — actions run only on rows you've claimed"}
                onClick={handleRejectWithdrawals}
                className="cursor-pointer gap-1 border-red-300 text-red-700 hover:bg-red-50 dark:text-red-300"
              >
                <Ban className="h-3 w-3" />
                Reject
              </Button>
            )}
            {can.retryTf && (
              <Button
                size="xs"
                variant="outline"
                disabled={acting}
                onClick={handleRetryTransfers}
                className="cursor-pointer gap-1"
              >
                <RotateCcw className="h-3 w-3" />
                Retry
                <ActionKbd action="retry" />
              </Button>
            )}
            {(can.delCash || can.delLt) && (
              <Button
                size="xs"
                variant="outline"
                disabled={acting}
                onClick={can.delCash ? handleDeleteCashOuts : handleDeleteLeaderTransfers}
                title="Delete these rows and put the money back"
                className="cursor-pointer gap-1 border-red-300 text-red-700 hover:bg-red-50 dark:text-red-300"
              >
                <Trash2 className="h-3 w-3" />
                Delete
                <Kbd k={`${DEL_LABEL}D`} />
              </Button>
            )}
            {(can.delDep || can.delWd || can.delFc || can.delTf) && (
              <Button
                size="xs"
                variant="outline"
                disabled={acting || !(can.delDepMine || can.delWdMine || can.delFcMine || can.delTfMine)}
                onClick={
                  can.delDep
                    ? handleDeleteDeposits
                    : can.delWd
                      ? handleDeleteWithdrawals
                      : can.delTf
                        ? handleDeleteTransfers
                        : handleDeleteFreeCredits
                }
                title={
                  can.delDepMine || can.delWdMine || can.delFcMine || can.delTfMine
                    ? "Delete these rows and put back everything they moved"
                    : can.delTf
                      ? "Only the CS who keyed these, or a leader, can delete them"
                      : "Assign to me first — actions run only on rows you've claimed"
                }
                className="cursor-pointer gap-1 border-red-300 text-red-700 hover:bg-red-50 dark:text-red-300"
              >
                <Trash2 className="h-3 w-3" />
                Delete
                <Kbd k={`${DEL_LABEL}D`} />
              </Button>
            )}
            {can.settleClaim && (
              <Button
                size="xs"
                variant="outline"
                disabled={acting}
                onClick={handleSettleClaims}
                title="Record that they have been paid back — no bank balance moves"
                className="cursor-pointer gap-1 border-emerald-300 text-emerald-700 hover:bg-emerald-50 dark:text-emerald-300"
              >
                Mark settled
              </Button>
            )}
            {can.reopenClaim && (
              <Button
                size="xs"
                variant="outline"
                disabled={acting}
                onClick={handleReopenClaims}
                title="Put the claim back to outstanding"
                className="cursor-pointer gap-1"
              >
                Reopen
              </Button>
            )}
            {can.delClaim && (
              <Button
                size="xs"
                variant="outline"
                disabled={acting}
                onClick={handleDeleteClaims}
                className="cursor-pointer gap-1 border-red-300 text-red-700 hover:bg-red-50 dark:text-red-300"
              >
                <Trash2 className="h-3 w-3" />
                Delete
                <Kbd k={`${DEL_LABEL}D`} />
              </Button>
            )}
            {can.delExp && (
              <Button
                size="xs"
                variant="outline"
                disabled={acting}
                onClick={handleDeleteExpenses}
                className="cursor-pointer gap-1 border-red-300 text-red-700 hover:bg-red-50 dark:text-red-300"
              >
                <Trash2 className="h-3 w-3" />
                Delete
                <Kbd k={`${DEL_LABEL}D`} />
              </Button>
            )}
            {can.revCash && (
              <Button
                size="xs"
                variant="outline"
                disabled={acting}
                onClick={handleReverseCashOuts}
                title="Put the amount back on the bank account"
                className="cursor-pointer gap-1 border-red-300 text-red-700 hover:bg-red-50 dark:text-red-300"
              >
                <Undo2 className="h-3 w-3" />
                Reverse
              </Button>
            )}
            {can.payReb && (
              <>
                {/* By hand is the main action: no agent has ever completed a
                    credit, so a rebate queued for one is never paid. */}
                <Button
                  size="xs"
                  disabled={acting}
                  onClick={() => handlePayRebates(true)}
                  title="CS already credited the game by hand — book it"
                  className="cursor-pointer gap-1"
                >
                  <HandCoins className="h-3 w-3" />
                  Paid by hand
                </Button>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={acting}
                  onClick={() => handlePayRebates(false)}
                  title="Queue a free credit for the agent"
                  className="cursor-pointer gap-1"
                >
                  <Play className="h-3 w-3" />
                  Queue for agent
                </Button>
              </>
            )}
            {can.skipReb && (
              <Button
                size="xs"
                variant="outline"
                disabled={acting}
                onClick={() => void setRebateStatus("skipped")}
                title="Leave these out of the payout"
                className="cursor-pointer gap-1"
              >
                <Ban className="h-3 w-3" />
                Skip
              </Button>
            )}
            {can.unskipReb && (
              <Button
                size="xs"
                variant="outline"
                disabled={acting}
                onClick={() => void setRebateStatus("pending")}
                title="Put these back on the payout list"
                className="cursor-pointer gap-1"
              >
                <RotateCcw className="h-3 w-3" />
                Unskip
              </Button>
            )}
          </div>
        </div>
      )}

      {confirmData && (
        <ConfirmActionDialog
          open
          onOpenChange={(o) => {
            if (!o) setConfirming(null);
          }}
          title={confirmData.title}
          description={confirmData.description}
          summary={confirmData.summary}
          items={confirmData.items}
          confirmLabel={confirmData.confirmLabel}
          tone="danger"
          onConfirm={async () => {
            await confirmData.run();
            setConfirming(null);
          }}
        />
      )}

      {/* Create a member without leaving the sheet. Opened by the toolbar
          button, or by the "New player" row at the foot of a Member Code
          list — in which case the code it mints drops into the cell that
          asked, so the half-typed row carries on where it left off. */}
      <CreatePlayerModal
        open={createOpen}
        onOpenChange={(o) => {
          setCreateOpen(o);
          if (!o) setCreateFor(null);
        }}
        prefill={{ prefix: createPrefix }}
        onCreated={(player) => {
          const at = createFor;
          setCreateFor(null);
          if (!at) return;
          setDraftsByTab((prev) => {
            const filled = prev[tab].map((row, i) =>
              i === at.draftIndex
                ? row.map((v, c) => (c === at.col ? player.username : v))
                : row,
            );
            let processed = enrichMemberChanges(prev[tab], filled);
            if (tab === "deposit") processed = computeDepositDerived(processed);
            return { ...prev, [tab]: padDrafts(processed, tab) };
          });
        }}
      />
    </div>
  );
}
