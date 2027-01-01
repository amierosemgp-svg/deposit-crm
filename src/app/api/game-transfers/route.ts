import { eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db";
import { gameCredits, gameTransfers, players, transactions } from "@/db/schema";
import { AuthError, authErrorResponse, requireWriteUser } from "@/lib/auth";
import { assertNotArchived, jsonError } from "@/lib/api-helpers";
import { isCreditIn, sameGame } from "@/lib/credit-in";
import { canonicalise } from "@/lib/game-name";
import {
  creditWhere,
  holdsGameLogin,
  InsufficientCreditError,
  moveGameCredit,
  resolveGameLogin,
  transferWinNote,
} from "@/lib/game-credits";
import { InsufficientKioskCreditError, moveKioskCredit } from "@/lib/kiosk-credit";

const createSchema = z.object({
  player_id: z.number().int().positive(),
  from_game: z.string().min(1),
  to_game: z.string().min(1),
  // Optional when transfer_all is set — the figure isn't known until the agent
  // reads the source wallet.
  amount: z.number().positive().optional(),
  transfer_all: z.boolean().optional(),
  // Which specific logins the move is between. Omit for the player's first
  // account on each game.
  from_game_username: z.string().max(120).optional(),
  // Claim it under the caller's name as it's created (the sheet's "Assign to
  // me" cell) — the same ownership marker POST /api/assignments sets.
  assign_to_me: z.boolean().optional(),
  to_game_username: z.string().max(120).optional(),
  /**
   * CS moved the credit in the provider back-office themselves. The transfer
   * is booked here and now instead of being queued — the same rail free
   * credits and referral payouts already ride. Defaults on: the house runs
   * everything by hand until the workflow is settled.
   */
  skip_bot: z.boolean().optional(),
});

/**
 * POST /api/game-transfers — CS requests a credit move between two of a
 * player's games. The credits are NOT moved here: the transfer is queued as
 * "pending" (Initializing), the agent claims it into "processing", performs the
 * real game-provider back-office transfer, then marks it completed (credits
 * move then) or failed (nothing to reverse).
 * The balance is validated up front so obviously-invalid requests are rejected
 * early; the agent re-validates atomically at completion.
 *
 * With `transfer_all` the amount is left at 0 and no up-front balance check is
 * made: the whole point of the flag is that our cached figure is not the one to
 * act on. The agent empties the source wallet and reports what was really
 * there.
 */
export async function POST(request: Request) {
  try {
    const user = await requireWriteUser();
    const parsed = createSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return jsonError("Invalid payload");
    const body = parsed.data;
    const transferAll = body.transfer_all ?? false;
    if (!transferAll && !body.amount) {
      return jsonError("Provide an amount, or set transfer_all");
    }
    // Canonical spelling before anything is stored or compared: game_credits
    // carries a case-insensitive unique index, so "918kiss" and "918Kiss" must
    // resolve to one name here or the credit move fails at completion.
    const fromGame = await canonicalise(body.from_game);
    const toGame = await canonicalise(body.to_game);
    const withinGame = sameGame({ from_game: fromGame, to_game: toGame });
    // Never guessed: a blank login means the first account, and between two
    // accounts of one game that could be the wrong end.
    if (withinGame && !(body.from_game_username?.trim() && body.to_game_username?.trim())) {
      return jsonError(`Pick both ${fromGame} IDs — the one it leaves and the one it goes to`);
    }

    const result = await db.transaction(async (txn) => {
      const [player] = await txn
        .select()
        .from(players)
        .where(eq(players.player_id, body.player_id));
      if (!player) throw new AuthError(404, "Player not found");
      if (
        user.companyIds !== null &&
        !user.companyIds.includes(player.company_entity_id)
      ) {
        throw new AuthError(403, "Player is outside your company scope");
      }
      assertNotArchived(player);

      const fromLogin = resolveGameLogin(player.game_accounts, fromGame, body.from_game_username);
      const toLogin = resolveGameLogin(player.game_accounts, toGame, body.to_game_username);
      if (withinGame) {
        if (
          isCreditIn({
            from_game: fromGame,
            to_game: toGame,
            from_game_username: fromLogin,
            to_game_username: toLogin,
          })
        ) {
          throw new AuthError(400, "From and To are the same game ID");
        }
        for (const login of [fromLogin, toLogin]) {
          if (!holdsGameLogin(player.game_accounts, fromGame, login)) {
            throw new AuthError(422, `${player.username} has no ${fromGame} login "${login}"`);
          }
        }
      }
      const [fromCredit] = await txn
        .select()
        .from(gameCredits)
        .where(creditWhere(body.player_id, fromGame, fromLogin));
      const fromBalance = fromCredit?.current_balance ?? 0;
      // Skipped for transfer_all on purpose: the cached balance is exactly the
      // number the flag exists to stop trusting. A wallet the agent finds empty
      // comes back as a failed transfer with a reason, which is the honest
      // outcome — better than refusing here on a figure that may be stale.
      const amount = transferAll ? 0 : body.amount!;
      const skipBot = body.skip_bot ?? true;
      // No balance check, manual or queued: CS reads the real figure off the
      // back-office, and more than the cached balance is what the player won
      // since the CRM last saw the wallet (it never hears about wins). The
      // row's note says so, and the source empties to 0 when it is booked.
      const winNote = transferAll ? null : transferWinNote(amount, fromBalance);
      const nowIso = new Date().toISOString();

      // Manual: the move already happened in the back-office, so book it now.
      // Shared with the agent's completion handler so both debit and credit
      // the same rows the same way.
      let moved = amount;
      // What the source wallet really lost. An undo gives back this, not `moved`.
      let fromDebited = 0;
      if (skipBot) {
        try {
          ({ moved, debited: fromDebited } = await moveGameCredit(txn, {
            playerId: body.player_id,
            fromGame,
            fromLogin,
            toGame,
            toLogin,
            amount,
            all: transferAll,
            allowWin: true,
            nowIso,
          }));
        } catch (e) {
          if (e instanceof InsufficientCreditError) throw new AuthError(422, e.message);
          throw e;
        }
      }


      /**
       * The float follows the credit between kiosks.
       *
       * Taking a player's credit out of one game returns it to that game's
       * float; putting it into another spends that one's. Skipped between two
       * logins of one game: the same float takes it back and gives it out.
       */
      if (!withinGame) {
        try {
          await moveKioskCredit(txn, {
            companyEntityId: player.company_entity_id,
            gameName: fromGame,
            delta: moved,
          });
          await moveKioskCredit(txn, {
            companyEntityId: player.company_entity_id,
            gameName: toGame,
            delta: -moved,
          });
        } catch (e) {
          if (e instanceof InsufficientKioskCreditError) throw new AuthError(422, e.message);
          throw e;
        }
      }

      const [transfer] = await txn
        .insert(gameTransfers)
        .values({
          player_id: body.player_id,
          from_game: fromGame,
          to_game: toGame,
          from_game_username: fromLogin,
          to_game_username: toLogin,
          // 0 under transfer_all when queued — a placeholder the agent replaces
          // with the figure it actually moved. A manual move knows it already.
          transfer_amount: moved,
          transfer_all: skipBot ? false : transferAll,
          from_game_balance_before: fromBalance,
          // Manual is finished the moment it is recorded. Queued starts at
          // "pending" (Initializing) — the agent moves it to "processing" when
          // it actually starts, so a transfer nobody picked up is
          // distinguishable from one genuinely in progress.
          status: skipBot ? "completed" : "pending",
          skip_bot: skipBot,
          started_at: nowIso,
          ...(skipBot ? { completed_at: nowIso } : {}),
          handled_by_user_id: user.user_id,
          ...(skipBot
            ? { note: ["Moved by CS in the back-office", winNote].filter(Boolean).join(" · ") }
            : winNote
              ? { note: winNote }
              : {}),
          ...(body.assign_to_me
            ? { assigned_to_user_id: user.user_id, assigned_at: nowIso }
            : {}),
        })
        .returning();

      await txn.insert(transactions).values({
        player_id: body.player_id,
        entity_id: player.company_entity_id,
        type: "game_transfer",
        amount: moved,
        game_name: `${fromGame} → ${toGame}`,
        reference_id: transfer.transfer_id,
        user_id: user.user_id,
        details: {
          action: skipBot ? "completed_manually" : "initiated",
          source: skipBot ? "manual" : "bot",
          from: fromGame,
          to: toGame,
          from_game_username: fromLogin,
          to_game_username: toLogin,
          transfer_all: transferAll,
          ...(winNote ? { win_note: winNote } : {}),
          // What we believed the source held when CS asked — context for the
          // figure the agent later reports, not an instruction.
          cached_from_balance: fromBalance,
          ...(skipBot ? { from_debited: fromDebited } : {}),
        },
      });

      return transfer;
    });

    return Response.json({ transfer: result }, { status: 201 });
  } catch (e) {
    return (
      authErrorResponse(e) ?? (console.error(e), jsonError("Server error", 500))
    );
  }
}
