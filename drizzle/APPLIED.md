# SQL files run on staging and live

`scripts/apply-sql.mjs` adds a row per run. Files run before 2 Jan 2027 are not listed; check the database for those.
Times are Malaysia time. Commit = the last commit that changed the file.

| When | Database | File | Commit | Result |
|---|---|---|---|---|
| 2027-01-02, before 12:04 | staging | drizzle/2027-01-02-bot-events-casino.sql | aba2000 | ALTER TABLE, CREATE INDEX (by hand) |
| 2027-01-02 12:07 | live | drizzle/2027-01-02-bot-events-casino.sql | aba2000 | ALTER TABLE, CREATE INDEX (by hand) |
| 2027-01-02 12:42 | live | drizzle/2027-01-02-bot-events-casino-fill.sql | fc63dd2 | UPDATE 10790 (by hand) |
