/**
 * The Monthly Sheet: a super admin sees their own group's casinos and nobody
 * else's, leaders and CS see none of it, and the sheet adds up. One made-up
 * casino and month, with every expected figure worked out by hand below.
 */
import { isDeepStrictEqual } from "node:util";
import { BASE, caller, finish, ok, one, openBrowser, q } from "./lib.mjs";
import { buildSheet } from "../../src/lib/monthly-sheet.ts";

const MONTH = "2020-03";
const AT = "2020-03-15T12:00:00+08:00";
const TREE = `with recursive tree as (
  select entity_id from entities where entity_id = $1
  union select e.entity_id from entities e join tree on e.parent_entity_id = tree.entity_id)`;

const insert = async (table, row) => {
  const cols = Object.keys(row);
  return one(`insert into ${table} (${cols}) values (${cols.map((_, i) => `$${i + 1}`)}) returning *`, Object.values(row));
};
const entity = async (parent_entity_id, entity_type, name) =>
  (await insert("entities", { parent_entity_id, entity_type, name })).entity_id;

const roots = (await q("select entity_id id from entities where entity_type = 'main_company' order by 1")).map((r) => r.id);
if (roots.length !== 2) throw Error("This needs a copy with two main companies");
const adminOf = async (root) =>
  (await one(`${TREE} select min(user_id) id from tree join users using (entity_id) where role = 'super_admin' and status = 'active'`, [root])).id;
const [mine, theirs] = [await adminOf(roots[0]), await adminOf(roots[1])];

const leader = await entity(roots[0], "leader", "E2E Sheet Leader");
const casino = await entity(leader, "company", "E2E Sheet Casino");
await entity(leader, "company", "E2E Sheet Two");
const desk = await entity(casino, "cs", "E2E Sheet CS");
await q("insert into company_leaders (company_entity_id, leader_entity_id, valid_from) values ($1, $2, '2020-01-01')", [casino, leader]);
const person = async (role, entity_id) =>
  (await insert("users", { username: `e2e_sheet_${role}`, email: `e2e_sheet_${role}@example.test`, full_name: `E2E ${role}`, password_hash: "x", role, entity_id, status: "active" })).user_id;
const people = { leader: await person("company_leader", leader), CS: await person("cs_agent", desk) };

// --- one month of made-up figures ---
const player_id = (await insert("players", { username: "E2ESHEET1", full_name: "E2E", company_entity_id: casino })).player_id;
const deposit = (selected_game, deposit_amount, bonus_amount = 0) =>
  insert("deposits", {
    transaction_ref: `E2E-${selected_game}`, player_id, company_entity_id: casino, bank_name: "E2E Bank",
    deposit_amount, bonus_amount, selected_game, status: "completed", deposit_date: AT,
  });
await deposit("918Kiss", 1000, 100);
await deposit("Pussy888", 200);
await deposit("Mega888", 500);
await deposit("4D", 300);
await insert("withdrawals", { player_id, requested_amount: 400, credit_pulled_amount: 400, game_name: "918Kiss", status: "paid", created_at: AT });
await insert("game_transfers", { player_id, from_game: "Mega888", to_game: "4D", transfer_amount: 50, from_game_balance_before: 50, status: "completed", created_at: AT });
await insert("expenses", { category: "other", description: "E2E", amount: 37.5, recorded_by_user_id: mine, company_entity_id: casino, expense_date: "2020-03-15" });

const path = (l) => `/api/reports/monthly-sheet?leader=${l}&month=${MONTH}`;
const call = await caller(mine);
const sheet = async () => buildSheet((await call("GET", path(leader))).json);
const line = (sections, label) => sections.flatMap((s) => s.lines).findLast((l) => l.label === label);
const shows = (sections, label, want) => {
  const got = line(sections, label)?.cells?.[0];
  ok(`${label} is ${want}`, got === want, `got ${got}`);
};

// --- the sheet adds up, with costing by game ---
// 918Kiss 1000 + 100 - 400 = 700 · Pussy888 200 · Mega888 500 - 50 moved = 450
// Costing: 700 x 20% + 200 x 16.5% + 450 x 16% = 140 + 33 + 72
// 4D: 300 + 50 moved in = 350, less 5%
let s = await sheet();
shows(s, "Scr888", 700);
shows(s, "Mega888", 450);
shows(s, "Total", 1250);
shows(s, "Costing", -245);
shows(s, "4d Total Credit", 350);
shows(s, "4d Nett Profit", 332.5);
shows(s, "NETT Profit", 1300);

// --- a casino's own rate replaces every game's ---
const set = (costing_pct, c = call, id = casino) => c("PATCH", "/api/reports/monthly-sheet", { casino_id: id, costing_pct });
ok("the admin sets a casino's own costing", (await set(20)).status === 200);
s = await sheet();
shows(s, "Costing", -270);
shows(s, "NETT Profit", 1275);
ok("a costing over 100 is refused", (await set(101)).status === 400);
ok("clearing it is allowed", (await set(null)).status === 200);
shows(await sheet(), "Costing", -245);

