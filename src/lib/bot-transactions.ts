import { and, eq, ilike, inArray, sql } from "drizzle-orm";
import { db } from "@/db";
import {
  bankAccounts,
  deposits,
  gameCredits,
  players,
  transactions,
  withdrawals,
} from "@/db/schema";
import { checkWithdrawalMinimum } from "./withdrawal-limits";
import { takesDeposits } from "@/lib/types";

/** The agent's native transaction shape (see sources/transaction_queue.json). */
export type BotTransactionInput = {
  external_id?: string;
  bank: string;
  date?: string; // "25 Jun 2026" | "Today"
  description?: string;
  amount: number;
  type?: string; // "credit"
  raw_amount?: string;
  extracted_at?: string;
  account_number?: string; // receiving (company) account, if the bot knows it
  telegram_username?: string; // if the bot already knows the player
  receipt_url?: string;
  company_entity_id?: number; // which company the deposit belongs to, if the bot knows
};

/**
 * The agent runs on Malaysian time and sends wall-clock strings with no offset
 * ("2026-06-29T13:38:04.268528"). JS reads those in the *server's* zone, and the
 * server is UTC — so every one of them landed 8 hours in the future, stamping
 * deposits as arriving after the CRM had already recorded them. Naive strings
 * are therefore read as MYT; anything carrying its own offset is trusted as-is.
 */
const MYT_OFFSET = "+08:00";

/** Has an explicit zone: trailing Z, or ±HH:MM after the time part. */
function hasTimezone(value: string): boolean {
  return /(?:Z|[+-]\d{2}:?\d{2})$/i.test(value.trim());
}

/** "2026-06-29T13:38:04" / "2026-06-29 13:38:04" — a time, but no zone. */
function isNaiveDateTime(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(value.trim());
}

