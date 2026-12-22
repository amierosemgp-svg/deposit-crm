// Shapes mirror the API/DB (see src/db/schema.ts).

import type { CsLimitMap } from "@/lib/cs-limits-shared";

export type UserRole = "super_admin" | "company_leader" | "cs_agent" | "viewer";

export type EntityType = "main_company" | "leader" | "company" | "cs";

export type Entity = {
  entity_id: number;
  parent_entity_id: number | null;
  entity_type: EntityType;
  name: string;
  status: "active" | "inactive";
  created_at: string;
};

export type User = {
  user_id: number;
  username: string;
  full_name: string;
  email?: string;
  role: UserRole;
  entity_id: number;
  status: "active" | "inactive";
  last_login_at: string | null;
  created_at: string;
  /** Sign-in asks for a Telegram code after the password. */
  two_factor_enabled?: boolean;
  /** The @handle codes are sent to, once enrolled. */
  telegram_username?: string | null;
  /** IPs / CIDR ranges this account may sign in from. Empty = anywhere. */
  ip_allowlist?: string[];
  /** Leaders: cash on hand when onboarded. Null = not entered yet. */
  opening_cash?: number | null;
  opening_cash_at?: string | null;
};

export type Me = User & {
  companyIds: number[] | null; // null = unrestricted
  ownedEntityIds: number[] | null;
};

/** Derived view over company entities — convenient for dropdowns/filters. */
export type CompanyView = {
  company_id: number; // entity_id of the company
  company_name: string;
  leader_entity_id: number | null;
  leader_name: string;
  status: "active" | "inactive";
};

// Games & banks come from server settings; these are fallbacks.
export type GameName = string;
export const GAMES: string[] = ["Mega888", "Pussy888", "918Kiss", "XE88"];
export type BankName = string;
export const BANKS: string[] = [
  "Maybank",
  "CIMB",
  "Hong Leong",
  "Public Bank",
  "RHB",
  "BSN",
  "Ambank",
];

/**
 * What entitles a player to a bonus:
 *  - welcome   — their first deposit, once ever
 *  - recurring — claimable once per period (daily/weekly/monthly)
 *  - rebate    — a share of what they lost over the period, once per period
 */
export type ReferralBonusStatus = "pending" | "assigned" | "cancelled";

/**
 * A "recommend bonus": what an upline earns when a player they referred makes
 * their first deposit. Distinct from a deposit's own bonus — this one is paid
 * to a *different* player than the one who deposited, which is why it needs its
 * own row in the payout report rather than folding into the deposit's figure.
 */
export type ReferralBonus = {
  bonus_id: number;
  /** Who earns it. */
  upline_player_id: number;
  /** Whose first deposit triggered it. */
  downline_player_id: number;
  downline_username: string | null;
  downline_full_name: string | null;
  deposit_id: number | null;
  /** The downline's qualifying deposit. */
  deposit_amount: number;
  bonus_percentage: number;
  bonus_amount: number;
  status: ReferralBonusStatus;
  /** Which of the upline's games the credit went to. Null until assigned. */
  game_name: string | null;
  skip_bot: boolean;
  game_transfer_id: number | null;
  assigned_by_user_id: number | null;
  /** When it was actually credited. Null while still pending. */
  assigned_at: string | null;
  note: string | null;
  created_at: string;
};

export type BonusPlanType = "welcome" | "recurring" | "rebate";

export type BonusPeriod = "daily" | "weekly" | "monthly";

export type BonusPlan = {
  plan_id: number;
  name: string;
  type: BonusPlanType;
  /** Null only for a welcome bonus, which is claimed once ever. */
  period: BonusPeriod | null;
  percentage: number;
  min_deposit: number;
  /** Rebate only: the loss the player must be carrying to qualify. */
  min_loss: number;
  /** Null = offered to every company. */
  company_entity_id: number | null;
  status: "active" | "inactive";
  notes?: string | null;
  created_at: string;
  updated_at: string;
};

