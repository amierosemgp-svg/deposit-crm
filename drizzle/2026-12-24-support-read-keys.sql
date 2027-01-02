-- API keys get a scope: 'bot' (the agent, may write) or 'support_read' (the
-- read-only support API under /api/support). Every key that exists today is an
-- agent key, which is what the default records.
--
-- Additive: the deployed code never reads the column. Apply it BEFORE the code
-- that does goes live, since that code checks scope on every agent request.
ALTER TABLE api_keys
  ADD COLUMN IF NOT EXISTS scope varchar(20) NOT NULL DEFAULT 'bot';