function parseAsMyt(value: string): Date | null {
  const raw = value.trim();
  const candidate =
    isNaiveDateTime(raw) && !hasTimezone(raw)
      ? `${raw.replace(" ", "T")}${MYT_OFFSET}`
      : raw;
  const parsed = new Date(candidate);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

export type BotDate = {
  /** The instant, in ISO/UTC — what goes in the column. */
  iso: string;
  /**
   * Did the agent actually report a time of day? A date-only report ("25 Jun
   * 2026") carries none, and rendering the parse artefact as a clock reading
   * invents precision that was never there.
   */
  timeKnown: boolean;
};

export function parseBotDate(date?: string, extractedAt?: string): BotDate {
  if (date && date.toLowerCase() !== "today") {
    // Date-only ("25 Jun 2026", "2026-06-25"): keep the existing convention of
    // midnight UTC. It renders as the right MYT calendar day, and the deposits
    // filter buckets on the UTC date — moving it to MYT midnight would shift
    // every such deposit into the previous day for filtering.
    const parsed = parseAsMyt(date);
    if (parsed) {
      return { iso: parsed.toISOString(), timeKnown: isNaiveDateTime(date) || hasTimezone(date) };
    }
  }
  if (extractedAt) {
    const parsed = parseAsMyt(extractedAt);
    // When the agent scraped it — a close proxy for when the money landed, and
    // the only time-of-day on offer for a date-only transaction.
    if (parsed) return { iso: parsed.toISOString(), timeKnown: true };
  }
  return { iso: new Date().toISOString(), timeKnown: true };
}

/** Try to identify the player from the bank description (e.g. "MBB CT- TAN KIEN HUAT *Fund Transfer"). */
/** `companyEntityId` limits the match to one casino's players (a scoped key). */
export async function matchPlayerByDescription(
  description?: string,
  companyEntityId: number | null = null,
) {
  if (!description) return null;
  const upper = description.toUpperCase();
  const all = await db
    .select({
      player_id: players.player_id,
      username: players.username,
      full_name: players.full_name,
      company_entity_id: players.company_entity_id,
    })
    .from(players)
    .where(
      companyEntityId == null
        ? undefined
        : eq(players.company_entity_id, companyEntityId),
    );
  return (
    all.find((p) => upper.includes(p.full_name.toUpperCase())) ?? null
  );
}

export async function findPlayerByTelegram(
  telegram?: string,
  companyEntityId: number | null = null,
) {
  if (!telegram) return null;
  const handle = telegram.startsWith("@") ? telegram : `@${telegram}`;
  const [p] = await db
    .select({
      player_id: players.player_id,
      username: players.username,
      full_name: players.full_name,
      company_entity_id: players.company_entity_id,
    })
    .from(players)
    .where(
      and(
        ilike(players.telegram_username, handle),
        companyEntityId == null
          ? undefined
          : eq(players.company_entity_id, companyEntityId),
      ),
    );
  return p ?? null;
}

/** Resolve which company bank account received the money. */
/** `scopeCompanyId` (a casino-scoped key) keeps the lookup to that casino's accounts. */
export async function resolveReceivingAccount(
  input: BotTransactionInput,
  scopeCompanyId: number | null = null,
) {
  if (input.account_number) {
    const normalized = input.account_number.replace(/\s+/g, "");
    const all = await db.select().from(bankAccounts);
    const byNumber = all.find(
      (a) =>
        a.account_number.replace(/\s+/g, "") === normalized &&
        (scopeCompanyId == null || a.entity_id === scopeCompanyId),
    );
    if (byNumber) return byNumber;
  }
  const byBank = await db
    .select()
    .from(bankAccounts)
    .where(eq(bankAccounts.bank_name, input.bank));
  // When the agent states the entity, only that entity's accounts qualify —
  // falling back to another company's account would misattribute the deposit.
  const pool = input.company_entity_id
    ? byBank.filter((a) => a.entity_id === input.company_entity_id)
    : byBank;
  return pool.find((a) => takesDeposits(a.role)) ?? pool[0] ?? null;
}

/** Minimal player fields the agent needs to perform the top-up in the provider. */
export type PlayerGameInfo = {
  player_id: number;
  telegram_username: string | null;
  game_accounts: Array<{ game_name: string; game_username: string }> | null;
};

/**
 * Fetch the game-account info for the players referenced by a set of deposits,
 * keyed by player_id. Used to enrich the agent's transaction responses with the
 * player's in-game account id for the selected game.
 */
export async function playerGameInfoMap(
  playerIds: Array<number | null>,
): Promise<Map<number, PlayerGameInfo>> {
  const ids = [...new Set(playerIds.filter((x): x is number => x != null))];
  if (!ids.length) return new Map();
  const rows = await db
    .select({
      player_id: players.player_id,
      telegram_username: players.telegram_username,
      game_accounts: players.game_accounts,
    })
    .from(players)
    .where(inArray(players.player_id, ids));
  return new Map(rows.map((r) => [r.player_id, r]));
}

/**
 * The player's game accounts with one login moved to the front of its game's
 * entries — inserted there if the player's list doesn't hold it. Other games'
 * entries and the order among the rest are untouched.
 */
export function pinLoginFirst(
  accounts: Array<{ game_name: string; game_username: string }> | null,
  gameName: string | null,
  login: string | null,
): Array<{ game_name: string; game_username: string }> | null {
  if (!gameName || !login) return accounts;
  const list = accounts ?? [];
  const sameGame = (a: { game_name: string }) =>
    a.game_name.toLowerCase() === gameName.toLowerCase();
  const isPinned = (a: { game_name: string; game_username: string }) =>
    sameGame(a) && a.game_username.toLowerCase() === login.toLowerCase();
  const pinned = list.find(isPinned) ?? { game_name: gameName, game_username: login };
  const rest = list.filter((a) => !isPinned(a));
  // Where the game's first entry sits in the original list. The pinned entry is
  // never before it, so removing the pinned entry leaves this index valid.
  const firstOfGame = list.findIndex(sameGame);
  const at = firstOfGame === -1 ? rest.length : firstOfGame;
  return [...rest.slice(0, at), pinned, ...rest.slice(at)];
}

export function depositToBotJson(
  d: typeof deposits.$inferSelect,
  player?: PlayerGameInfo | null,
) {
  // Resolve the player's account id in the selected game, so the agent knows
  // exactly which in-game account to top up (not just the CRM player id).
  // A player may hold several logins under one game — honour the login the
  // deposit pinned (selected_game_username); else its first account for the game.
  const gameAccounts = player?.game_accounts ?? null;
  const match =
    d.selected_game && gameAccounts
      ? (gameAccounts.find((g) =>
          d.selected_game_username
            ? g.game_username.toLowerCase() ===
                d.selected_game_username.toLowerCase() &&
              g.game_name.toLowerCase() === d.selected_game!.toLowerCase()
            : g.game_name === d.selected_game,
        ) ?? null)
      : null;

  return {
    type: "deposit" as const,
    id: d.deposit_id,
    external_id: d.external_id,
    transaction_ref: d.transaction_ref,
    status: d.status,
    deposit_date: d.deposit_date,
    player_id: d.player_id,
    player_username: d.player_username,
    telegram_username: player?.telegram_username ?? null,
    amount: d.deposit_amount,
    bank: d.bank_name,
    bank_description: d.bank_description,
    bonus_percentage: d.bonus_percentage,
    total_amount: d.total_amount,
    selected_game: d.selected_game,
    // The login this deposit pinned, if any — the exact account to top up.
    selected_game_username: d.selected_game_username ?? null,
    // The player's login/ID in `selected_game` — what the agent tops up. Honours
    // selected_game_username when set, else the player's first account.
    game_username:
      match?.game_username ?? d.selected_game_username ?? null,
    // Full list of the player's game accounts, for reference — with the login
    // this deposit tops up moved to the front of its game (added if missing).
    // The agent has been crediting the first listed account for the game
    // rather than `game_username`, so the pinned login goes first to land the
    // credit where CS chose. Remove once the agent reads `game_username`.
    game_accounts: pinLoginFirst(
      gameAccounts,
      d.selected_game,
      match?.game_username ?? d.selected_game_username ?? null,
    ),
    game_topup_reference: d.game_topup_reference,
    // Who created it: "manual" = typed into the CRM by a person, "bot" = a bank
    // credit the agent detected.
    source: d.source,
    // Who handles it. true = a human drives this one end to end; the agent must
    // not match, top up or complete it. Independent of `source`: a person can
    // enter a deposit and still leave it to the agent.
    skip_bot: d.skip_bot,
    matched_at: d.matched_at,
    approved_at: d.approved_at,
    receipt_url: d.receipt_url,
    created_at: d.created_at,
    updated_at: d.updated_at,
  };
}

/** A withdrawal request created via the agent API. */
export type BotWithdrawalInput = {
  player_id: number;
  requested_amount: number;
  game_name: string;
  bank_name?: string;
  bank_account_number?: string;
};

/**
 * Create a withdrawal request (starts as "requested") and write the matching
 * audit-log entry. Shared by the merged /api/bot/transactions POST handler.
 */
export async function createBotWithdrawal(
  input: BotWithdrawalInput,
  meta: { apiKeyLabel?: string },
): Promise<
  | { ok: true; withdrawal: typeof withdrawals.$inferSelect }
  | { ok: false; status: number; error: string }
> {
  const [player] = await db
    .select()
    .from(players)
    .where(eq(players.player_id, input.player_id));
  if (!player) return { ok: false, status: 404, error: "Player not found" };

  // Same house minimum the CRM applies. Enforced here too so the rule cannot be
  // sidestepped by raising the request through the agent API instead.
  const [credit] = await db
    .select()
    .from(gameCredits)
    .where(
      and(
        eq(gameCredits.player_id, input.player_id),
        sql`lower(${gameCredits.game_name}) = lower(${input.game_name})`,
      ),
    );
  const minCheck = await checkWithdrawalMinimum(db, {
    playerId: input.player_id,
    gameName: input.game_name,
    balance: credit?.current_balance ?? 0,
  });
  if (!minCheck.ok) return { ok: false, status: 422, error: minCheck.message };

  const [created] = await db
    .insert(withdrawals)
    .values({
      player_id: input.player_id,
      requested_amount: input.requested_amount,
      game_name: input.game_name,
      bank_name: input.bank_name,
      bank_account_number: input.bank_account_number,
      source: "bot",
    })
    .returning();

  await db.insert(transactions).values({
    player_id: input.player_id,
    entity_id: player.company_entity_id,
    type: "withdrawal",
    amount: input.requested_amount,
    game_name: input.game_name,
    reference_id: created.withdrawal_id,
    details: {
      action: "requested",
      source: "bot",
      api_key_label: meta.apiKeyLabel ?? null,
    },
  });

  return { ok: true, withdrawal: created };
}
