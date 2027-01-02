-- Fills in the casino on older agent events that name one in their details.
--
-- Order: 2027-01-02-bot-events-casino.sql, then the code, then this. Events
-- posted between the column and the deploy are saved without a casino, so
-- running it earlier would miss them.
--
-- Safe to run again: it only touches rows that have no casino yet. Rows that
-- name no casino stay NULL, and no signed-in user is shown them.
UPDATE bot_events e
   SET company_entity_id = c.entity_id
  FROM entities c
 WHERE e.company_entity_id IS NULL
   AND c.entity_type = 'company'
   AND c.entity_id::text = e.context->>'entity_id';
