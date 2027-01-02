# End-to-end tests

```bash
pnpm build && pnpm test:e2e
```

`run.mjs` copies a local database, starts the build on port 3077, runs every
test below on the copy, then stops the server and drops the copy. A little over
a minute. It needs a local Postgres holding a copy of real data, named in
`E2E_TEMPLATE` (default `crm_rehearse_greatchina_1231`). That data is real
customers: never commit it, a dump of it, or a screenshot.

| Test | Covers |
|---|---|
| `sheets.mjs` | add, edit and delete on all eight sheets, as an admin and as CS through the login page, with every balance back at the end |
| `second-id.mjs` | a member with two IDs in one game: which is used, and undoing rows booked before the second was linked |
| `transfers.mjs` | transfers from an empty, part-covered and full wallet, edited and undone; who may undo one |
| `first-save.mjs` | a member code the page has never met saves once |
| `players-list.mjs` | the roster and its search page past 200 |
| `new-players.mjs` | the Daily and Sales reports count only the casino asked for, and only what the reader may see |
| `casino-scope.mjs` | a casino outside the reader's scope, asked for by id, gives nothing: admin, leader and CS, on every report and list that takes one. A past leader sees only their days |
| `admin-scope.mjs` | a super admin is refused on the other main company's keys, limits, expenses, claims, bonus plans, lead lists, devices and staff, and can do all of it on their own. "All casinos" on the kill switch stops their group only. Runs last, alone: it signs out a whole group |
| `bot-feed.mjs` | the bot's live feed gives an admin of each main company, a leader and a CS only events from casinos they may see, and so do the system log, the agent's own read and the support API |
| `leader-delete.mjs` | a leader deletes what their own CS recorded on Clear Bank, Expenses, Claims and Leader Transfer; another leader or desk can't, nor a leader an admin's row |
| `recommend-rate.mjs` | the Recommend Bonus tab states the casino's own rate, or the house rate when it has none |
| `leader-rate.mjs` | a leader sets the recommend rate of their own casinos and no other; pending bonuses follow, assigned ones stay; two leaders saving at once both keep theirs; CS are refused |
| `menu.mjs` | on narrow screens the top bar opens the menu as a drawer and keeps every control in reach, for an admin and for CS. `E2E_SHOTS=<folder>` saves screenshots |

Each test that moves money gets its own casino. Two sharing one would read
each other's balances as mistakes. One that counts rows counts only its own.

If Playwright is missing: `npx playwright install chromium-headless-shell`.
