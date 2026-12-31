import type { Player } from "./types";

/**
 * Finding the member from a game login, for the entry rows of a worksheet.
 *
 * The desk often has the game ID off a slip and not the member code. A login
 * names its member only when exactly one member holds it: some are on file
 * under several, and booking to a guessed one pays the wrong person.
 */

export type LoginPair = { userCol: number; gameCol: number };

const norm = (s: string | null | undefined) => (s ?? "").trim().toLowerCase();

const holds = (p: Player, login: string, game?: string) =>
  (p.game_accounts ?? []).some(
    (a) => norm(a.game_username) === login && (!game || norm(a.game_name) === game),
  );

const gamesOf = (p: Player, login: string) => [
  ...new Set(
    (p.game_accounts ?? [])
      .filter((a) => norm(a.game_username) === login)
      .map((a) => a.game_name),
  ),
];

/** The logins just entered on rows that name no member yet. */
export function loginsToLookUp(
  prev: string[][],
  next: string[][],
  memberCol: number,
  pairs: LoginPair[],
): string[] {
  const out = new Set<string>();
  next.forEach((row, i) => {
    if (norm(row[memberCol])) return;
    const changed = pairs.some(
      ({ userCol }) => norm(row[userCol]) && norm(row[userCol]) !== norm(prev[i]?.[userCol]),
    );
    if (!changed) return;
    for (const { userCol } of pairs) if (norm(row[userCol])) out.add(row[userCol].trim());
  });
  return [...out];
}

export type LoginMatch =
  | { kind: "none" }
  | { kind: "one"; player: Player }
  | { kind: "several"; players: Player[] };

/** Who a row's logins belong to. `found` must hold every member with them. */
export function matchRow(
  row: string[],
  pairs: LoginPair[],
  found: Player[],
  canonicalGame: (name: string) => string,
): LoginMatch {
  const given = pairs
    .map(({ userCol, gameCol }) => ({
      login: norm(row[userCol]),
      game: norm(canonicalGame(row[gameCol] ?? "")),
    }))
    .filter((g) => g.login);
  if (!given.length) return { kind: "none" };
  const holders = found.filter((p) => given.every((g) => holds(p, g.login)));
  // The game on the row settles a login two members hold on different games.
  const onGame = holders.filter((p) => given.every((g) => holds(p, g.login, g.game || undefined)));
  const players = onGame.length ? onGame : holders;
  if (!players.length) return { kind: "none" };
  return players.length === 1 ? { kind: "one", player: players[0] } : { kind: "several", players };
}

/** The row with its member, and the game each login is on when that is certain. */
export function fillFromLogin(row: string[], memberCol: number, pairs: LoginPair[], p: Player) {
  const out = [...row];
  out[memberCol] = p.username;
  /** Game cells left blank because the login is on several of their games. */
  const unsure: number[] = [];
  for (const { userCol, gameCol } of pairs) {
    const login = norm(out[userCol]);
    if (!login || norm(out[gameCol])) continue;
    const games = gamesOf(p, login);
    if (games.length === 1) out[gameCol] = games[0];
    else unsure.push(gameCol);
  }
  return { row: out, unsure };
}

/**
 * A row whose member came from a login that has since been replaced.
 *
 * The member, and what was read off them, describe the old login. Left
 * standing they would book the new one to the wrong person, so they are
 * cleared for the new login to fill. `filledBy` says which member a login
 * filled; a member CS typed is not in it and is never touched.
 */
export function dropStaleMembers(
  prev: string[][],
  next: string[][],
  memberCol: number,
  pairs: LoginPair[],
  derivedCols: number[],
  filledBy: ReadonlyMap<string, Player>,
): string[][] {
  return next.map((row, i) => {
    const was = prev[i];
    if (!was || norm(row[memberCol]) !== norm(was[memberCol])) return row;
    const moved = pairs.find(({ userCol }) => {
      const login = norm(row[userCol]);
      const old = filledBy.get(norm(was[userCol]));
      return (
        login &&
        login !== norm(was[userCol]) &&
        old &&
        norm(old.username) === norm(row[memberCol]) &&
        !holds(old, login)
      );
    });
    if (!moved) return row;
    const old = filledBy.get(norm(was[moved.userCol]))!;
    const out = [...row];
    out[memberCol] = "";
    for (const c of derivedCols) if (out[c] === was[c]) out[c] = "";
    for (const { userCol, gameCol } of pairs) {
      if (userCol === moved.userCol) {
        if (out[gameCol] === was[gameCol]) out[gameCol] = "";
      } else if (holds(old, norm(out[userCol]))) {
        out[userCol] = "";
        out[gameCol] = "";
      }
    }
    return out;
  });
}
