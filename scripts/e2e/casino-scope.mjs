/**
 * A casino outside the reader's scope, asked for by id, answers exactly as one
 * that does not exist. Casinos they may see keep their figures, and a leader
 * sees one they used to run only for the days they ran it.
 */
import { isDeepStrictEqual } from "node:util";
import { caller, finish, ok, one, q } from "./lib.mjs";

const FREE_CREDIT = `t.type = 'game_topup' and t.details->>'action' = 'free_credit'
  and coalesce(t.details->>'failed', 'false') <> 'true'`;
const DAY = "(t.created_at at time zone 'Asia/Kuala_Lumpur')::date";

// The casino asked for: the busiest finished month of free credit at one its
// leader already ran by then. Finished, so rows other tests add cannot move it.
const target = await one(
  `select t.entity_id casino, c.leader_entity_id leader,
          date_trunc('month', ${DAY})::date::text "from",
          (date_trunc('month', ${DAY}) + interval '1 month - 1 day')::date::text "to",
          sum(t.amount)::float8 given
     from transactions t
     join company_leaders c on c.company_entity_id = t.entity_id and c.valid_to is null
    where ${FREE_CREDIT} and ${DAY} < date_trunc('month', now())
      and c.valid_from < date_trunc('month', ${DAY})
      and exists (select 1 from entities e join users u on u.entity_id = e.entity_id
                   where e.parent_entity_id = t.entity_id and u.role = 'cs_agent' and u.status = 'active')
    group by 1, 2, 3, 4 order by count(*) desc limit 1`,
);
const { casino, leader, from, to, given } = target;
const NOWHERE = 999999999;
const range = `from=${from}&to=${to}`;

// One reader of each role inside the casino's scope, and one outside it.
const inGroup = `with recursive tree as (
    select entity_id from entities where entity_id = (select parent_entity_id from entities where entity_id = $1)
    union select e.entity_id from entities e join tree on e.parent_entity_id = tree.entity_id)`;
const user = async (sql, args) => (await one(`select min(u.user_id) id from users u join entities e using (entity_id) where u.status = 'active' and ${sql}`, args)).id;
const inside = {
  admin: (await one(`${inGroup} select min(user_id) id from users where role = 'super_admin' and status = 'active' and entity_id in (select entity_id from tree)`, [leader])).id,
  leader: await user("u.role = 'company_leader' and u.entity_id = $1", [leader]),
  CS: await user("u.role = 'cs_agent' and e.parent_entity_id = $1", [casino]),
};
const outside = {
  admin: (await one(`${inGroup} select min(user_id) id from users where role = 'super_admin' and status = 'active' and entity_id not in (select entity_id from tree)`, [leader])).id,
  leader: (
    await one(
      `select min(u.user_id) id from users u
        where u.role = 'company_leader' and u.status = 'active' and u.entity_id <> $2
          and exists (select 1 from company_leaders c where c.leader_entity_id = u.entity_id and c.valid_to is null)
          and not exists (select 1 from leader_memberships m where m.user_id = u.user_id)
          and not exists (select 1 from company_leaders c where c.leader_entity_id = u.entity_id and c.company_entity_id = $1)`,
      [casino, leader],
    )
  ).id,
  CS: await user(
    `u.role = 'cs_agent' and exists (select 1 from company_leaders c where c.company_entity_id = e.parent_entity_id and c.valid_to is null)
       and not exists (select 1 from company_leaders c where c.company_entity_id = e.parent_entity_id and c.leader_entity_id = $1)`,
    [leader],
  ),
};

const ROUTES = [
  ["Daily Report", (c) => `/api/reports/daily-report?${range}&company=${c}`],
  ["Sales Report", (c) => `/api/reports/sales-report?${range}&company=${c}`],
  ["Sales Report by day", (c) => `/api/reports/sales-report?${range}&company=${c}&group=day`],
  ["Win/Loss", (c) => `/api/reports/win-loss?${range}&company=${c}`],
  ["Bonus Payout", (c) => `/api/reports/bonus-payout?${range}&company=${c}`],
  ["Daily Deposits", (c) => `/api/reports/daily-deposits?${range}&company=${c}`],
  ["Daily Withdrawals", (c) => `/api/reports/daily-withdrawals?${range}&company=${c}`],
  ["CS Performance", (c) => `/api/reports/cs-performance?${range}&company=${c}`],
  ["Bank Reconciliation", (c) => `/api/reports/bank-reconciliation?${range}&company=${c}`],
  ["bank movements", (c) => `/api/bank-movements?${range}&company=${c}`],
  ["history", (c) => `/api/history?${range}&company_id=${c}`],
  ["players", (c) => `/api/players?company=${c}`],
  ["code series", (c) => `/api/players/code-series?company=${c}`],
  ["who runs it", (c) => `/api/company-leaders?company=${c}&history=1`],
  ["lead lookup", (c) => `/api/leads/lookup?phone=e2e-scope&company_entity_id=${c}`],
];

