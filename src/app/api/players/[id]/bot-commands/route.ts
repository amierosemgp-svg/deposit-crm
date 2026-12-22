import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db";
import { botCommands, players, providerBoAccounts, withdrawals } from "@/db/schema";
import { AuthError, authErrorResponse, requireUser, requireWriteUser } from "@/lib/auth";
import { jsonError } from "@/lib/api-helpers";
import { logActivity } from "@/lib/activity-log";
import {
  BOT_COMMAND_PENDING_TTL_MS,
  OPEN_BOT_COMMAND_STATUSES,
  botCommandJson,
  expireStaleBotCommands,
  generateGamePassword,
  panelName,
  panelTel,
  validGamePassword,
} from "@/lib/bot-commands";
import { resolveGameLogin } from "@/lib/game-credits";
import { canonicalise } from "@/lib/game-name";

type Params = { params: Promise<{ id: string }> };

/** The player, checked against the user's company scope. */
async function scopedPlayer(
  user: { companyIds: number[] | null },
  rawId: string,
) {
  const playerId = Number(rawId);
  if (!Number.isInteger(playerId) || playerId <= 0) throw new AuthError(400, "Invalid player id");
  const [player] = await db.select().from(players).where(eq(players.player_id, playerId));
  if (!player) throw new AuthError(404, "Player not found");
  if (
    user.companyIds !== null &&
    (player.company_entity_id === null || !user.companyIds.includes(player.company_entity_id))
  ) {
    throw new AuthError(403, "Player is outside your company scope");
  }
  return player;
}

/**
 * GET /api/players/:id/bot-commands — this player's recent balance checks and
 * account requests, newest first. The profile polls it while one is open.
 * Passwords are never in it.
 */
export async function GET(_request: Request, { params }: Params) {
  try {
    const user = await requireUser();
    const { id } = await params;
    const player = await scopedPlayer(user, id);
    await expireStaleBotCommands();
    const rows = await db
      .select()
      .from(botCommands)
      .where(eq(botCommands.player_id, player.player_id))
      .orderBy(desc(botCommands.command_id))
      .limit(30);
    return Response.json({ commands: rows.map((r) => botCommandJson(r)) });
  } catch (e) {
    return authErrorResponse(e) ?? (console.error(e), jsonError("Server error", 500));
  }
}

const createSchema = z.discriminatedUnion("command", [
  z.object({
    command: z.literal("check_balance"),
    game: z.string().min(1).max(60),
    /** Which login under the game. Omit for the player's first account. */
    game_username: z.string().max(120).nullish(),
    withdrawal_id: z.number().int().positive().nullish(),
  }),
  z.object({
    command: z.literal("create_player"),
    game: z.string().min(1).max(60),
    /** Which kiosk to open it on. Omit to use the game's main kiosk. */
    kiosk_id: z.number().int().positive().nullish(),
    /** Omit to have one generated. */
    password: z.string().max(20).nullish(),
  }),
]);

/**
 * POST /api/players/:id/bot-commands — ask the bot to check this player's
 * balance in one game, or to open a new account for them in one game.
 *
 * Queued, not run: the PC holding that game's kiosk picks it up when it has no
 * money job waiting, usually within seconds. A second click while one is still
 * open returns the open one (`deduped: true`) — for an account that is what
 * stops two accounts being opened.
 *
 * create_player answers with the password, once, so CS can pass it to the
 * player. It is not kept after the bot finishes.
 */
