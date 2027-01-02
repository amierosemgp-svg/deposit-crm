/**
 * Who may delete a hand-recorded row: a leader what their own CS recorded for
 * their casino; not another leader, another desk, nor an admin's row.
 *
 *   leader-delete.mjs <casino id> <a CS of that casino>
 */
import { admin, caller, finish, leadersOf, memberOf, ok, one, q } from "./lib.mjs";

const company = Number(process.argv[2]);
const csId = Number(process.argv[3]);
const { bank } = await memberOf(company);

const { mine, theirs } = await leadersOf(company);
const otherCs = await one(
  `select u.user_id id from users u join entities e using (entity_id)
    where u.role = 'cs_agent' and u.status = 'active' and e.parent_entity_id = $1 and u.user_id <> $2
   union all
   select u.user_id from users u join entities e using (entity_id)
    where u.role = 'cs_agent' and u.status = 'active' and e.parent_entity_id <> $1 limit 1`,
  [company, csId],
);

const as = {
  cs: await caller(csId),
  otherCs: await caller(otherCs.id),
  leader: await caller(mine.id),
  otherLeader: await caller(theirs.id),
  admin: await caller(await admin(company)),
};
const now = new Date().toISOString();
const ROWS = [
  ["Clear Bank", "bank_cash_outs", "cash_out_id", "/api/bank-accounts/cash-outs", { account_id: bank.id, amount: 1.23, taken_by: "e2e" }],
  ["Expenses", "expenses", "expense_id", "/api/expenses",
    { expense_date: now.slice(0, 10), category: "rent", description: "e2e", amount: 1.23, company_entity_id: company, paid_from_account_id: bank.id }],
  ["Claims", "claims", "claim_id", "/api/claims", { entity_id: company, claimed_by_user_id: mine.id, amount: 1.23, occurred_at: now, reason: "e2e" }],
  // The other leader is the far end, so the row is in their sight too.
  ["Leader Transfer", "leader_transfers", "transfer_id", "/api/leader-transfers",
    { from_leader_user_id: mine.id, to_leader_user_id: theirs.id, amount: 1.23, from_cash: true, to_cash: true,
      from_company_entity_id: company, to_company_entity_id: theirs.casino }],
];
const balance = async () => (await one("select current_balance::float8 v from bank_accounts where account_id = $1", [bank.id])).v;

const before = await balance();
for (const [sheet, table, key, path, body] of ROWS) {
  const there = async (id) => (await q(`select 1 from ${table} where ${key} = $1`, [id])).length === 1;
  async function add(who) {
    const { max } = await one(`select coalesce(max(${key}), 0)::int max from ${table}`);
    const made = await as[who]("POST", path, body);
    const row = await one(`select ${key} id from ${table} where ${key} > $1 and amount = 1.23 order by 1 desc limit 1`, [max]);
    ok(`${sheet}: ${who} adds one`, made.status < 300 && !!row, `http ${made.status} ${made.json?.error ?? ""}`);
    return row?.id;
  }
  async function refused(who, id, what) {
    const r = await as[who]("DELETE", `${path}/${id}`);
    ok(`${sheet}: ${who} can't delete ${what}`, r.status === 403 && (await there(id)), `http ${r.status} ${r.json?.error ?? ""}`);
  }
  async function removes(who, id, what) {
    const r = await as[who]("DELETE", `${path}/${id}`);
    ok(`${sheet}: ${who} deletes ${what}`, r.status === 200 && !(await there(id)), `http ${r.status} ${r.json?.error ?? ""}`);
  }
  const byCs = await add("cs");
  await refused("otherLeader", byCs, "the CS's row");
  await refused("otherCs", byCs, "the CS's row");
  await removes("leader", byCs, "their CS's row");
  const byAdmin = await add("admin");
  await refused("leader", byAdmin, "an admin's row");
  await removes("admin", byAdmin, "their own row");
}
ok("the bank is back", (await balance()) === before, `${before} → ${await balance()}`);
await finish();
