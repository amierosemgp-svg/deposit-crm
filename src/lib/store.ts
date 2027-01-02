"use client";

import { create } from "zustand";
import type {
  CompanyLeader,
  LeaderMembership,
  ApiKeyRow,
  BankAccount,
  BankAccountRole,
  BankMovements,
  BankTransfer,
  BonusOption,
  BonusPlan,
  BotCommand,
  CompanyView,
  BotHealth,
  Deposit,
  Entity,
  Claim,
  ClaimStatus,
  Expense,
  ExpenseCategory,
  GameAccountStock,
  GameCredit,
  GameTransfer,
  Me,
  Player,
  ProviderBoAccount,
  ProviderBoAdjustment,
  ReferralBonus,
  ServerSettings,
  User,
  Withdrawal,
} from "./types";

export type Notification = {
  id: string;
  kind: "deposit" | "withdrawal" | "topup" | "pullback" | "transfer" | "system";
  message: string;
  createdAt: number;
};

export type MutationResult = {
  ok: boolean;
  error?: string;
  /** Saved, but something about it needs saying — see the deposit PATCH. */
  warning?: string;
};

export type DepositPatch = Partial<
  Pick<
    Deposit,
    | "bonus_percentage"
    | "bonus_plan_id"
    | "selected_game"
    | "selected_game_username"
    | "player_id"
    | "deposit_amount"
    | "bank_name"
    | "received_into_account_id"
    | "deposit_date"
  >
> & { bonus_override_reason?: string };

/**
 * A deposit with an edit applied, before the server has answered — the bonus
 * and total follow a new percentage, the member's code follows a new player.
 * Shared by the store and the sheet's range rows so both show the same guess.
 */
export function applyDepositPatch(d: Deposit, patch: DepositPatch, players: Player[]): Deposit {
  const next = { ...d, ...patch };
  if (patch.bonus_percentage !== undefined) {
    const bonusAmt = +((d.deposit_amount * patch.bonus_percentage) / 100).toFixed(2);
    next.bonus_amount = bonusAmt;
    next.total_amount = +(d.deposit_amount + bonusAmt).toFixed(2);
  }
  if (patch.player_id !== undefined) {
    const p = players.find((x) => x.player_id === patch.player_id);
    if (p) {
      next.player_username = p.username;
      next.company_entity_id = p.company_entity_id;
    }
  }
  return next;
}

async function api<T = unknown>(
  path: string,
  init?: RequestInit,
): Promise<{ ok: boolean; status: number; data: T | null; error?: string }> {
  try {
    const res = await fetch(path, {
      ...init,
      headers: {
        ...(init?.body ? { "Content-Type": "application/json" } : {}),
        ...init?.headers,
      },
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        data,
        error: (data as { error?: string } | null)?.error ?? `Request failed (${res.status})`,
      };
    }
    return { ok: true, status: res.status, data };
  } catch {
    return { ok: false, status: 0, data: null, error: "Network error" };
  }
}

type StateResponse = {
  me: Me;
  entities: Entity[];
  companyLeaders: CompanyLeader[];
  /** Extra companies leaders hold — see LeaderMembership. */
  leaderMemberships: LeaderMembership[];
  users: User[];
  /** Members per company. The roster itself is no longer sent — see below. */
  playerCounts: { company_entity_id: number; members: number }[];
  deposits: Deposit[];
  withdrawals: Withdrawal[];
  gameTransfers: GameTransfer[];
  bankAccounts: BankAccount[];
  /**
   * What the bank-transfer and leader-transfer pickers offer. bankAccounts,
   * widened for a CS desk to every account in its company — see /api/state.
   */
  transferAccounts: (BankAccount & {
    entity_name?: string;
    entity_parent_id?: number | null;
  })[];
  /**
   * Leaders a CS desk may name on a settlement, across the whole house — names
   * and the companies each holds. Empty for other roles: their users list
   * already has them.
   */
  transferLeaders: {
    user_id: number;
    full_name: string;
    entity_id: number;
    status: string;
    held_entity_ids: number[];
  }[];
  /** Casinos each nameable leader runs, by user id — the sheet's From / To Casino cells. */
  leaderCasinos: Record<number, { id: number; name: string }[]>;
  /** Names of house staff outside the reader's own tree, by user id (see /api/state). */
  staffNames: Record<number, string>;
  bankTransfers: BankTransfer[];
  boAccounts: ProviderBoAccount[];
  boAdjustments: ProviderBoAdjustment[];
  bonusPlans: BonusPlan[];
  referralBonuses: ReferralBonus[];
  expenses: Expense[];
  claims: Claim[];
  botHealth: BotHealth[];
  botCommands: BotCommand[];
  gameAccountStock: GameAccountStock[];
  settings: ServerSettings;
};

