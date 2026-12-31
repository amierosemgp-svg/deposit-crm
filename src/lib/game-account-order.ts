import type { PlayerGameAccount } from "./types";

/**
 * The order of a player's game accounts carries meaning.
 *
 * Within one game the FIRST login is the current one and older ones follow:
 * the bot, withdrawals, free credits and rebates all take the first login of a
 * game when none is named (see resolveGameLogin). Between games, the game last
 * linked sits at the end of the list.
 */

const sameGame = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * Link a new login as the player's current one for its game. It goes ahead of
 * that game's older logins, and the game moves to the end of the list as the
 * one last linked. Everything else keeps its order.
 */
export function linkGameAccount(
  accounts: PlayerGameAccount[] | null | undefined,
  entry: PlayerGameAccount,
): PlayerGameAccount[] {
  const list = accounts ?? [];
  return [
    ...list.filter((a) => !sameGame(a.game_name, entry.game_name)),
    entry,
    ...list.filter((a) => sameGame(a.game_name, entry.game_name)),
  ];
}

/** What a sheet row fills in from the member alone: the game last linked, on its current login. */
export function currentGameAccount(
  accounts: PlayerGameAccount[] | null | undefined,
): PlayerGameAccount | undefined {
  const last = accounts?.[accounts.length - 1];
  return last && accounts?.find((a) => sameGame(a.game_name, last.game_name));
}
