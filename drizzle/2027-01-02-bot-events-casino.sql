-- The casino an agent event came from, taken from the API key that posted it.
-- The live feed, the system log and the support API filter on it. NULL = not
-- known: everything logged before this, and keys with no casino.
--
-- Additive: the deployed code never reads the column. Apply it BEFORE the code
-- that does goes live, since every read and write of the feed then names it.
ALTER TABLE bot_events
  ADD COLUMN IF NOT EXISTS company_entity_id integer REFERENCES entities (entity_id);

-- Without it, a reader whose casinos have logged nothing reads the whole table
-- on every poll. CONCURRENTLY keeps the agent posting while it builds; it can't
-- run inside a transaction. If it is interrupted, drop the INVALID index it
-- leaves and run it again.
CREATE INDEX CONCURRENTLY IF NOT EXISTS bot_events_casino_idx
  ON bot_events (company_entity_id, event_id);