type Store = {
  hydrated: boolean;
  me: Me | null;
  entities: Entity[];
  /** Who currently runs each company — a company may have more than one. */
  companyLeaders: CompanyLeader[];
  /** Extra companies leaders hold — see LeaderMembership. */
  leaderMemberships: LeaderMembership[];
  users: User[];
  /**
   * Members we have actually looked at — NOT the roster.
   *
   * Every member used to live here, shipped whole by /api/state. At twelve
   * thousand that was 8 MB re-sent on most polls. This is now a cache: rows the
   * sheets drew, results a search returned, a profile that was opened. Treat it
   * as "what we happen to know", never as "everyone" — anything that needs to
   * look across the whole roster must ask the server (searchPlayers,
   * listPlayers, playerCounts).
   */
  players: Player[];
  /** Members per company, for the counts the hierarchy pages show. */
  playerCounts: { company_entity_id: number; members: number }[];
  deposits: Deposit[];
  withdrawals: Withdrawal[];
  /** Balances of the players some screen asked for — see loadGameCredits. */
  gameCredits: GameCredit[];
  /** Whose balances have arrived; a player missing here is unknown, not zero. */
  gameCreditPlayers: Set<number>;
  gameTransfers: GameTransfer[];
  bankAccounts: BankAccount[];
  /**
   * What the bank-transfer and leader-transfer pickers offer. bankAccounts,
   * widened for a CS desk to every account in its company — see /api/state.
   */
  transferAccounts: (BankAccount & {
    entity_name?: string;
    entity_parent_id?: number | null;
  })[];
  /**
   * Leaders a CS desk may name on a settlement, across the whole house — names
   * and the companies each holds. Empty for other roles: their users list
   * already has them.
   */
  transferLeaders: {
    user_id: number;
    full_name: string;
    entity_id: number;
    status: string;
    held_entity_ids: number[];
  }[];
  /** Casinos each nameable leader runs, by user id — the sheet's From / To Casino cells. */
  leaderCasinos: Record<number, { id: number; name: string }[]>;
  /** Names of house staff outside the reader's own tree, by user id (see /api/state). */
  staffNames: Record<number, string>;
  bankTransfers: BankTransfer[];
  boAccounts: ProviderBoAccount[];
  boAdjustments: ProviderBoAdjustment[];
  bonusPlans: BonusPlan[];
  referralBonuses: ReferralBonus[];
  expenses: Expense[];
  claims: Claim[];
  botHealth: BotHealth[];
  /** Recent on-demand agent commands — drives the Crawl banks button. */
  botCommands: BotCommand[];
  gameAccountStock: GameAccountStock[];
  settings: ServerSettings;
  notifications: Notification[];
  /**
   * Bumped on every successful poll or mutation.
   *
   * Most screens re-render on their own because they read the arrays this
   * store holds. Anything that fetches its own figures from another endpoint
   * has nothing to react to — it would sit on stale numbers until the page was
   * reloaded, which is what the bank cards did after a deposit was saved or
   * deleted. Depending on this counter puts them back in step with everything
   * else on screen.
   */
  dataVersion: number;

  /** Sidebar collapsed to an icon rail (toggled from the top nav). */
  sidebarCollapsed: boolean;
  toggleSidebar: () => void;
  /** The menu drawer, used below lg where the sidebar is not docked. */
  mobileMenuOpen: boolean;
  setMobileMenuOpen: (open: boolean) => void;

  /** Company selector in the top nav — null = all visible companies. */
  selectedCompanyId: number | null;
  setSelectedCompanyId: (companyId: number | null) => void;
  /** "View as leader" selector (main-company only) — null = all leaders. */
  selectedLeaderId: number | null;
  setSelectedLeaderId: (leaderId: number | null) => void;
  /**
   * Is a company within the current top-nav scope? A specific company wins;
   * otherwise a selected leader constrains to its companies; otherwise all.
   * `null` company (e.g. unmatched deposits) is never in a narrowed scope.
   */
  companyInScope: (companyId: number | null | undefined) => boolean;

  // --- hydration ---
  refresh: () => Promise<void>;
  /** One re-read shortly after the last of several quick edits. */
  refreshSoon: () => void;
  /** Run several actions with one re-read at the end instead of one each. */
  batch: <T>(run: () => Promise<T>) => Promise<T>;
  startPolling: () => void;
  stopPolling: () => void;

  // --- derived helpers ---
  companies: () => CompanyView[];
  /** Player's balance for a game — summed across all its logins, or one login. */
  getCreditBalance: (playerId: number, game: string, gameUsername?: string) => number;
  userName: (userId?: number | null) => string;
  playerById: (playerId?: number | null) => Player | undefined;
  entityName: (entityId?: number | null) => string;
  games: () => string[];
  banks: () => string[];
  /** Games with an active BO/kiosk login for a company; null → full catalog. */
  kioskGames: (companyId: number | null) => string[];

  /** Look up a bonus by id — for naming the plan a deposit already carries. */
  bonusPlanById: (planId?: number | null) => BonusPlan | undefined;

  // --- mutations (API-backed; refresh() after success) ---
  /**
   * Ask the server which bonuses this player qualifies for at this amount.
   * Not cached: eligibility depends on the player's live deposit/withdrawal
   * history, and a stale "eligible" is exactly the answer that misleads.
   */
  fetchBonusOptions: (input: {
    playerId: number;
    amount: number;
    depositId?: number;
  }) => Promise<{ ok: boolean; options?: BonusOption[]; error?: string }>;
  updateDepositDraft: (
    depositId: number,
    patch: DepositPatch,
  ) => Promise<MutationResult & { deposit?: Deposit }>;
  approveDeposit: (depositId: number) => Promise<MutationResult>;
  completeDeposit: (depositId: number) => Promise<MutationResult>;
  rejectDeposit: (depositId: number) => Promise<MutationResult>;
  reprocessDeposit: (depositId: number) => Promise<MutationResult>;
  /** Ask the agent to re-read the banks now instead of waiting for its sweep. */
  requestBankCrawl: (input?: {
    company_entity_id?: number | null;
    bank_account_id?: number | null;
  }) => Promise<
    MutationResult & { deduped?: boolean; agentOnline?: boolean }
  >;
  createDepositIntent: (input: {
    player_id: number;
    amount: number;
    bank_name: string;
    status?: "pending_match" | "pending";
    selected_game?: string;
    selected_game_username?: string;
    bonus_plan_id?: number | null;
    bonus_percentage?: number;
    bonus_override_reason?: string;
    receipt_url?: string;
    skip_bot?: boolean;
  }) => Promise<MutationResult>;
  createWithdrawal: (input: {
    player_id: number;
    /** Omit when withdraw_all is set — the agent discovers the figure. */
    requested_amount?: number;
    withdraw_all?: boolean;
    game_name: string;
    game_username?: string;
    bank_name?: string;
    bank_account_number?: string;
    skip_bot?: boolean;
  }) => Promise<MutationResult>;
  pullCreditsForWithdrawal: (withdrawalId: number) => Promise<MutationResult>;
  rejectWithdrawal: (withdrawalId: number) => Promise<MutationResult>;
  markWithdrawalPaid: (
    withdrawalId: number,
    opts?: { paid_from_account_id?: number; proof_url?: string },
  ) => Promise<MutationResult>;
  createGameTransfer: (input: {
    playerId: number;
    fromGame: string;
    toGame: string;
    fromGameUsername?: string;
    toGameUsername?: string;
    /** Omit when transferAll is set — the agent discovers the figure. */
    amount?: number;
    transferAll?: boolean;
  }) => Promise<MutationResult>;
  /**
   * Put a failed transfer back in the agent's queue. Nothing moved when it
   * failed, so this re-requests the same move rather than reversing anything.
   */
  reprocessGameTransfer: (transferId: number) => Promise<MutationResult>;
  /**
   * Claim transactions so other agents can see who's on them (or release
   * them). Pass `id` for one or `ids` for a batch; returns how many actually
   * changed and how many were skipped because someone else holds them.
   */
  setAssignment: (input: {
    kind: "deposit" | "withdrawal" | "game_transfer";
    id?: number;
    ids?: number[];
    assign?: boolean;
  }) => Promise<MutationResult & { changed?: number; skipped?: number }>;
  /** Give a player the next free pooled account for a game. */
  autoAssignGameAccount: (
    playerId: number,
    gameName: string,
  ) => Promise<MutationResult>;
  /** Set (or clear, with null) who referred this player. */
  setUpline: (
    playerId: number,
    uplinePlayerId: number | null,
  ) => Promise<MutationResult>;
  /** Hand a pending referral bonus to the upline as game credit. */
  assignReferralBonus: (
    bonusId: number,
    input: { game_name: string; skip_bot?: boolean; note?: string },
  ) => Promise<MutationResult>;
  createPlayer: (input: {
    username: string;
    full_name: string;
    telegram_username?: string;
    company_entity_id: number;
    /** Convert from a lead-list distribution — member code auto-numbered. */
    source_dist_id?: number;
    contact_number?: string;
    wechat_id?: string;
    notes?: string;
    bank_accounts?: { bank_name: string; account_number: string; account_holder: string }[];
    game_accounts?: { game_name: string; game_username: string }[];
  }) => Promise<MutationResult>;
  importPlayers: (
    rows: Parameters<Store["createPlayer"]>[0][],
  ) => Promise<MutationResult>;
  updatePlayer: (
    playerId: number,
    patch: Partial<
      Pick<
        Player,
        | "full_name"
        | "contact_number"
        | "telegram_username"
        | "wechat_id"
        | "status"
        | "notes"
        | "bank_accounts"
        | "game_accounts"
      >
    >,
  ) => Promise<MutationResult>;
  addBankAccount: (input: {
    entity_id: number;
    role: BankAccountRole;
    bank_name: string;
    account_number: string;
    account_holder: string;
    label?: string;
    /** Enterprise logins only — the company ID entered before the user ID. */
    login_company_id?: string;
    login_id?: string;
    login_password?: string;
    login_pin?: string;
    device_id?: string;
    current_balance?: number;
    status?: "active" | "inactive";
  }) => Promise<MutationResult>;
  updateBankAccount: (
    accountId: number,
    patch: Record<string, unknown>,
  ) => Promise<MutationResult>;
  deleteBankAccount: (accountId: number) => Promise<MutationResult>;
  createBankTransfer: (input: {
    fromAccountId: number;
    toAccountId: number;
    amount: number;
    reference?: string;
    notes?: string;
    skip_bot?: boolean;
  }) => Promise<MutationResult>;
  confirmBankTransfer: (transferId: number) => Promise<MutationResult>;
  /** Correct a settled transfer — either account, amount, notes; re-books the banks. */
  updateBankTransfer: (
    transferId: number,
    patch: { from_account_id?: number; to_account_id?: number; amount?: number; notes?: string | null },
  ) => Promise<MutationResult>;
  rejectBankTransfer: (transferId: number) => Promise<MutationResult>;
  /** Record cash a leader took out of a company account; debits the account. */
  recordBankCashOut: (input: {
    accountId: number;
    amount: number;
    takenByEntityId?: number | null;
    takenBy?: string;
    occurredAt?: string;
    notes?: string;
  }) => Promise<MutationResult>;
  /** Undo a cash-out (leaders/admins): the amount goes back on the account. */
  reverseBankCashOut: (cashOutId: number) => Promise<MutationResult>;
  addBoAccount: (input: {
    company_entity_id: number;
    game_name: string;
    bo_username: string;
    bo_url?: string;
    bo_password: string;
    bo_pin?: string;
    bo_label?: string;
    current_credit?: number;
    status?: "active" | "inactive";
    notes?: string;
  }) => Promise<MutationResult>;
  updateBoAccount: (
    boAccountId: number,
    patch: Record<string, unknown>,
  ) => Promise<MutationResult>;
  deleteBoAccount: (boAccountId: number) => Promise<MutationResult>;
  createBonusPlan: (input: {
    name: string;
    type: "welcome" | "recurring" | "rebate";
    period?: "daily" | "weekly" | "monthly" | null;
    percentage: number;
    min_deposit?: number;
    min_loss?: number;
    company_entity_id?: number | null;
    status?: "active" | "inactive";
    notes?: string | null;
  }) => Promise<MutationResult>;
  updateBonusPlan: (
    planId: number,
    patch: Partial<Parameters<Store["createBonusPlan"]>[0]>,
  ) => Promise<MutationResult>;
  deleteBonusPlan: (planId: number) => Promise<MutationResult>;
  adjustBoCredit: (input: {
    boAccountId: number;
    amount: number;
    reason: string;
  }) => Promise<MutationResult>;
  createExpense: (input: {
    expense_date: string;
    category: ExpenseCategory;
    description: string;
    amount: number;
    company_entity_id?: number | null;
    notes?: string;
    /** Paid out of a bank account, or out of a leader's cash. Never both. */
    paid_from_account_id?: number | null;
    paid_from_cash_entity_id?: number | null;
  }) => Promise<MutationResult>;
  /**
   * Record money a person put in that the company owes back. Moves no balance:
   * the money is already in the account. Settling is what moves it.
   */
  createClaim: (input: {
    entity_id: number;
    claimed_by_user_id: number;
    amount: number;
    occurred_at: string;
    reason: string;
    paid_into_account_id?: number | null;
    notes?: string;
  }) => Promise<MutationResult>;
  /**
   * Settle a claim, reopen one, or cancel it. Naming the account on settle
   * pays the claimant out of it in the same step.
   */
  setClaimStatus: (
    claimId: number,
    status: ClaimStatus,
    settledFromAccountId?: number | null,
  ) => Promise<MutationResult>;
  deleteClaim: (claimId: number) => Promise<MutationResult>;
  /**
   * Make sure these members are in the cache, fetching the ones that are not.
   *
   * What a sheet calls after drawing its rows: it knows the player ids on the
   * page and needs their codes, game logins and payout accounts. Safe to call
   * on every render — ids already held cost nothing.
   */
  hydratePlayers: (ids: (number | null | undefined)[]) => Promise<void>;
  /** Read (or re-read) these players' game balances. Use useGameCredits. */
  loadGameCredits: (ids: number[]) => Promise<void>;
  /**
   * Search the roster on the server. Results are merged into the cache, so a
   * member picked from a search is then available to every lookup.
   */
  searchPlayers: (
    q: string,
    opts?: { companyId?: number | null; limit?: number },
  ) => Promise<Player[]>;
  /** The members with exactly these codes. Much quicker than a search. */
  playersByCode: (codes: string[], opts?: { companyId?: number | null }) => Promise<Player[]>;
  /**
   * Every member holding one of these game logins, matched exactly. Null when
   * any part of the lookup failed: half an answer can't say a login is unique.
   * `sameCode` is everyone in reach using those members' codes, themselves
   * included: two casinos can give the same code to different people.
   */
  playersByLogin: (
    logins: string[],
    opts?: { companyId?: number | null },
  ) => Promise<{
    players: Player[];
    sameCode: { player_id: number; code: string; company_entity_id: number }[];
  } | null>;
  /** One page of the roster, with the total, for a list that pages. */
  listPlayers: (opts: {
    q?: string;
    companyId?: number | null;
    limit?: number;
    offset?: number;
    /** Member-code series, e.g. "GA". */
    prefix?: string;
    /** "never", "within:30", "over:90". */
    lastDep?: string;
    /** Members introduced by this player. */
    uplineId?: number;
    /**
     * "archived" for the archive itself, "all" for both. Omitted means live
     * members only — archived ones are out of the roster by default.
     */
    status?: "archived" | "all";
  }) => Promise<{ players: Player[]; total: number }>;
  /** The member-code series in use, and what each would issue next. */
  loadCodeSeries: (
    companyId?: number | null,
  ) => Promise<{ prefix: string; next: number; width: number; members: number }[]>;
  /**
   * What moved through each bank account over a period — every source, not
   * just deposits and withdrawals. Aggregated server-side because the
   * deposits held here are only the most recent few hundred.
   */
  loadBankMovements: (opts: {
    from?: string | null;
    to?: string | null;
    companyId?: number | null;
  }) => Promise<BankMovements>;
  deleteExpense: (expenseId: number) => Promise<MutationResult>;
  /**
   * Remove a worksheet row keyed wrong — a mistyped figure, or the same one
   * entered twice. Each endpoint unwinds what its row booked (bank, kiosk
   * float, member balance and totals) before the row goes.
   */
  deleteDeposit: (depositId: number) => Promise<MutationResult>;
  deleteWithdrawal: (withdrawalId: number) => Promise<MutationResult>;
  /** Keyed on the ledger row's transaction_id — that row IS the sheet's row. */
  deleteFreeCredit: (transactionId: number) => Promise<MutationResult>;
  deleteGameTransfer: (transferId: number) => Promise<MutationResult>;
  /** A clear-bank row that should not exist; the money goes back on the account. */
  deleteCashOut: (cashOutId: number) => Promise<MutationResult>;
  /** A settlement keyed wrong; both banks go back. */
  deleteLeaderTransfer: (transferId: number) => Promise<MutationResult>;
  addEntity: (input: {
    parent_entity_id: number;
    entity_type: "leader" | "company" | "cs";
    name: string;
  }) => Promise<MutationResult>;
  updateEntity: (
    entityId: number,
    patch: { name?: string; status?: "active" | "inactive" },
  ) => Promise<MutationResult>;
  addUser: (input: {
    username: string;
    /** Both omitted for a main-company account; the server derives them. */
    email?: string;
    full_name?: string;
    password: string;
    role: "company_leader" | "cs_agent" | "viewer";
    entity_id: number;
    /** Required for a leader: their cash on hand at onboarding. */
    opening_cash?: number;
  }) => Promise<MutationResult>;

  // --- admin / settings ---
  apiKeys: ApiKeyRow[];
  fetchApiKeys: () => Promise<void>;
  createApiKey: (input: {
    label: string;
    company_entity_id?: number | null;
    allowed_ips?: string[];
  }) => Promise<{ ok: boolean; key?: string; error?: string }>;
  updateApiKey: (
    keyId: number,
    patch: {
      label?: string;
      status?: "active" | "inactive";
      allowed_ips?: string[] | null;
      company_entity_id?: number | null;
    },
  ) => Promise<MutationResult>;
  deleteApiKey: (keyId: number) => Promise<MutationResult>;
  addCsAgent: (input: {
    company_entity_id: number;
    full_name: string;
    username: string;
    email: string;
    password: string;
  }) => Promise<MutationResult>;
  addLeader: (input: {
    full_name: string;
    company_name?: string;
    username: string;
    email: string;
    password: string;
    opening_cash: number;
  }) => Promise<MutationResult>;
  updateUser: (
    userId: number,
    patch: { full_name?: string; status?: "active" | "inactive"; opening_cash?: number },
  ) => Promise<MutationResult>;
  deleteUser: (userId: number) => Promise<MutationResult>;
  changePassword: (input: {
    current_password: string;
    new_password: string;
  }) => Promise<MutationResult>;
  updateSetting: (patch: {
    transfer_auto_confirm_hours?: number;
    min_withdrawal_amount?: number;
    games?: string[];
    rebate_cutoffs?: ServerSettings["rebate_cutoffs"];
    banks?: string[];
    device_policy?: ServerSettings["device_policy"];
    referral_bonus_pct_by_company?: Record<string, number>;
  }) => Promise<MutationResult>;

  uploadFile: (file: File) => Promise<{ ok: boolean; url?: string; error?: string }>;
  logout: () => Promise<void>;

  pushNotification: (n: Omit<Notification, "id" | "createdAt">) => void;
  clearNotifications: () => void;
};