/** One bonus as offered for a specific player and deposit amount. */
export type BonusOption = {
  plan_id: number;
  name: string;
  type: BonusPlanType;
  period: BonusPeriod | null;
  percentage: number;
  min_deposit: number;
  min_loss: number;
  eligible: boolean;
  /** Why not, in the words CS should repeat to the player. Null when eligible. */
  reason: string | null;
  bonus_amount: number;
  /** What the percentage was applied to — the deposit, or the loss for a rebate. */
  basis_amount: number;
  /** Rebate only: deposits minus withdrawals over the period. */
  net_loss: number | null;
};

export const BONUS_TYPE_LABELS: Record<BonusPlanType, string> = {
  welcome: "Welcome",
  recurring: "Recurring",
  rebate: "Rebate",
};

export const BONUS_PERIOD_LABELS: Record<BonusPeriod, string> = {
  daily: "Daily",
  weekly: "Weekly",
  monthly: "Monthly",
};

export type PlayerBankAccount = {
  bank_name: string;
  account_number: string;
  account_holder: string;
};

export type PlayerGameAccount = {
  game_name: string;
  game_username: string;
};

/**
 * "suspended" is a live member on hold; "archived" is a member added by
 * mistake — kept for their history, never offered for selection again.
 */
export type PlayerStatus = "active" | "suspended" | "archived";

/** Can this member still be picked for new work? */
export function isSelectable(p: { status: PlayerStatus }) {
  return p.status !== "archived" && p.status !== "suspended";
}

export type Player = {
  player_id: number;
  username: string;
  full_name: string;
  contact_number?: string | null;
  telegram_username: string | null;
  wechat_id?: string | null;
  company_entity_id: number;
  bank_accounts?: PlayerBankAccount[] | null;
  game_accounts?: PlayerGameAccount[] | null;
  /** Who referred this player. Null when they came in on their own. */
  upline_player_id?: number | null;
  upline_assigned_at?: string | null;
  registration_date: string;
  status: PlayerStatus;
  total_deposits: number;
  total_withdrawals: number;
  notes?: string | null;
};

export type DepositStatus =
  | "pending_match"
  | "matched"
  | "pending"
  | "approved"
  | "processing"
  | "completed"
  | "failed";

/** Who created a transaction: the agent (auto) or a person (manual). */
export type TransactionSource = "bot" | "manual";

/** A kiosk/account counts as online if pinged within this window. */
export const HEARTBEAT_ONLINE_MS = 5 * 60 * 1000;

export type BotState =
  | "starting"
  | "working"
  | "idle"
  | "stuck"
  | "error"
  | "maintenance"
  | "stopped";

export type BotHealth = {
  bot_id: string;
  state: BotState;
  step?: string | null;
  error?: string | null;
  cycle?: number | null;
  last_transaction_at?: string | null;
  last_heartbeat_at: string;
  first_seen: string;
  updated_at: string;
};

/** An agent counts as online if it pinged within this window (spec: 90s). */
export const BOT_ONLINE_MS = 90 * 1000;

/** What the CRM can ask the agent to go and do on demand. */
export type BotCommandName = "crawl_bank" | "check_balance" | "create_player";

export type BotCommandStatus =
  | "pending"
  | "running"
  | "completed"
  | "failed"
  | "expired";

/**
 * A one-off job queued for the agent — today, "crawl the banks now".
 *
 * "expired" means nobody claimed it before it stopped being worth doing; see
 * BOT_COMMAND_TTL_MS. Nothing is reversed when one fails or expires: a command
 * moves no money, and the agent's scheduled sweep covers the same ground.
 */
export type BotCommand = {
  command_id: number;
  command: BotCommandName;
  status: BotCommandStatus;
  /** Null = every active deposit account in the command's scope. */
  bank_account_id?: number | null;
  /** Null = unscoped — crawl every company. */
  company_entity_id?: number | null;
  /** check_balance / create_player: the player it is about. */
  player_id?: number | null;
  withdrawal_id?: number | null;
  /** The command's inputs (game, game_username, kiosk_id…). Never the password. */
  params?: Record<string, unknown> | null;
  requested_by_user_id?: number | null;
  bot_id?: string | null;
  /** Whatever the agent reported: accounts_crawled, transactions_found, … */
  result?: Record<string, unknown> | null;
  error?: string | null;
  expires_at: string;
  claimed_at?: string | null;
  completed_at?: string | null;
  created_at: string;
};

