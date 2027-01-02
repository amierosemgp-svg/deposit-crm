import { eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db";
import { botCommands, gameAccountAudit, players } from "@/db/schema";
import { requireBotKey } from "@/lib/bot-auth";
import { BotError, botErrorResponse, jsonError } from "@/lib/bot-crud";
import { botCommandJson, isPlayerCommand } from "@/lib/bot-commands";
import { canonicalise } from "@/lib/game-name";
import { logActivity } from "@/lib/activity-log";
import { linkGameAccount } from "@/lib/game-account-order";

const bodySchema = z.object({
  status: z.enum(["running", "completed", "failed"]),
  bot_id: z.string().min(1).max(80).optional(),
  /** Anything worth reporting: accounts_crawled, transactions_found, … */
  result: z.record(z.string(), z.unknown()).optional(),
  error: z.string().max(1000).optional(),
});

/**
 * PATCH /api/bot/commands/:id/status — the agent drives an on-demand command:
 *
 *   pending ──claim──▶ running ──▶ completed
 *                          └────▶ failed
 *
 *   - running: claim it. Send `bot_id` so a command that then goes quiet points
 *     at the process to look at. Claiming twice is a no-op rather than an
 *     error, so a retried claim after a network timeout is safe.
 *   - completed: you did the work. Put the counters in `result` — the CRM shows
 *     them next to the button ("2 new deposits"), so an empty crawl and a
 *     productive one look different to the person who asked for it.
 *   - failed: say why in `error`. Nothing is reversed: a command moves no money,
 *     and the scheduled sweep will cover the same ground shortly.
 *
 * Claiming is optional — going straight from pending to completed works. It
 * only costs the "someone is on this" signal the CRM shows while you work.
 *
 * check_balance / create_player: a claim on a command that is already running
 * is a 409, even from the same bot_id — every PC running a game sends the same
 * bot_id, so a second claim is a second PC, and two PCs on one create_player
 * would open two accounts. When a create_player completes, the username in
 * `result.game_username` is linked to the player. Either way the password is
 * blanked once the command ends.
 *
 * A command that already reached a terminal state is a 409, expired included:
 * an expired crawl is one nobody is waiting for any more, and reporting work
 * against it would put a stale result in front of CS.
 */
export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await requireBotKey(request);
  if (!auth.ok) return auth.response;

  const { id } = await params;
  const commandId = Number(id);
  if (!Number.isInteger(commandId) || commandId <= 0) {
    return jsonError("Invalid command id");
  }

  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return jsonError("Provide status: running | completed | failed");
  }
  const body = parsed.data;

  try {
    type Linked = { playerId: number; username: string | null; game: string; login: string; companyId: number | null };
    // Cast, not annotated: TS would otherwise narrow it to null for good, not
    // seeing the assignment inside the transaction callback.
    let linked = null as Linked | null;
    const updated = await db.transaction(async (txn) => {
      const [row] = await txn
        .select()
        .from(botCommands)
        .where(eq(botCommands.command_id, commandId))
        .for("update");
      if (!row) throw new BotError(404, "Command not found");

      // A company-scoped key may only act on its own company's commands, and on
      // the unscoped ones — those cover every company, this one included.
      if (
        auth.companyId != null &&
        row.company_entity_id != null &&
        row.company_entity_id !== auth.companyId
      ) {
        throw new BotError(403, "Command is outside this key's company scope");
      }

      if (row.status !== "pending" && row.status !== "running") {
        throw new BotError(409, `Command already ${row.status} — it can't be changed`);
      }

      const nowIso = new Date().toISOString();

      const playerCommand = isPlayerCommand(row.command);

      if (body.status === "running") {
        // Already claimed. For a crawl that is a retried claim after a timeout
        // and harmless; for a player command it is a second PC.
        if (row.status === "running") {
          if (playerCommand) throw new BotError(409, "Command already claimed");
          return row;
        }
        const [claimed] = await txn
          .update(botCommands)
          .set({
            status: "running",
            bot_id: body.bot_id ?? row.bot_id,
            claimed_at: nowIso,
          })
          .where(eq(botCommands.command_id, commandId))
          .returning();
        return claimed;
      }

      // An account the agent opened is linked to the player, as if CS had typed
      // it in. Same transaction as the status, so a completed create_player
      // never leaves the player without the account it reports.
      if (row.command === "create_player" && body.status === "completed") {
        const username =
          typeof body.result?.game_username === "string"
            ? body.result.game_username.trim()
            : "";
        if (!username) {
          throw new BotError(422, "A completed create_player needs result.game_username");
        }
        if (row.player_id == null) throw new BotError(422, "Command has no player");
        const [player] = await txn
          .select()
          .from(players)
          .where(eq(players.player_id, row.player_id))
          .for("update");
        if (!player) throw new BotError(404, "Player not found");
        const game = await canonicalise(
          String(body.result?.game ?? row.params?.game ?? ""),
          txn,
        );
        const accounts = player.game_accounts ?? [];
        const already = accounts.some(
          (a) =>
            a.game_name.toLowerCase() === game.toLowerCase() &&
            a.game_username.toLowerCase() === username.toLowerCase(),
        );
        if (!already) {
          await txn
            .update(players)
            .set({ game_accounts: linkGameAccount(accounts, { game_name: game, game_username: username }) })
            .where(eq(players.player_id, player.player_id));
          await txn.insert(gameAccountAudit).values({
            player_id: player.player_id,
            game_name: game,
            action: "added",
            old_game_username: null,
            new_game_username: username,
            changed_by_user_id: row.requested_by_user_id,
            source: "bot",
          });
        }
        linked = {
          playerId: player.player_id,
          username: player.username,
          game,
          login: username,
          companyId: player.company_entity_id,
        };
      }

      // The password was for the panel, once. Nothing keeps it after the end.
      let params = row.params ?? null;
      if (params && "password" in params) {
        const { password: _drop, ...rest } = params;
        void _drop;
        params = rest;
      }

      const [done] = await txn
        .update(botCommands)
        .set({
          params,
          status: body.status,
          bot_id: body.bot_id ?? row.bot_id,
          result: body.result ?? null,
          // Keep the reason on the row itself — it's what CS reads off the page.
          error: body.status === "failed" ? (body.error ?? "No reason given") : null,
          // A command that reached here without a claim still gets a start time,
          // so the UI never shows an end without a beginning.
          claimed_at: row.claimed_at ?? nowIso,
          completed_at: nowIso,
        })
        .where(eq(botCommands.command_id, commandId))
        .returning();
      return done;
    });

    if (linked) {
      await logActivity({
        category: "player",
        action: "player.game_account_created",
        summary: `${linked.username ?? `Player #${linked.playerId}`}: bot opened ${linked.game} account ${linked.login}`,
        companyEntityId: linked.companyId,
        targetType: "player",
        targetId: linked.playerId,
        targetLabel: linked.username ?? undefined,
        context: { command_id: updated.command_id, bot_id: updated.bot_id },
      });
    }

    return Response.json({ command: botCommandJson(updated) });
  } catch (e) {
    return botErrorResponse(e) ?? (console.error(e), jsonError("Server error", 500));
  }
}