// A lead list handed to the casino, so the lookup has a prefix to give away.
const { person_id } = await one("insert into people (full_name, contact_number) values ('E2E', 'e2e-scope') returning person_id");
const { list_id } = await one("insert into lead_lists (name, owner_leader_entity_id, prefix) values ('E2E', $1, 'ZZ') returning list_id", [leader]);
await q("insert into list_leads (list_id, person_id, lead_code, seq) values ($1, $2, 'ZZ1', 1)", [list_id, person_id]);
await q("insert into list_distributions (list_id, to_entity_id, prefix) values ($1, $2, 'ZZ')", [list_id, casino]);

for (const [role, id] of Object.entries(outside)) {
  const call = await caller(id);
  for (const [name, path] of ROUTES) {
    const got = await call("GET", path(casino));
    const nothing = await call("GET", path(NOWHERE));
    ok(
      `${name}: nothing for ${role} outside the casino`,
      got.status === 200 && nothing.status === 200 && isDeepStrictEqual(got.json, nothing.json),
      `${got.status} ${JSON.stringify(got.json?.summary ?? got.json)?.slice(0, 300)}`,
    );
  }
}

const near = (a, b) => Math.abs(a - b) < 0.005;
const MONEY = ROUTES.slice(0, 5);
for (const [role, id] of Object.entries(inside)) {
  const call = await caller(id);
  for (const [name, path] of MONEY) {
    const got = (await call("GET", path(casino))).json?.summary?.free_credit;
    ok(`${name}: ${role} of the casino sees its free credit`, near(got, given), `got ${got}, want ${given}`);
  }
  const days = (await call("GET", ROUTES[0][1](casino))).json.rows;
  ok(`Daily Report: ${role} of the casino sees its bank balance`, days.some((d) => d.bank_balance), "every day is 0");
  const list = (await call("GET", ROUTES.at(-1)[1](casino))).json.lists[0];
  ok(`lead lookup: ${role} of the casino gets its prefix`, list?.prefix === "ZZ", JSON.stringify(list));
}

// The outside leader, had they run it from the 5th to the 10th of that month.
const [first, last] = [`${from.slice(0, 8)}05`, `${from.slice(0, 8)}10`];
await q(
  `insert into company_leaders (company_entity_id, leader_entity_id, valid_from, valid_to)
   select $1, entity_id, $3::timestamp at time zone 'Asia/Kuala_Lumpur', ($4::date + 1)::timestamp at time zone 'Asia/Kuala_Lumpur'
     from users where user_id = $2`,
  [casino, outside.leader, first, last],
);
const then = await one(
  `select coalesce(sum(t.amount), 0)::float8 given from transactions t
    where ${FREE_CREDIT} and t.entity_id = $1 and ${DAY} between $2 and $3`,
  [casino, first, last],
);
const before = await caller(outside.leader);
for (const [name, path] of MONEY.slice(0, 4)) {
  const got = (await before("GET", path(casino))).json?.summary?.free_credit;
  ok(`${name}: a past leader sees free credit from their days only`, near(got, then.given) && then.given > 0 && then.given < given, `got ${got}, want ${then.given}, whole month ${given}`);
}
const theirs = (await before("GET", ROUTES[0][1](casino))).json.rows;
const full = (await (await caller(inside.admin))("GET", ROUTES[0][1](casino))).json.rows;
const dayOf = (r) => String(r.day).slice(0, 10);
ok(
  "Daily Report: a past leader gets rows for their days only",
  theirs.length > 0 && theirs.every((r) => full.some((f) => dayOf(f) === dayOf(r))) && theirs.length <= 6,
  theirs.map(dayOf).join(),
);
ok(
  "Daily Report: with those days' closing balance",
  theirs.length > 0 && theirs.every((r) => near(r.bank_balance, full.find((f) => dayOf(f) === dayOf(r))?.bank_balance)),
  JSON.stringify(theirs.map((r) => [dayOf(r), r.bank_balance])),
);
await finish();