/** Statuses a command is still moving through — the button shows a spinner. */
export const OPEN_BOT_COMMAND_STATUSES: BotCommandStatus[] = [
  "pending",
  "running",
];

export type Deposit = {
  deposit_id: number;
  external_id?: string | null;
  transaction_ref: string;
  deposit_date: string;
  /** False when only a calendar date was reported — render the date alone. */
  deposit_time_known: boolean;
  player_id: number | null;
  player_username: string | null;
  company_entity_id: number | null;
  deposit_amount: number;
  bank_name: string;
  bank_account_number?: string | null;
  bank_account_holder?: string | null;
  bank_description?: string | null;
  received_into_account_id?: number | null;
  /** The bonus that was applied. Null = an ad-hoc percentage with no plan. */
  bonus_plan_id?: number | null;
  /** Set when a leader/admin forced a bonus the player wasn't entitled to. */
  bonus_override_reason?: string | null;
  /** What the percentage was applied to, when that isn't the deposit (rebates). */
  bonus_basis_amount?: number | null;
  bonus_percentage: number;
  bonus_amount: number;
  total_amount: number;
  selected_game: string | null;
  /** Which login under selected_game this top-up targets. Null = first account. */
  selected_game_username?: string | null;
  status: DepositStatus;
  /** Corrections made after saving, newest first — shown in Remark. */
  edit_note?: string | null;
  remark?: string | null;
  source?: TransactionSource;
  skip_bot?: boolean;
  matched_at?: string | null;
  /**
   * When it stopped waiting on a human. Null until approved — and on deposits
   * approved before the column existed. Cleared by a reprocess.
   */
  approved_at?: string | null;
  handled_by_user_id?: number | null;
  /** The CS agent who claimed it. Null until someone assigns it. */
  assigned_to_user_id?: number | null;
  assigned_at?: string | null;
  game_topup_reference?: string | null;
  receipt_url?: string | null;
  created_at: string;
  updated_at: string;
  is_new?: boolean; // client-side: arrived since the previous poll
};

export type WithdrawalStatus = "requested" | "credits_pulled" | "paid" | "failed";

export type Withdrawal = {
  /** The member's company, joined on so screens can scope without a roster. */
  company_entity_id?: number | null;
  withdrawal_id: number;
  player_id: number;
  /** 0 when withdraw_all is set — not known until the credits are pulled. */
  requested_amount: number;
  game_name: string;
  /** Which login under game_name to pull from. Null = first account. */
  game_username?: string | null;
  /** Take whatever is in the wallet; the amount is discovered at pull time. */
  withdraw_all?: boolean;
  credit_pulled_amount: number;
  status: WithdrawalStatus;
  /** Corrections made after saving, newest first — shown in Remark. */
  edit_note?: string | null;
  remark?: string | null;
  source?: TransactionSource;
  skip_bot?: boolean;
  handled_by_user_id?: number | null;
  /** The CS agent who claimed it. Null until someone assigns it. */
  assigned_to_user_id?: number | null;
  assigned_at?: string | null;
  bank_name?: string | null;
  bank_account_number?: string | null;
  paid_from_account_id?: number | null;
  proof_url?: string | null;
  paid_at?: string | null;
  created_at: string;
  updated_at: string;
};

export type GameTransferStatus =
  | "pending"
  | "solving"
  | "processing"
  | "completed"
  | "failed";

/** Statuses that still need the agent to do something. */
export const IN_FLIGHT_TRANSFER_STATUSES: GameTransferStatus[] = [
  "pending",
  "solving",
  "processing",
];

/** A transfer the agent hasn't reported back on within this window is stuck. */
export const STUCK_TRANSFER_MS = 5 * 60 * 1000;
/** How many times a stalled transfer is restarted before we give up on it. */
export const MAX_TRANSFER_ATTEMPTS = 3;

