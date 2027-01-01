-- One text-search index for the member search (src/lib/player-search.ts).
--
-- Without it every search reads all of players. The expression must stay the
-- same as SEARCH_TEXT in that file, or the planner won't use it.
--
-- Additive, and the code is correct with or without it, so it can go in before
-- or after the deploy. CONCURRENTLY keeps saves working while it builds; it
-- can't run inside a transaction. If it is interrupted, drop the INVALID index
-- it leaves and run it again.
CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA extensions;

CREATE INDEX CONCURRENTLY IF NOT EXISTS players_search_idx
  ON public.players USING gin ((lower(
    username || ' ' || full_name || ' ' || coalesce(contact_number, '') || ' ' ||
    coalesce(telegram_username, '') || ' ' || coalesce(game_accounts::text, '')
  )) extensions.gin_trgm_ops);