export async function POST(request: Request, { params }: Params) {
  try {
    const user = await requireWriteUser();
    const { id } = await params;
    const player = await scopedPlayer(user, id);
    if (player.company_entity_id === null) {
      throw new AuthError(409, "Player has no casino, so no kiosk to use");
    }
    const parsed = createSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return jsonError(parsed.error.issues[0]?.message ?? "Invalid payload");
    const body = parsed.data;

    const game = await canonicalise(body.game);

    // The kiosks this casino runs the game on, main one (most credit) first —
    // the same one a top-up is charged to.
    const kiosks = await db
      .select()
      .from(providerBoAccounts)
      .where(
        and(
          eq(providerBoAccounts.company_entity_id, player.company_entity_id),
          sql`lower(${providerBoAccounts.game_name}) = lower(${game})`,
          eq(providerBoAccounts.status, "active"),
        ),
      )
      .orderBy(desc(providerBoAccounts.current_credit), asc(providerBoAccounts.bo_account_id));
    if (!kiosks.length) {
      throw new AuthError(409, `This casino has no active ${game} kiosk in the CRM`);
    }

    let commandParams: Record<string, unknown>;
    let withdrawalId: number | null = null;
    let password: string | null = null;
    let dedupeKey: string;

    if (body.command === "check_balance") {
      const login = resolveGameLogin(player.game_accounts, game, body.game_username);
      if (!login) throw new AuthError(409, `${player.username} has no ${game} account`);
      if (body.withdrawal_id) {
        const [w] = await db
          .select({ player_id: withdrawals.player_id })
          .from(withdrawals)
          .where(eq(withdrawals.withdrawal_id, body.withdrawal_id));
        if (!w || w.player_id !== player.player_id) {
          throw new AuthError(400, "That withdrawal is not this player's");
        }
        withdrawalId = body.withdrawal_id;
      }
      commandParams = {
        player_id: player.player_id,
        game,
        game_username: login,
        kiosk_id: kiosks[0].bo_account_id,
        ...(withdrawalId ? { withdrawal_id: withdrawalId } : {}),
      };
      dedupeKey = `${game.toLowerCase()}:${login.toLowerCase()}`;
    } else {
      const kiosk = body.kiosk_id
        ? kiosks.find((k) => k.bo_account_id === body.kiosk_id)
        : kiosks[0];
      if (!kiosk) throw new AuthError(400, `That kiosk is not one of this casino's ${game} kiosks`);
      password = body.password?.trim() || generateGamePassword();
      const bad = validGamePassword(password);
      if (bad) throw new AuthError(400, bad);
      const name = panelName(player.full_name, player.username);
      const tel = panelTel(player.contact_number);
      commandParams = {
        player_id: player.player_id,
        game,
        kiosk_id: kiosk.bo_account_id,
        password,
        ...(name ? { name } : {}),
        ...(tel ? { tel } : {}),
      };
      dedupeKey = game.toLowerCase();
    }

    await expireStaleBotCommands();

    const nowMs = Date.now();
    const { row, deduped } = await db.transaction(async (txn) => {
      await txn.execute(
        sql`select pg_advisory_xact_lock(hashtext(${`bot_command:${body.command}:${player.player_id}:${dedupeKey}`}))`,
      );
      const open = await txn
        .select()
        .from(botCommands)
        .where(
          and(
            eq(botCommands.command, body.command),
            eq(botCommands.player_id, player.player_id),
            inArray(botCommands.status, [...OPEN_BOT_COMMAND_STATUSES]),
            sql`lower(${botCommands.params}->>'game') = ${game.toLowerCase()}`,
            body.command === "check_balance"
              ? sql`lower(${botCommands.params}->>'game_username') = ${String(commandParams.game_username).toLowerCase()}`
              : sql`true`,
          ),
        )
        .limit(1);
      if (open[0]) return { row: open[0], deduped: true };

      const [created] = await txn
        .insert(botCommands)
        .values({
          command: body.command,
          company_entity_id: player.company_entity_id,
          player_id: player.player_id,
          withdrawal_id: withdrawalId,
          params: commandParams,
          requested_by_user_id: user.user_id,
          expires_at: new Date(nowMs + BOT_COMMAND_PENDING_TTL_MS[body.command]).toISOString(),
          created_at: new Date(nowMs).toISOString(),
        })
        .returning();
      return { row: created, deduped: false };
    });

    if (!deduped) {
      await logActivity({
        category: "player",
        action: body.command === "check_balance" ? "bot.balance_check_requested" : "bot.create_player_requested",
        summary:
          body.command === "check_balance"
            ? `${player.username}: asked the bot for the ${game} balance (${commandParams.game_username})`
            : `${player.username}: asked the bot to open a ${game} account`,
        actor: user,
        companyEntityId: player.company_entity_id,
        targetType: "player",
        targetId: player.player_id,
        targetLabel: player.username,
        context: { command_id: row.command_id, kiosk_id: commandParams.kiosk_id },
      });
    }

    return Response.json(
      {
        command: botCommandJson(row),
        deduped,
        // Shown once so CS can give it to the player; a deduped request returns
        // none, since the open one's password was shown when it was made.
        ...(password && !deduped ? { password } : {}),
      },
      { status: deduped ? 200 : 201 },
    );
  } catch (e) {
    return authErrorResponse(e) ?? (console.error(e), jsonError("Server error", 500));
  }
}
