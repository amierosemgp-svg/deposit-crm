-- Per-company costing and the company line (upline).
--
-- costing_pct: the provider costing taken off a company's credit on the
-- monthly sheet. 16% for everyone today; some companies run at 20%, so it is
-- per company and editable rather than a constant.
--
-- upline_entity_id: the company this one branched out of. Commission flows up
-- the line by company, not by person: every company above takes 0.8% of a
-- downline's monthly net. Null = top of its line. A company only ever merges
-- back within its own line, so this is set once and rarely moved.
--
-- Additive, so the currently deployed code neither sees nor needs it.
ALTER TABLE entities
  ADD COLUMN IF NOT EXISTS costing_pct numeric(5,2) NOT NULL DEFAULT 16,
  ADD COLUMN IF NOT EXISTS upline_entity_id integer REFERENCES entities(entity_id);

COMMENT ON COLUMN entities.costing_pct IS
  'Companies only: provider costing % taken off credit on the monthly sheet. Default 16.';
COMMENT ON COLUMN entities.upline_entity_id IS
  'Companies only: the company this one branched out of. Null = top of its line.';