export type GameTransfer = {
  transfer_id: number;
  player_id: number;
  from_game: string;
  to_game: string;
  /** Which logins the move is between. Null = first account for each game. */
  from_game_username?: string | null;
  to_game_username?: string | null;
  /** 0 while transfer_all is set — not known until the agent reads the wallet. */
  transfer_amount: number;
  from_game_balance_before: number;
  /** Move the whole source balance; the agent discovers the real figure. */
  transfer_all: boolean;
  status: GameTransferStatus;
  /** true = CS moved it by hand, false = the agent did, null = unrecorded. */
  skip_bot?: boolean | null;
  /** The agent's reason for the outcome — why it failed, when it failed. */
  note: string | null;
  /** 1 on the first try; bumped each time the stuck-transfer sweep restarts it. */
  attempt_count: number;
  handled_by_user_id: number;
  /** The CS agent who claimed it. Null until someone assigns it. */
  assigned_to_user_id: number | null;
  assigned_at: string | null;
  created_at: string;
  /** Entered "processing". Null only while still "pending". */
  started_at: string | null;
  /** Reached "completed" or "failed". Null while in flight. */
  completed_at: string | null;
};

/** How many pre-registered accounts the agent has left, per game. */
export type GameAccountStock = {
  game_name: string;
  available: number;
};

/** Below this, the pool is warned about in the UI so the agent can top it up. */
export const LOW_GAME_ACCOUNT_STOCK = 5;

export type GameCredit = {
  player_id: number;
  game_name: string;
  /** Which login this balance belongs to. "" = the player's default/only one. */
  game_username: string;
  current_balance: number;
  last_updated_at: string;
};

export type BankAccountRole = "deposit" | "withdrawal" | "both";

/**
 * What an account is for, asked as a question rather than compared to a value.
 *
 * A hybrid account answers yes to both. Every `role === "deposit"` in the
 * codebase was a place where "both" would have been silently excluded — from
 * the bot's collection list, from the payout picker, from the balance cards —
 * so the comparison lives here once instead of being spelled out at each site.
 */
export const takesDeposits = (role: BankAccountRole): boolean =>
  role === "deposit" || role === "both";
export const paysWithdrawals = (role: BankAccountRole): boolean =>
  role === "withdrawal" || role === "both";

/** How the role reads on screen. */
export const BANK_ROLE_LABEL: Record<BankAccountRole, string> = {
  deposit: "Deposit",
  withdrawal: "Withdrawal",
  both: "Deposit & Withdrawal",
};

export type BankAccount = {
  account_id: number;
  entity_id: number;
  role: BankAccountRole;
  bank_name: string;
  account_number: string;
  account_holder: string;
  label?: string | null;
  /** Enterprise logins only — the company ID entered before the user ID. */
  login_company_id?: string | null;
  login_id?: string | null;
  login_password?: string | null;
  login_pin?: string | null;
  /** The device this account's banking app is bound to, reported by the agent. */
  device_id?: string | null;
  last_heartbeat_at?: string | null;
  current_balance: number;
  /** Held before the first recorded movement; 0 for an account opened since. */
  opening_balance?: number;
  opening_balance_at?: string | null;
  status: "active" | "inactive";
  created_at: string;
};

/**
 * One account's movement over a period, from /api/bank-movements.
 *
 * `in` and `out` are every source that moves a balance, not just deposits and
 * withdrawals: Clear Bank alone is around a third of money leaving the banks,
 * and expenses, leader transfers and internal bank transfers move it too.
 * With the opening balance recorded, the account reads as an equation —
 * `opening + in - out = balance` — over an all-time range.
 */
export type BankMovement = {
  account_id: number;
  entity_id: number;
  bank_name: string;
  label: string | null;
  role: BankAccountRole;
  balance: number;
  opening_balance: number;
  opening_balance_at: string | null;
  in_amount: number;
  out_amount: number;
  in_count: number;
  out_count: number;
};

/** Where the money moved from, for the period's breakdown. */
export type BankMovementSource =
  | "deposit"
  | "withdrawal"
  | "expense"
  | "salary"
  | "clear_bank"
  | "leader_transfer"
  | "bank_transfer";

