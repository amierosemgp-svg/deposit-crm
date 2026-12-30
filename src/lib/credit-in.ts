type Ends = {
  from_game: string;
  to_game: string;
  from_game_username?: string | null;
  to_game_username?: string | null;
};

export const sameGame = (t: Pick<Ends, "from_game" | "to_game">) =>
  t.from_game.toLowerCase() === t.to_game.toLowerCase();

/**
 * Whether a game_transfers row is a credit-in — a free credit or recommend
 * bonus riding the agent's queue — rather than a move between two wallets.
 *
 * A credit-in names one wallet on both ends. The same game alone doesn't say
 * so: a member can hold several logins on one game and move credit between
 * them. A row missing a login can't name two wallets, so it counts as one.
 */
export function isCreditIn(t: Ends): boolean {
  if (!sameGame(t)) return false;
  const from = (t.from_game_username ?? "").trim().toLowerCase();
  const to = (t.to_game_username ?? "").trim().toLowerCase();
  return !from || !to || from === to;
}
