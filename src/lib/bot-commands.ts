import { randomInt } from "node:crypto";
import { and, eq, inArray, lt, or, sql } from "drizzle-orm";
import { db } from "@/db";
import { botCommands } from "@/db/schema";

/**
 * How long an on-demand command stays worth doing.
 *
 * A crawl requested at 09:00 must not fire at 14:00 when the agent finally
 * comes back up — by then the scheduled sweep has long since read those
 * transactions and the CS who pressed the button has stopped waiting. Ten
 * minutes is comfortably longer than the agent's ~30s poll and shorter than
 * anyone's patience.
 */
export const BOT_COMMAND_TTL_MS = 10 * 60 * 1000;

/**
 * How long each command may wait unclaimed. A balance check is only worth
 * anything while CS is looking at the screen; two minutes with no PC picking it
 * up means no PC runs that game for this casino (or it is a human-login game),
 * and CS should hear that rather than watch a spinner. Opening an account can
 * wait for a busy bot to clear its money jobs.
 */
export const BOT_COMMAND_PENDING_TTL_MS: Record<BotCommandRow["command"], number> = {
  crawl_bank: BOT_COMMAND_TTL_MS,
  check_balance: 2 * 60 * 1000,
  create_player: 10 * 60 * 1000,
};

/** Commands about one player, which a second PC must never claim twice. */
export const PLAYER_BOT_COMMANDS = ["check_balance", "create_player"] as const;
export type PlayerBotCommand = (typeof PLAYER_BOT_COMMANDS)[number];

export function isPlayerCommand(c: string): c is PlayerBotCommand {
  return (PLAYER_BOT_COMMANDS as readonly string[]).includes(c);
}

/** Statuses a command can still be driven out of — one open command per target. */
export const OPEN_BOT_COMMAND_STATUSES = ["pending", "running"] as const;

export type BotCommandRow = typeof botCommands.$inferSelect;

/**
 * A command as JSON. The password a create_player carries goes to the agent
 * (it types it into the panel) and to nobody else: CRM screens get the params
 * without it.
 */
export function botCommandJson(
  c: BotCommandRow,
  opts: { withSecrets?: boolean } = {},
) {
  let params = c.params ?? null;
  if (params && !opts.withSecrets && "password" in params) {
    const { password: _drop, ...rest } = params;
    void _drop;
    params = rest;
  }
  return {
    command_id: c.command_id,
    command: c.command,
    status: c.status,
    player_id: c.player_id,
    withdrawal_id: c.withdrawal_id,
    params,
    bank_account_id: c.bank_account_id,
    company_entity_id: c.company_entity_id,
    requested_by_user_id: c.requested_by_user_id,
    bot_id: c.bot_id,
    result: c.result,
    error: c.error,
    expires_at: c.expires_at,
    claimed_at: c.claimed_at,
    completed_at: c.completed_at,
    created_at: c.created_at,
  };
}

/**
 * Settle commands nobody finished.
 *
 * Two ways one goes stale, and they mean different things, so they don't share
 * a status:
 *  - pending past `expires_at` → **expired**. No agent ever picked it up; it
 *    was never anyone's work, and nothing went wrong.
 *  - running for longer than the TTL → **failed**. An agent claimed it and went
 *    quiet. That is a fault worth seeing, and leaving it "running" forever
 *    would also block the next crawl of the same target.
 *
 * Nothing is reversed either way — a command moves no money. Called lazily from
 * the CRM's state poll and from the agent's own poll, so a queue self-heals
 * without needing a cron.
 */