export const BANK_MOVEMENT_LABEL: Record<BankMovementSource, string> = {
  deposit: "Deposits",
  withdrawal: "Withdrawals",
  salary: "Salaries",
  expense: "Expenses",
  clear_bank: "Clear Bank",
  leader_transfer: "Leader transfers",
  bank_transfer: "Bank transfers",
};

/** One source's contribution over the period, split by direction. */
export type BankMovementTotal = {
  source: BankMovementSource;
  direction: "in" | "out";
  count: number;
  amount: number;
  /** Bonus given on those deposits; zero for every other source. */
  bonus: number;
};

export type BankMovements = {
  accounts: BankMovement[];
  totals: BankMovementTotal[];
};

/** Cash a leader took out of a company bank account, as recorded by CS. */
export type BankCashOut = {
  cash_out_id: number;
  account_id: number;
  entity_id: number;
  amount: number;
  taken_by_entity_id: number | null;
  taken_by: string;
  occurred_at: string;
  notes?: string | null;
  recorded_by_user_id: number | null;
  created_at: string;
  reversed_at?: string | null;
  reversed_by_user_id?: number | null;
};

export type BankTransferStatus =
  | "pending_confirmation"
  | "confirmed"
  | "auto_confirmed"
  | "rejected"
  | "failed";

export type BankTransfer = {
  transfer_id: number;
  from_account_id: number;
  to_account_id: number;
  amount: number;
  reference?: string | null;
  notes?: string | null;
  status: BankTransferStatus;
  skip_bot?: boolean;
  initiated_by_user_id: number;
  confirmed_by_user_id?: number | null;
  confirmed_at?: string | null;
  expires_at?: string | null;
  created_at: string;
};

export type ProviderBoAccount = {
  bo_account_id: number;
  company_entity_id: number;
  game_name: string;
  bo_username: string;
  bo_url?: string | null;
  bo_password?: string | null;
  bo_pin?: string | null;
  bo_label?: string | null;
  last_heartbeat_at?: string | null;
  current_credit: number;
  status: "active" | "inactive";
  notes?: string | null;
  created_at: string;
};

export type ProviderBoAdjustment = {
  adjustment_id: number;
  bo_account_id: number;
  amount: number;
  reason: string;
  handled_by_user_id: number;
  created_at: string;
};

export type AuditEntry = {
  transaction_id: number;
  player_id: number | null;
  entity_id: number | null;
  type:
    | "deposit"
    | "withdrawal"
    | "game_topup"
    | "game_transfer"
    | "credit_pull"
    | "bank_transfer"
    | "bo_adjustment"
    | "player_import"
    | "recommend_bonus"
    | "leader_transfer"
    | "bank_cash_out";
  amount: number;
  game_name?: string | null;
  reference_id?: number | null;
  user_id?: number | null;
  details?: Record<string, unknown> | null;
  created_at: string;
};

export type ApiKeyRow = {
  key_id: number;
  label: string;
  hint: string | null;
  status: "active" | "inactive";
  allowed_ips: string[] | null;
  company_entity_id: number | null;
  last_used_at?: string | null;
  created_at: string;
};

export const EXPENSE_CATEGORIES = [
  "salary",
  "sim_card",
  "subscription",
  "rent",
  "utilities",
  "equipment",
  "marketing",
  // Fees the bank takes: transfer charges, maintenance, GST on them. Recorded
  // like any other expense, and — like any expense paid from an account — it
  // moves that account's balance.
  "bank_charge",
  "other",
] as const;

/**
 * An extra company a leader holds, beyond the one they were created under.
 * A `leader` entity is a COMPANY on screen; the leader is the person.
 */
export type LeaderMembership = {
  id: number;
  user_id: number;
  leader_entity_id: number;
  granted_by_user_id: number | null;
  created_at: string;
};

/** Who currently runs a company. See lib/company-leaders.ts. */
export type CompanyLeader = {
  id: number;
  company_entity_id: number;
  leader_entity_id: number;
  valid_from: string;
  valid_to: string | null;
  is_primary: boolean;
  note: string | null;
};

export type ExpenseCategory = (typeof EXPENSE_CATEGORIES)[number];

