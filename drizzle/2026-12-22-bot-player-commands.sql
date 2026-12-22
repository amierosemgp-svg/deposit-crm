-- Two new on-demand bot commands: check_balance and create_player.
--
-- check_balance asks the agent to read one player's balance in one game; the
-- agent writes it through POST /api/bot/game-credits and reports it on the
-- command. create_player asks it to open a new account in one game; the CRM
-- links the username it reports to the player.
--
-- Both carry their inputs in `params` (game, login, kiosk, password…), unlike
-- crawl_bank, which needs only a bank account. player_id / withdrawal_id sit in
-- their own columns so a player's recent commands can be listed without
-- reading inside the JSON.
--
-- Additive and nullable: the deployed code neither reads nor needs them, so
-- this can be applied before the code that uses them goes live. ADD VALUE
-- cannot run inside a transaction block that later uses the value, so run the
-- file as plain statements.
ALTER TYPE bot_command ADD VALUE IF NOT EXISTS 'check_balance';
ALTER TYPE bot_command ADD VALUE IF NOT EXISTS 'create_player';

ALTER TABLE bot_commands
  ADD COLUMN IF NOT EXISTS params jsonb,
  ADD COLUMN IF NOT EXISTS player_id integer REFERENCES players(player_id),
  ADD COLUMN IF NOT EXISTS withdrawal_id integer REFERENCES withdrawals(withdrawal_id);

CREATE INDEX IF NOT EXISTS bot_commands_player_idx
  ON bot_commands (player_id, command_id DESC)
  WHERE player_id IS NOT NULL;
