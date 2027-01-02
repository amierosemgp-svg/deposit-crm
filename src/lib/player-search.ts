import { sql, type SQL } from "drizzle-orm";

/**
 * Everything a member is searched by, as one lowercase text: code, name,
 * phone, Telegram name and game accounts.
 *
 * players_search_idx (drizzle/2027-01-01-player-search-index.sql) indexes this
 * exact expression. Change one and the other must follow, or every search goes
 * back to reading the whole roster — still right, only slow.
 */
const SEARCH_TEXT = sql`lower(p.username || ' ' || p.full_name || ' ' || coalesce(p.contact_number, '') || ' ' || coalesce(p.telegram_username, '') || ' ' || coalesce(p.game_accounts::text, ''))`;

/**
 * Members (as `p`) whose code, name, phone, Telegram name or a game login
 * contains `q`, which must already be trimmed and lowercased.
 *
 * The one-text check comes first because it is cheap and indexed. It can let
 * too much through (a game's name is in there too), so the per-field test
 * still decides.
 */
export function playerSearchWhere(q: string): SQL {
  const like = `%${q}%`;
  const fields = sql`(
    lower(p.username) LIKE ${like}
    OR lower(p.full_name) LIKE ${like}
    OR lower(coalesce(p.contact_number, '')) LIKE ${like}
    OR lower(coalesce(p.telegram_username, '')) LIKE ${like}
    OR EXISTS (
      SELECT 1 FROM jsonb_array_elements(coalesce(p.game_accounts, '[]'::jsonb)) g
       WHERE lower(g->>'game_username') LIKE ${like}))`;
  // JSON text writes these two escaped, so the one-text check would miss them.
  if (/["\\]/.test(q)) return fields;
  return sql`(${SEARCH_TEXT} LIKE ${like} AND ${fields})`;
}