export async function expireStaleBotCommands(): Promise<{
  expired: number;
  failed: number;
}> {
  const nowIso = new Date().toISOString();
  const stallCutoff = new Date(Date.now() - BOT_COMMAND_TTL_MS).toISOString();

  const expired = await db
    .update(botCommands)
    .set({
      status: "expired",
      completed_at: nowIso,
      // A crawl that expires needs no explanation — the sweep covers it. A
      // player command that expires is a CS question left unanswered, so say
      // the usual reason on the row they read.
      error: sql`case when ${botCommands.command} = 'crawl_bank' then ${botCommands.error}
        else 'No bot picked this up in time. Usually no PC is running ' ||
             coalesce(${botCommands.params}->>'game', 'that game') ||
             ' for this casino, or it is a game where a person logs in (XE88, ACE88, AllCity, 918Kiss2).'
        end`,
      params: sql`case when ${botCommands.params} ? 'password'
        then ${botCommands.params} - 'password' else ${botCommands.params} end`,
    })
    .where(and(eq(botCommands.status, "pending"), lt(botCommands.expires_at, nowIso)))
    .returning({ command_id: botCommands.command_id });

  const failed = await db
    .update(botCommands)
    .set({
      status: "failed",
      completed_at: nowIso,
      error: sql`case when ${botCommands.command} = 'create_player'
        then 'CHECK_BY_HAND: the bot claimed this and never reported back. Look in the ' ||
             coalesce(${botCommands.params}->>'game', 'game') ||
             ' back office for a new account before trying again.'
        else 'The agent claimed this and never reported back.' end`,
      params: sql`case when ${botCommands.params} ? 'password'
        then ${botCommands.params} - 'password' else ${botCommands.params} end`,
    })
    .where(
      and(
        eq(botCommands.status, "running"),
        // claimed_at is set on every claim; the fallback keeps a row that
        // somehow reached "running" without one from hanging forever.
        or(
          lt(botCommands.claimed_at, stallCutoff),
          and(
            sql`${botCommands.claimed_at} is null`,
            lt(botCommands.created_at, stallCutoff),
          ),
        ),
      ),
    )
    .returning({ command_id: botCommands.command_id });

  return { expired: expired.length, failed: failed.length };
}

/**
 * The open command for a target, if there is one.
 *
 * Pressing "Crawl banks" twice should not queue two crawls — the second would
 * make the agent read the same statement again for nothing. Callers run this
 * inside the advisory-locked transaction in POST /api/bot-commands so two
 * clicks landing together can't both miss it.
 */
export async function findOpenCommand(
  txn: Pick<typeof db, "select">,
  input: {
    command: BotCommandRow["command"];
    bankAccountId: number | null;
    companyEntityId: number | null;
  },
) {
  const [row] = await txn
    .select()
    .from(botCommands)
    .where(
      and(
        eq(botCommands.command, input.command),
        inArray(botCommands.status, [...OPEN_BOT_COMMAND_STATUSES]),
        input.bankAccountId == null
          ? sql`${botCommands.bank_account_id} is null`
          : eq(botCommands.bank_account_id, input.bankAccountId),
        input.companyEntityId == null
          ? sql`${botCommands.company_entity_id} is null`
          : eq(botCommands.company_entity_id, input.companyEntityId),
      ),
    )
    .limit(1);
  return row ?? null;
}


/**
 * A password for a new game account that every panel takes: 10 characters
 * (LPE88, Newtown and Rollex cap at 10), letters and digits only, with at
 * least one capital, one small letter and one digit. No look-alikes (0/O,
 * 1/l/I) — CS reads it out to the player.
 */
export function generateGamePassword(): string {
  const upper = "ABCDEFGHJKLMNPQRSTUVWXYZ";
  const lower = "abcdefghijkmnpqrstuvwxyz";
  const digit = "23456789";
  const all = upper + lower + digit;
  const pick = (set: string) => set[randomInt(set.length)];
  const chars = [pick(upper), pick(lower), pick(digit)];
  while (chars.length < 10) chars.push(pick(all));
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join("");
}

/** The rule the agent checks before it touches the panel. */
export function validGamePassword(pw: string): string | null {
  if (pw.length < 6 || pw.length > 10) return "Password must be 6-10 characters";
  if (!/^[A-Za-z0-9!_-]+$/.test(pw)) return "Password may use letters, digits and ! - _ only";
  if (!/[A-Z]/.test(pw) || !/[a-z]/.test(pw) || !/[0-9]/.test(pw)) {
    return "Password needs a capital, a small letter and a digit";
  }
  return null;
}

/** A panel-safe display name: letters, digits, spaces, _ . - and at most 30. */
export function panelName(...candidates: Array<string | null | undefined>): string | null {
  for (const c of candidates) {
    const v = (c ?? "").replace(/[^A-Za-z0-9 _.-]/g, "").replace(/\s+/g, " ").trim().slice(0, 30);
    if (v) return v;
  }
  return null;
}

/** A panel-safe phone number: digits and a leading +, 6-16 long, else null. */
export function panelTel(raw: string | null | undefined): string | null {
  const v = (raw ?? "").trim();
  const t = (v.startsWith("+") ? "+" : "") + v.replace(/[^0-9]/g, "");
  return t.replace("+", "").length >= 6 && t.length <= 16 ? t : null;
}
