-- The Monthly Sheet's two settings per casino. Needed before its code goes out.
--
-- costing_pct: this casino's own provider costing, taken off every game's
-- credit. Null = the house rate per game (GAME_COSTING_PCT, lib/monthly-sheet).
-- upline_entity_id: the company this one branched out of. Null = top of its
-- line. Nothing reads it until the leader bonus is switched on.
--
-- Neither is in db/schema.ts, on purpose: whole entity rows go to leaders, CS
-- and the agent bot, and these are for the super admin only.
ALTER TABLE entities
  ADD COLUMN IF NOT EXISTS costing_pct numeric(5,2),
  ADD COLUMN IF NOT EXISTS upline_entity_id integer REFERENCES entities(entity_id);

-- Staging got the first draft on 2 Dec 2026: NOT NULL, 16 for everyone. Nobody
-- had set a rate, so that 16 becomes "house rate". Skipped wherever the
-- default is already gone, so a 16 set by hand later is never cleared.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
              WHERE table_schema = 'public' AND table_name = 'entities'
                AND column_name = 'costing_pct' AND column_default IS NOT NULL) THEN
    ALTER TABLE entities ALTER COLUMN costing_pct DROP NOT NULL, ALTER COLUMN costing_pct DROP DEFAULT;
    UPDATE entities SET costing_pct = NULL WHERE costing_pct = 16;
  END IF;
END $$;

COMMENT ON COLUMN entities.costing_pct IS
  'Companies only: own costing % on the Monthly Sheet. Null = house rate per game.';
COMMENT ON COLUMN entities.upline_entity_id IS
  'Companies only: the company this one branched out of. Null = top of its line.';
