import { gameAccountAudit } from "@/db/schema";
import { db } from "@/db";

export type GameAccount = { game_name: string; game_username: string };

/** Anything that can run an insert — the pool, or a caller's open transaction. */
type Executor = Pick<typeof db, "insert">;

/**
 * Record what changed between two game_accounts lists.
 *
 * players.game_accounts is a jsonb array rewritten wholesale on every edit, so
 * an update that drops an account leaves no trace of what was there. After a
 * top-up goes to the wrong place the question is always "who changed this id,
 * and what was it before" — this is what answers it.
 *
 * Diffed login by login within each game, since a player may hold several.
 * One login swapped for another is an update; the rest are adds and removes.
 * A change of order alone is not recorded.
 */
export async function recordGameAccountChanges(
  playerId: number,
  before: GameAccount[] | null,
  after: GameAccount[] | null,
  by: { userId?: number | null; source?: "bot" | "manual" } = {},
  // Pass the open transaction when the change is part of one, so the audit row
  // rolls back with it rather than outliving a failed assignment.
  executor: Executor = db,
): Promise<void> {
  const byGame = (list: GameAccount[] | null) => {
    const m = new Map<string, string[]>();
    for (const g of list ?? []) {
      m.set(g.game_name, [...(m.get(g.game_name) ?? []), g.game_username]);
    }
    return m;
  };
  const prev = byGame(before);
  const next = byGame(after);

  const rows: (typeof gameAccountAudit.$inferInsert)[] = [];

  for (const game of new Set([...prev.keys(), ...next.keys()])) {
    const was = prev.get(game) ?? [];
    const now = next.get(game) ?? [];
    const removed = was.filter((u) => !now.includes(u));
    const added = now.filter((u) => !was.includes(u));
    for (let i = 0; i < Math.max(removed.length, added.length); i++) {
      rows.push({
        player_id: playerId,
        game_name: game,
        action: i >= removed.length ? "added" : i >= added.length ? "removed" : "updated",
        old_game_username: removed[i] ?? null,
        new_game_username: added[i] ?? null,
        changed_by_user_id: by.userId ?? null,
        source: by.source ?? "manual",
      });
    }
  }

  if (rows.length) await executor.insert(gameAccountAudit).values(rows);
}