// --- a month with no salary says so ---
const unpaid = (sections) => line(sections, "NETT Profit").warn?.[0];
ok("NETT says no salary is recorded", unpaid(s) === "no salary recorded", unpaid(s));
const pay = (period_month, net_amount, carried_forward = 0) =>
  insert("salary_payments", {
    user_id: people.CS, company_entity_id: casino, period_month, hours_worked: 1, days_worked: 1,
    base_amount: 100, net_amount, carried_forward, status: "paid", recorded_by_user_id: mine,
  });
const adjust = (kind, amount, salary_id) =>
  insert("salary_adjustments", { user_id: people.CS, company_entity_id: casino, kind, amount, reason: "E2E", occurred_at: AT, salary_id });
// RM 100 earned, RM 130 already handed over as an advance: nothing left to
// pay, RM 30 carried to April. The month still cost RM 100.
const march = await pay(MONTH, 0, 30);
await adjust("advance", -130, march.salary_id);
s = await sheet();
shows(s, "Salaries", -100);
shows(s, "NETT Profit", 1200);
ok("and stops once one is, even with nothing left to pay", !unpaid(s), unpaid(s));
// April: RM 100 earned, RM 30 of it carried from March. No games that month.
const aprilSheet = async () => buildSheet((await call("GET", path(leader).replace(MONTH, "2020-04"))).json);
await insert("expenses", { category: "other", description: "E2E", amount: 5, recorded_by_user_id: mine, company_entity_id: casino, expense_date: "2020-04-15" });
ok("a month with costs but no games still says no salary", unpaid(await aprilSheet()) === "no salary recorded");
const april = await pay("2020-04", 70);
await adjust("carry", -30, april.salary_id);
shows(await aprilSheet(), "Salaries", -100);

// --- the leader bonus waits for the owner's rules ---
ok("no leader bonus on the sheet", !s.some((x) => x.title === "Leader bonus"));

const empty = await entity(roots[0], "leader", "E2E Empty Leader");
const none = await call("GET", path(empty));
ok("a leader with no casinos gets an empty sheet", none.status === 200 && none.json.casinos.length === 0, JSON.stringify(none));

// --- who may see it ---
const nowhere = await call("GET", path(999999999));
const other = await caller(theirs);
const got = await other("GET", path(leader));
ok("the other group's admin gets what a missing leader gives", got.status === 404 && isDeepStrictEqual(got, nowhere), JSON.stringify(got).slice(0, 200));
ok("nor can they set its costing", [403, 404].includes((await set(50, other)).status));
const ownIds = new Set((await q(`${TREE} select entity_id from tree`, [roots[0]])).map((r) => r.entity_id));
const full = (await call("GET", path(leader))).json;
const named = [...full.casinos, ...(full.line ?? [])].map((c) => c.entity_id);
ok("the answer names no casino outside the group", named.length > 0 && named.every((id) => ownIds.has(id)), named.join());
for (const [role, id] of Object.entries(people)) {
  const as = await caller(id);
  ok(`${role} cannot open it`, (await as("GET", path(leader))).status === 403);
  ok(`${role} cannot set costing`, (await set(50, as)).status === 403);
  const state = JSON.stringify((await as("GET", "/api/state")).json);
  ok(`${role}'s app data holds no costing`, state.includes("E2E Sheet Casino") && !state.includes("costing_pct"));
}
shows(await sheet(), "Costing", -245);

// --- the page: pick the leader, the month, and set a rate ---
await q("delete from salary_adjustments where company_entity_id = $1", [casino]);
await q("delete from salary_payments where company_entity_id = $1", [casino]);
const { browser, page, errors, until } = await openBrowser({ userId: mine, width: 1400 });
await page.goto(`${BASE}/monthly-sheet`);
await page.getByRole("combobox", { name: "Leader" }).click();
await page.getByRole("option", { name: "E2E Sheet Leader" }).click();
await page.getByLabel("Month", { exact: true }).fill(MONTH);
const row = (label) => page.locator("tr", { has: page.getByRole("cell", { name: label, exact: true }) });
ok("the page shows NETT and the missing salary", await until(async () => /1,300\.00.*no salary recorded/s.test(await row("NETT Profit").innerText())), await page.locator("main").innerText().catch(() => ""));
await page.getByRole("button", { name: "Costing" }).click();
await page.getByLabel("E2E Sheet Casino costing %").fill("20");
if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}-dialog.png` });
await page.getByRole("button", { name: "Save" }).click();
ok("a rate set on the page changes the sheet", await until(async () => (await row("NETT Profit").innerText()).includes("1,275.00")), await row("NETT Profit").innerText());
if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}.png`, fullPage: true });
// A bad rate on one casino must not leave another one's saved behind it.
await page.getByRole("button", { name: "Costing" }).click();
await page.getByLabel("E2E Sheet Casino costing %").fill("50");
await page.getByLabel("E2E Sheet Two costing %").fill("150");
await page.getByRole("button", { name: "Save" }).click();
ok("a bad rate is refused on the page", await until(async () => /must be 0–100/.test(await page.locator("[data-sonner-toast]").allInnerTexts().then((t) => t.join()))));
const rate = (await one("select costing_pct::float8 r from entities where entity_id = $1", [casino])).r;
ok("and nothing else is saved", rate === 20, `got ${rate}`);
ok("no errors on the page", !errors.length, errors.join("; "));
await browser.close();
await finish();