let pollTimer: ReturnType<typeof setInterval> | null = null;
/** How often an idle tab re-reads; a save or an action re-reads at once. */
export const POLL_MS = 60_000;
/** Edits close together share one re-read, this long after the last. */
const SETTLE_MS = 400;
let soonTimer: ReturnType<typeof setTimeout> | null = null;
/** Bulk actions running: their rows share one re-read at the end. */
let batches = 0;
/** Edits shown before the server confirmed them: how many are out, and a count of all. */
let editsOut = 0;
let editCount = 0;
let knownDepositIds: Set<number> | null = null;

/** Player ids hydratePlayers has asked for and not heard back on. */
const hydrating = new Set<number>();

/**
 * Fold freshly fetched members into the cache, newest copy winning.
 *
 * Replaces rather than appends on a repeat id, so a member edited in one screen
 * is not left stale for another. The cache is deliberately unbounded within a
 * session: a shift touches a few hundred members, not twelve thousand.
 */
function mergePlayers(
  set: (partial: Partial<Store>) => void,
  get: () => Store,
  incoming: Player[],
): void {
  if (!incoming.length) return;
  const byId = new Map(get().players.map((p) => [p.player_id, p]));
  for (const p of incoming) byId.set(p.player_id, p);
  set({ players: [...byId.values()] });
}