/**
 * What a new expense may be filed under. Salary left the list when salaries got
 * their own sheet — paid from the clock and the ladder, not typed as a figure.
 * Old salary expenses keep their category, so filters still offer it.
 */
export const NEW_EXPENSE_CATEGORIES = EXPENSE_CATEGORIES.filter(
  (c): c is Exclude<ExpenseCategory, "salary"> => c !== "salary",
);
export const SALARY_MOVED = "Salaries are paid from the Salary tab now";

/**
 * What each expense category is called on screen.
 *
 * Kept beside the categories themselves so the Expenses page and the Expenses
 * worksheet cannot drift into calling the same thing two different names.
 */
export const EXPENSE_CATEGORY_LABEL: Record<ExpenseCategory, string> = {
  salary: "Salary",
  sim_card: "SIM Card",
  subscription: "Subscription",
  rent: "Rent",
  utilities: "Utilities",
  equipment: "Equipment",
  marketing: "Marketing",
  bank_charge: "Bank Charge",
  other: "Other",
};


export type ClaimStatus = "outstanding" | "settled" | "cancelled";

/**
 * Money someone paid out of their own pocket that the company owes back.
 * `entity_id` is who owes it; `claimed_by_user_id` is who is owed.
 */
export type Claim = {
  claim_id: number;
  entity_id: number;
  claimed_by_user_id: number;
  paid_into_account_id: number | null;
  amount: number;
  occurred_at: string;
  reason: string;
  notes?: string | null;
  status: ClaimStatus;
  settled_at: string | null;
  settled_by_user_id: number | null;
  /** The account the reimbursement came out of, once it has been paid. */
  settled_from_account_id: number | null;
  recorded_by_user_id: number | null;
  created_at: string;
};

export type Expense = {
  expense_id: number;
  expense_date: string;
  category: ExpenseCategory;
  description: string;
  amount: number;
  company_entity_id: number | null;
  /** Paid out of a bank account, or out of a leader's cash. Never both. */
  paid_from_account_id: number | null;
  paid_from_cash_entity_id: number | null;
  recorded_by_user_id: number;
  notes?: string | null;
  created_at: string;
};

export type ServerSettings = {
  transfer_auto_confirm_hours?: number;
  /** Per casino: how far back its CS see, and may still edit (lib/cs-limits-shared). */
  cs_limits_by_company?: CsLimitMap;
  /**
   * Smallest balance a player may withdraw against, in RM, measured *excluding*
   * bonus credit. 0 or absent disables the check.
   */
  min_withdrawal_amount?: number;
  games?: string[];
  /**
   * The bonus rates the desk hands out day to day, as whole percentages.
   * Offered in the deposit sheet's Bonus % cell beside whatever plans the
   * player qualifies for — most houses run rates with no rule attached, and
   * those can't be expressed as a plan (a plan is claimable once per period).
   */
  bonus_options?: number[];
  /**
   * Other spellings of a game, as the operator writes them on their own
   * worksheet: {"MG888": "Mega888", "Scr918Kiss": "918Kiss"}.
   *
   * The catalogue holds one canonical name per game so the data stays joined
   * up, but CS types what they have always typed. Without this the worksheet
   * rejected "MG888" as an unknown product — the name that company had used
   * every day for a month — and the row could not be saved at all.
   */
  game_aliases?: Record<string, string>;
  banks?: string[];
  /** Recommend bonus % per casino, {"<company id>": 20}; others pay the house rate (30). */
  referral_bonus_pct_by_company?: Record<string, number>;
  /** Rebate window boundaries per period, in business time. See lib/rebates. */
  rebate_cutoffs?: {
    daily: { time: string };
    weekly: { weekday: number; time: string };
    monthly: { day: number; time: string };
  };
  /**
   * Whether an unapproved browser may sign in. Absent or "off" = devices are
   * recorded but never refused; "enforce" = only approved ones get in.
   */
  device_policy?: "off" | "enforce";
  [key: string]: unknown;
};

// Legacy aliases kept so existing components compile during migration.
export type CompanyBankAccount = BankAccount;
export type Organization = { org_id: number; org_name: string };
export type Company = CompanyView;