export const useStore = create<Store>((set, get) => {
  async function mutate(
    path: string,
    init: RequestInit,
    okMessage?: { kind: Notification["kind"]; message: string },
  ): Promise<MutationResult> {
    const res = await api(path, init);
    if (!res.ok) return { ok: false, error: res.error };
    if (okMessage) get().pushNotification(okMessage);
    if (!batches) await get().refresh();
    return { ok: true };
  }

  return {
    hydrated: false,
    me: null,
    entities: [],
    companyLeaders: [],
    leaderMemberships: [],
    users: [],
    players: [],
    playerCounts: [],
    deposits: [],
    withdrawals: [],
    gameCredits: [],
    gameCreditPlayers: new Set(),
    gameTransfers: [],
    bankAccounts: [],
    transferAccounts: [],
    transferLeaders: [],
    leaderCasinos: {},
    staffNames: {},
    bankTransfers: [],
    boAccounts: [],
    boAdjustments: [],
    bonusPlans: [],
    referralBonuses: [],
    expenses: [],
    claims: [],
    botHealth: [],
    botCommands: [],
    gameAccountStock: [],
    settings: {},
    notifications: [],
    dataVersion: 0,
    sidebarCollapsed: false,
    toggleSidebar: () =>
      set((s) => ({ sidebarCollapsed: !s.sidebarCollapsed })),
    mobileMenuOpen: false,
    setMobileMenuOpen: (open) => set({ mobileMenuOpen: open }),

    selectedCompanyId: null,
    setSelectedCompanyId: (companyId) => set({ selectedCompanyId: companyId }),
    selectedLeaderId: null,
    setSelectedLeaderId: (leaderId) => {
      // Drop a company selection that no longer belongs to the chosen leader.
      const { selectedCompanyId } = get();
      let nextCompany = selectedCompanyId;
      if (leaderId != null && selectedCompanyId != null) {
        const comp = get()
          .companies()
          .find((c) => c.company_id === selectedCompanyId);
        if (comp?.leader_entity_id !== leaderId) nextCompany = null;
      }
      set({ selectedLeaderId: leaderId, selectedCompanyId: nextCompany });
    },
    companyInScope: (companyId) => {
      const { selectedCompanyId, selectedLeaderId } = get();
      if (selectedCompanyId != null) return companyId === selectedCompanyId;
      if (selectedLeaderId != null) {
        if (companyId == null) return false;
        const comp = get()
          .companies()
          .find((c) => c.company_id === companyId);
        return comp?.leader_entity_id === selectedLeaderId;
      }
      return true;
    },

    refreshSoon: () => {
      if (soonTimer) clearTimeout(soonTimer);
      soonTimer = setTimeout(() => {
        soonTimer = null;
        void get().refresh();
      }, SETTLE_MS);
    },

    batch: async (run) => {
      batches++;
      try {
        return await run();
      } finally {
        batches--;
        if (!batches) await get().refresh();
      }
    },

    refresh: async () => {
      const editsBefore = editCount;
      // The minute runs from the last read, whatever asked for it.
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = setInterval(() => void get().refresh(), POLL_MS);
      }
      const res = await api<StateResponse>("/api/state?balances=0");
      if (!res.ok) {
        if (res.status === 401 && typeof window !== "undefined") {
          // The token may still verify at the Edge proxy (e.g. it was killed by
          // the session-epoch, which only the DB knows) — so a bare redirect to
          // /login bounces straight back to /dashboard and loops. Clear the
          // cookie first, then land on /login with no session at all.
          await fetch("/api/auth/logout", { method: "POST" }).catch(() => {});
          window.location.href = "/login";
        }
        return;
      }
      // An edit made while this was on its way may not be in it, and applying it
      // would flip that row back. Read again once the edit has settled.
      if (editsOut || editsBefore !== editCount) {
        get().refreshSoon();
        return;
      }
      const data = res.data!;
      // Flag deposits that appeared since the previous poll (green flash + bell)
      const incoming = new Set(data.deposits.map((d) => d.deposit_id));
      let flagged = data.deposits;
      if (knownDepositIds) {
        const fresh = data.deposits.filter((d) => !knownDepositIds!.has(d.deposit_id));
        if (fresh.length) {
          flagged = data.deposits.map((d) =>
            knownDepositIds!.has(d.deposit_id) ? d : { ...d, is_new: true },
          );
          for (const d of fresh) {
            get().pushNotification({
              kind: "deposit",
              message: `New deposit detected: ${d.player_username ?? d.bank_description ?? "unmatched"} — RM ${d.deposit_amount.toFixed(2)} via ${d.bank_name}`,
            });
          }
        }
      }
      knownDepositIds = incoming;
      // `data` carries no players, and zustand merges shallowly, so the cache
      // of members we have already looked at survives the poll untouched.
      set({
        ...data,
        deposits: flagged,
        hydrated: true,
        dataVersion: get().dataVersion + 1,
      });
    },

    startPolling: () => {
      if (pollTimer) return;
      void get().refresh();
      pollTimer = setInterval(() => void get().refresh(), POLL_MS);
    },
    stopPolling: () => {
      if (pollTimer) clearInterval(pollTimer);
      pollTimer = null;
    },

    companies: () => {
      const { entities } = get();
      const byId = new Map(entities.map((e) => [e.entity_id, e]));
      return entities
        .filter((e) => e.entity_type === "company")
        .map((e) => ({
          company_id: e.entity_id,
          company_name: e.name,
          leader_entity_id: e.parent_entity_id,
          leader_name: e.parent_entity_id
            ? (byId.get(e.parent_entity_id)?.name ?? "")
            : "",
          status: e.status,
        }));
    },

    getCreditBalance: (playerId, game, gameUsername) =>
      get()
        .gameCredits.filter(
          (c) =>
            c.player_id === playerId &&
            c.game_name.toLowerCase() === game.toLowerCase() &&
            (gameUsername === undefined ||
              (c.game_username ?? "").toLowerCase() === gameUsername.toLowerCase()),
        )
        .reduce((sum, c) => sum + c.current_balance, 0),

    userName: (userId) =>
      get().users.find((u) => u.user_id === userId)?.full_name ??
      get().transferLeaders.find((u) => u.user_id === userId)?.full_name ??
      (userId != null ? get().staffNames[userId] : undefined) ??
      "—",

    playerById: (playerId) =>
      get().players.find((p) => p.player_id === playerId),

    entityName: (entityId) =>
      get().entities.find((e) => e.entity_id === entityId)?.name ?? "—",

    games: () => get().settings.games ?? ["Mega888", "Pussy888", "918Kiss", "XE88"],
    banks: () =>
      get().settings.banks ?? ["Maybank", "CIMB", "Hong Leong", "Public Bank"],

    // Games a company can actually be topped up with: those with an active
    // provider back-office (kiosk) login the agent can sign in to. Pass null
    // (company not yet known) to fall back to the full games catalog.
    kioskGames: (companyId) => {
      if (companyId == null) return get().games();
      const seen = new Set<string>();
      for (const bo of get().boAccounts) {
        if (bo.company_entity_id === companyId && bo.status === "active") {
          seen.add(bo.game_name);
        }
      }
      return get()
        .games()
        .filter((g) => seen.has(g));
    },

    bonusPlanById: (planId) =>
      get().bonusPlans.find((p) => p.plan_id === planId),

    fetchBonusOptions: async ({ playerId, amount, depositId }) => {
      const query = new URLSearchParams({ amount: String(amount) });
      if (depositId) query.set("deposit_id", String(depositId));
      const res = await api<{ options: BonusOption[] }>(
        `/api/players/${playerId}/bonus-eligibility?${query}`,
      );
      if (!res.ok) return { ok: false, error: res.error };
      return { ok: true, options: res.data?.options ?? [] };
    },

    updateDepositDraft: async (depositId, patch) => {
      // Fully optimistic: reflect the change in the row immediately and do NOT
      // block on a full /api/state refresh (which sweeps + re-queries everything
      // and round-trips the DB — the source of the seconds-long lag when picking
      // a game/bonus or assigning a player). One re-read follows once the edits
      // pause; on failure we refresh to revert.
      const players = get().players;
      set({
        deposits: get().deposits.map((d) =>
          d.deposit_id === depositId ? applyDepositPatch(d, patch, players) : d,
        ),
      });
      editsOut++;
      editCount++;
      const res = await api<{ deposit: Deposit; warning?: string }>(`/api/deposits/${depositId}`, {
        method: "PATCH",
        body: JSON.stringify(patch),
      });
      editsOut--;
      if (!res.ok) {
        await get().refresh(); // revert the optimistic row to server truth
        return { ok: false, error: res.error };
      }
      // Take the server's row over the guess. A plan's payout isn't derivable
      // here — a rebate is a share of the player's losses, not of this deposit —
      // so the optimistic math above is only ever right for a bare percentage.
      const saved = res.data?.deposit;
      if (saved) {
        set({
          deposits: get().deposits.map((d) =>
            d.deposit_id === depositId ? { ...d, ...saved } : d,
          ),
        });
      }
      get().refreshSoon();
      return {
        ok: true,
        ...(saved ? { deposit: saved } : {}),
        ...(res.data?.warning ? { warning: res.data.warning } : {}),
      };
    },

    approveDeposit: async (depositId) => {
      const d = get().deposits.find((x) => x.deposit_id === depositId);
      const result = await mutate(`/api/deposits/${depositId}/approve`, {
        method: "POST",
      });
      if (result.ok && d) {
        get().pushNotification({
          kind: "topup",
          message: d.skip_bot
            ? `Approved — RM ${d.total_amount.toFixed(2)} for ${d.player_username} (${d.selected_game}); complete it once topped up`
            : `Approved — RM ${d.total_amount.toFixed(2)} top-up dispatched to the bot for ${d.player_username} (${d.selected_game})`,
        });
      }
      return result;
    },

    completeDeposit: (depositId) =>
      mutate(
        `/api/deposits/${depositId}/complete`,
        { method: "POST" },
        { kind: "topup", message: "Deposit completed — credit booked" },
      ),

    rejectDeposit: (depositId) =>
      mutate(`/api/deposits/${depositId}/reject`, { method: "POST" }),

    reprocessDeposit: async (depositId) => {
      // Optimistic: flip the row to "pending" immediately so CS sees it become
      // editable/approvable on click — not on the next poll. mutate()
      // refreshes on success to reconcile with the server; on failure we refresh
      // to revert the row back to "failed".
      set({
        deposits: get().deposits.map((d) =>
          d.deposit_id === depositId
            ? { ...d, status: "pending", game_topup_reference: null }
            : d,
        ),
      });
      const result = await mutate(`/api/deposits/${depositId}/reprocess`, {
        method: "POST",
      });
      if (!result.ok) await get().refresh();
      return result;
    },

    requestBankCrawl: async (input) => {
      const res = await api<{
        command: BotCommand;
        deduped: boolean;
        agent_online: boolean;
      }>("/api/bot-commands", {
        method: "POST",
        body: JSON.stringify({
          command: "crawl_bank",
          company_entity_id: input?.company_entity_id ?? null,
          bank_account_id: input?.bank_account_id ?? null,
        }),
      });
      if (!res.ok) return { ok: false, error: res.error };

      // Put the queued command into state now rather than waiting for
      // the next poll — the button has to show "Crawling…" on the click that
      // caused it, or the user presses it again.
      const command = res.data?.command;
      if (command) {
        set({
          botCommands: [
            command,
            ...get().botCommands.filter(
              (c) => c.command_id !== command.command_id,
            ),
          ],
        });
      }
      return {
        ok: true,
        deduped: res.data?.deduped ?? false,
        agentOnline: res.data?.agent_online ?? false,
      };
    },

    createDepositIntent: (input) =>
      mutate("/api/deposits", { method: "POST", body: JSON.stringify(input) }),

    createWithdrawal: (input) =>
      mutate("/api/withdrawals", { method: "POST", body: JSON.stringify(input) }),

    rejectWithdrawal: (withdrawalId) =>
      mutate(
        `/api/withdrawals/${withdrawalId}/reject`,
        { method: "POST" },
        { kind: "withdrawal", message: "Withdrawal rejected" },
      ),

    pullCreditsForWithdrawal: async (withdrawalId) => {
      const w = get().withdrawals.find((x) => x.withdrawal_id === withdrawalId);
      const result = await mutate(`/api/withdrawals/${withdrawalId}/pull`, {
        method: "POST",
      });
      if (result.ok && w) {
        get().pushNotification({
          kind: "pullback",
          message: `Pulled credits from ${w.game_name} back to CRM`,
        });
      }
      return result;
    },

    markWithdrawalPaid: (withdrawalId, opts) =>
      mutate(
        `/api/withdrawals/${withdrawalId}/paid`,
        { method: "POST", body: JSON.stringify(opts ?? {}) },
        { kind: "withdrawal", message: "Withdrawal marked as paid" },
      ),

    createGameTransfer: ({
      playerId,
      fromGame,
      toGame,
      fromGameUsername,
      toGameUsername,
      amount,
      transferAll,
    }) =>
      mutate("/api/game-transfers", {
        method: "POST",
        body: JSON.stringify({
          player_id: playerId,
          from_game: fromGame,
          to_game: toGame,
          from_game_username: fromGameUsername,
          to_game_username: toGameUsername,
          amount,
          transfer_all: transferAll ?? false,
        }),
      }),

    reprocessGameTransfer: (transferId) =>
      mutate(`/api/game-transfers/${transferId}/reprocess`, { method: "POST" }),

    setAssignment: async ({ kind, id, ids, assign = true }) => {
      // Optimistic, for the same reason updateDepositDraft is: awaiting a full
      // /api/state here made one click cost ~14 queries, two write sweeps and
      // the entire player list — seconds of spinner for a claim the server
      // settles in under 10ms. The row is updated here, the POST confirms it,
      // and one re-read afterwards reconciles anything this got wrong.
      const targetIds = ids ?? (id !== undefined ? [id] : []);
      const me = get().me;
      const claimed = new Set(targetIds);
      const patch = {
        assigned_to_user_id: assign ? (me?.user_id ?? null) : null,
        assigned_at: assign ? new Date().toISOString() : null,
      };

      if (me && targetIds.length) {
        if (kind === "deposit") {
          set({
            deposits: get().deposits.map((d) =>
              claimed.has(d.deposit_id) ? { ...d, ...patch } : d,
            ),
          });
        } else if (kind === "withdrawal") {
          set({
            withdrawals: get().withdrawals.map((w) =>
              claimed.has(w.withdrawal_id) ? { ...w, ...patch } : w,
            ),
          });
        } else {
          set({
            gameTransfers: get().gameTransfers.map((t) =>
              claimed.has(t.transfer_id) ? { ...t, ...patch } : t,
            ),
          });
        }
      }

      editsOut++;
      editCount++;
      const res = await api<{ changed: number; skipped: number }>(
        "/api/assignments",
        { method: "POST", body: JSON.stringify({ kind, id, ids, assign }) },
      );
      editsOut--;
      if (!res.ok) {
        await get().refresh(); // the claim was refused — put the rows back
        return { ok: false, error: res.error };
      }

      // Rows the server wouldn't move (someone else holds them, or they're past
      // the point of release) are now wrong on screen, so that is waited for.
      const skipped = res.data?.skipped ?? 0;
      if (skipped > 0) await get().refresh();
      else get().refreshSoon();

      return {
        ok: true,
        changed: res.data?.changed ?? 0,
        skipped,
      };
    },

    autoAssignGameAccount: (playerId, gameName) =>
      mutate(`/api/players/${playerId}/auto-assign-game`, {
        method: "POST",
        body: JSON.stringify({ game_name: gameName }),
      }),

    setUpline: async (playerId, uplinePlayerId) => {
      const res = await api<{ player: Player }>(
        `/api/players/${playerId}/upline`,
        {
          method: "PUT",
          body: JSON.stringify({ upline_player_id: uplinePlayerId }),
        },
      );
      if (!res.ok) return { ok: false, error: res.error };

      // Patch the one row from the response instead of awaiting a full
      // /api/state refetch. On production a round trip is ~1s and /api/state
      // makes about fifteen of them plus two sweeps, so awaiting it made a
      // one-field change take several seconds of nothing.
      const updated = res.data?.player;
      if (updated) {
        set((s) => ({
          players: s.players.map((p) =>
            p.player_id === updated.player_id ? { ...p, ...updated } : p,
          ),
        }));
      }
      // Reconcile the rest in the background — a referral bonus may have been
      // created by this change. Deliberately not awaited.
      void get().refresh();
      return { ok: true };
    },

    assignReferralBonus: (bonusId, input) =>
      mutate(`/api/referral-bonuses/${bonusId}/assign`, {
        method: "POST",
        body: JSON.stringify(input),
      }),

    createPlayer: (input) =>
      mutate("/api/players", { method: "POST", body: JSON.stringify(input) }),

    importPlayers: (rows) =>
      mutate(
        "/api/players",
        { method: "POST", body: JSON.stringify(rows) },
        {
          kind: "system",
          message: `Imported ${rows.length} player${rows.length === 1 ? "" : "s"}`,
        },
      ),

    updatePlayer: (playerId, patch) =>
      mutate(`/api/players/${playerId}`, {
        method: "PATCH",
        body: JSON.stringify(patch),
      }),

    addBankAccount: (input) =>
      mutate("/api/bank-accounts", { method: "POST", body: JSON.stringify(input) }),

    updateBankAccount: (accountId, patch) =>
      mutate(`/api/bank-accounts/${accountId}`, {
        method: "PATCH",
        body: JSON.stringify(patch),
      }),

    deleteBankAccount: (accountId) =>
      mutate(`/api/bank-accounts/${accountId}`, { method: "DELETE" }),

    recordBankCashOut: ({ accountId, amount, takenByEntityId, takenBy, occurredAt, notes }) =>
      mutate(
        "/api/bank-accounts/cash-outs",
        {
          method: "POST",
          body: JSON.stringify({
            account_id: accountId,
            amount,
            taken_by_entity_id: takenByEntityId ?? null,
            taken_by: takenBy,
            occurred_at: occurredAt,
            notes,
          }),
        },
        { kind: "transfer", message: `Cash-out of RM ${amount.toFixed(2)} recorded` },
      ),
    reverseBankCashOut: (cashOutId) =>
      mutate(
        `/api/bank-accounts/cash-outs/${cashOutId}/reverse`,
        { method: "POST" },
        { kind: "transfer", message: "Cash-out reversed — amount back on the account" },
      ),
    createBankTransfer: ({
      fromAccountId,
      toAccountId,
      amount,
      reference,
      notes,
      skip_bot,
    }) =>
      mutate(
        "/api/transfers",
        {
          method: "POST",
          body: JSON.stringify({
            from_account_id: fromAccountId,
            to_account_id: toAccountId,
            amount,
            reference,
            notes,
            skip_bot,
          }),
        },
        {
          kind: "transfer",
          // Manual transfers settle on creation; only agent-handled ones wait.
          message:
            skip_bot === false
              ? `Transfer of RM ${amount.toFixed(2)} initiated — awaiting recipient confirmation`
              : `Transfer of RM ${amount.toFixed(2)} recorded — both accounts updated`,
        },
      ),

    updateBankTransfer: (transferId, patch) =>
      mutate(
        `/api/transfers/${transferId}`,
        { method: "PATCH", body: JSON.stringify(patch) },
        { kind: "transfer", message: "Transfer corrected — both accounts re-booked" },
      ),

    confirmBankTransfer: (transferId) =>
      mutate(
        `/api/transfers/${transferId}/confirm`,
        { method: "POST" },
        { kind: "transfer", message: "Transfer confirmed — funds credited" },
      ),

    rejectBankTransfer: (transferId) =>
      mutate(
        `/api/transfers/${transferId}/reject`,
        { method: "POST" },
        { kind: "transfer", message: "Transfer rejected — sender refunded" },
      ),

    addBoAccount: (input) =>
      mutate("/api/bo-accounts", { method: "POST", body: JSON.stringify(input) }),

    updateBoAccount: (boAccountId, patch) =>
      mutate(`/api/bo-accounts/${boAccountId}`, {
        method: "PATCH",
        body: JSON.stringify(patch),
      }),

    deleteBoAccount: (boAccountId) =>
      mutate(`/api/bo-accounts/${boAccountId}`, { method: "DELETE" }),

    adjustBoCredit: ({ boAccountId, amount, reason }) =>
      mutate(`/api/bo-accounts/${boAccountId}`, {
        method: "PATCH",
        body: JSON.stringify({ adjust_amount: amount, adjust_reason: reason }),
      }),

    createBonusPlan: (input) =>
      mutate("/api/bonus-plans", { method: "POST", body: JSON.stringify(input) }),

    updateBonusPlan: (planId, patch) =>
      mutate(`/api/bonus-plans/${planId}`, {
        method: "PATCH",
        body: JSON.stringify(patch),
      }),

    deleteBonusPlan: (planId) =>
      mutate(`/api/bonus-plans/${planId}`, { method: "DELETE" }),

    createExpense: (input) =>
      mutate("/api/expenses", { method: "POST", body: JSON.stringify(input) }),

    createClaim: (input) =>
      mutate("/api/claims", { method: "POST", body: JSON.stringify(input) }),
    setClaimStatus: (claimId, status, settledFromAccountId) =>
      mutate(`/api/claims/${claimId}`, {
        method: "PATCH",
        body: JSON.stringify({
          status,
          settled_from_account_id: settledFromAccountId ?? null,
        }),
      }),
    deleteClaim: (claimId) => mutate(`/api/claims/${claimId}`, { method: "DELETE" }),
    loadGameCredits: async (ids) => {
      const chunks: number[][] = [];
      for (let i = 0; i < ids.length; i += 500) chunks.push(ids.slice(i, i + 500));
      await Promise.all(
        chunks.map(async (chunk) => {
          const res = await api<{ game_credits: GameCredit[] }>(
            `/api/game-credits?players=${chunk.join(",")}`,
          );
          // A failed read keeps what was there; the next poll asks again.
          if (!res.ok || !res.data) return;
          const fresh = res.data.game_credits;
          const asked = new Set(chunk);
          set((s) => ({
            gameCredits: s.gameCredits.filter((c) => !asked.has(c.player_id)).concat(fresh),
            gameCreditPlayers: new Set([...s.gameCreditPlayers, ...chunk]),
          }));
        }),
      );
    },

    hydratePlayers: async (ids) => {
      const want = [...new Set(ids.filter((id): id is number => typeof id === "number" && id > 0))];
      if (!want.length) return;
      const have = new Set(get().players.map((p) => p.player_id));
      // Ids already on their way count as had: a sheet loading a month in
      // pages asks again with every page that lands.
      const missing = want.filter((id) => !have.has(id) && !hydrating.has(id));
      if (!missing.length) return;
      for (const id of missing) hydrating.add(id);
      // One request per 500, the server's cap; a few at a time rather than
      // one after another — a month of deposits is ~20 of them.
      const chunks: number[][] = [];
      for (let i = 0; i < missing.length; i += 500) chunks.push(missing.slice(i, i + 500));
      const worker = async () => {
        for (let chunk = chunks.shift(); chunk; chunk = chunks.shift()) {
          try {
            const res = await api<{ players: Player[] }>(`/api/players?ids=${chunk.join(",")}`);
            if (res.ok && res.data) mergePlayers(set, get, res.data.players);
          } finally {
            for (const id of chunk) hydrating.delete(id);
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(4, chunks.length) }, worker));
    },

    searchPlayers: async (q, opts) => {
      const qs = new URLSearchParams({ q, limit: String(opts?.limit ?? 25), total: "0" });
      if (opts?.companyId != null) qs.set("company", String(opts.companyId));
      const res = await api<{ players: Player[] }>(`/api/players?${qs}`);
      if (!res.ok || !res.data) return [];
      mergePlayers(set, get, res.data.players);
      return res.data.players;
    },

    playersByCode: async (codes, opts) => {
      const found: Player[] = [];
      for (let i = 0; i < codes.length; i += 100) {
        const qs = new URLSearchParams();
        for (const c of codes.slice(i, i + 100)) qs.append("code", c);
        if (opts?.companyId != null) qs.set("company", String(opts.companyId));
        const res = await api<{ players: Player[] }>(`/api/players?${qs}`);
        if (res.ok && res.data) found.push(...res.data.players);
      }
      mergePlayers(set, get, found);
      return found;
    },

    playersByLogin: async (logins, opts) => {
      type SameCode = { player_id: number; code: string; company_entity_id: number };
      const found = new Map<number, Player>();
      const sameCode = new Map<number, SameCode>();
      for (let i = 0; i < logins.length; i += 100) {
        const qs = new URLSearchParams();
        for (const l of logins.slice(i, i + 100)) qs.append("login", l);
        if (opts?.companyId != null) qs.set("company", String(opts.companyId));
        const res = await api<{ players: Player[]; same_code?: SameCode[] }>(
          `/api/players?${qs}`,
        );
        if (!res.ok || !res.data) return null;
        for (const p of res.data.players) found.set(p.player_id, p);
        for (const s of res.data.same_code ?? []) sameCode.set(s.player_id, s);
      }
      const list = [...found.values()];
      mergePlayers(set, get, list);
      return { players: list, sameCode: [...sameCode.values()] };
    },

    listPlayers: async ({ q, companyId, limit = 100, offset = 0, prefix, lastDep, uplineId, status }) => {
      const qs = new URLSearchParams({ limit: String(limit), offset: String(offset) });
      if (q) qs.set("q", q);
      if (companyId != null) qs.set("company", String(companyId));
      if (prefix) qs.set("prefix", prefix);
      if (lastDep) qs.set("last_dep", lastDep);
      if (uplineId != null) qs.set("upline", String(uplineId));
      if (status) qs.set("status", status);
      const res = await api<{ players: Player[]; total: number }>(`/api/players?${qs}`);
      if (!res.ok || !res.data) return { players: [], total: 0 };
      mergePlayers(set, get, res.data.players);
      return { players: res.data.players, total: res.data.total };
    },

    loadCodeSeries: async (companyId) => {
      const qs = companyId != null ? `?company=${companyId}` : "";
      const res = await api<{
        series: { prefix: string; next: number; width: number; members: number }[];
      }>(`/api/players/code-series${qs}`);
      return res.ok && res.data ? res.data.series : [];
    },

    loadBankMovements: async ({ from, to, companyId }) => {
      const qs = new URLSearchParams();
      if (from) qs.set("from", from);
      if (to) qs.set("to", to);
      if (companyId != null) qs.set("company", String(companyId));
      const q = qs.toString();
      const res = await api<BankMovements>(
        `/api/bank-movements${q ? `?${q}` : ""}`,
      );
      return res.ok && res.data
        ? res.data
        : { accounts: [], totals: [] };
    },

    deleteExpense: (expenseId) =>
      mutate(`/api/expenses/${expenseId}`, { method: "DELETE" }),

    deleteDeposit: (depositId) =>
      mutate(`/api/deposits/${depositId}`, { method: "DELETE" }),
    deleteWithdrawal: (withdrawalId) =>
      mutate(`/api/withdrawals/${withdrawalId}`, { method: "DELETE" }),
    deleteFreeCredit: (transactionId) =>
      mutate(`/api/free-credits/${transactionId}`, { method: "DELETE" }),
    deleteGameTransfer: (transferId) =>
      mutate(`/api/game-transfers/${transferId}`, { method: "DELETE" }),
    deleteCashOut: (cashOutId) =>
      mutate(`/api/bank-accounts/cash-outs/${cashOutId}`, { method: "DELETE" }),
    deleteLeaderTransfer: (transferId) =>
      mutate(`/api/leader-transfers/${transferId}`, { method: "DELETE" }),

    addEntity: (input) =>
      mutate("/api/entities", { method: "POST", body: JSON.stringify(input) }),

    updateEntity: (entityId, patch) =>
      mutate(`/api/entities/${entityId}`, {
        method: "PATCH",
        body: JSON.stringify(patch),
      }),

    addUser: (input) =>
      mutate("/api/users", { method: "POST", body: JSON.stringify(input) }),

    // --- admin / settings ---
    apiKeys: [],

    fetchApiKeys: async () => {
      const res = await api<{ apiKeys: ApiKeyRow[] }>("/api/api-keys");
      if (res.ok && res.data) set({ apiKeys: res.data.apiKeys });
    },

    createApiKey: async (input) => {
      const res = await api<{ key: string }>("/api/api-keys", {
        method: "POST",
        body: JSON.stringify(input),
      });
      if (!res.ok) return { ok: false, error: res.error };
      await get().fetchApiKeys();
      get().pushNotification({ kind: "system", message: `API key "${input.label}" created` });
      return { ok: true, key: res.data?.key };
    },

    updateApiKey: async (keyId, patch) => {
      const res = await api(`/api/api-keys/${keyId}`, {
        method: "PATCH",
        body: JSON.stringify(patch),
      });
      if (!res.ok) return { ok: false, error: res.error };
      await get().fetchApiKeys();
      return { ok: true };
    },

    deleteApiKey: async (keyId) => {
      const res = await api(`/api/api-keys/${keyId}`, { method: "DELETE" });
      if (!res.ok) return { ok: false, error: res.error };
      await get().fetchApiKeys();
      return { ok: true };
    },

    addCsAgent: (input) =>
      mutate(
        "/api/team/cs-agent",
        { method: "POST", body: JSON.stringify(input) },
        { kind: "system", message: `CS agent ${input.full_name} added` },
      ),

    addLeader: (input) =>
      mutate(
        "/api/team/leader",
        { method: "POST", body: JSON.stringify(input) },
        { kind: "system", message: `Leader ${input.full_name} added` },
      ),

    updateUser: (userId, patch) =>
      mutate(`/api/users/${userId}`, {
        method: "PATCH",
        body: JSON.stringify(patch),
      }),

    deleteUser: (userId) =>
      mutate(`/api/users/${userId}`, { method: "DELETE" }),

    changePassword: async (input) => {
      const res = await api("/api/auth/change-password", {
        method: "POST",
        body: JSON.stringify(input),
      });
      if (!res.ok) return { ok: false, error: res.error };
      get().pushNotification({ kind: "system", message: "Password changed" });
      return { ok: true };
    },

    updateSetting: async (patch) => {
      const res = await api("/api/settings", {
        method: "PATCH",
        body: JSON.stringify(patch),
      });
      if (!res.ok) return { ok: false, error: res.error };
      await get().refresh();
      get().pushNotification({ kind: "system", message: "Settings updated" });
      return { ok: true };
    },

    uploadFile: async (file) => {
      const form = new FormData();
      form.append("file", file);
      const res = await fetch("/api/uploads", { method: "POST", body: form });
      const data = await res.json().catch(() => null);
      if (!res.ok) return { ok: false, error: data?.error ?? "Upload failed" };
      return { ok: true, url: data.url };
    },

    logout: async () => {
      get().stopPolling();
      await fetch("/api/auth/logout", { method: "POST" });
      window.location.href = "/login";
    },

    pushNotification: (n) => {
      const notif: Notification = {
        ...n,
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        createdAt: Date.now(),
      };
      set((s) => ({ notifications: [notif, ...s.notifications].slice(0, 20) }));
    },

    clearNotifications: () => set({ notifications: [] }),
  };
});
