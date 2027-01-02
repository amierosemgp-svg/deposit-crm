/**
 * A super admin works inside their own main company: refused on the other
 * group's casinos, keys, plans, lists, people and money, and still able to do
 * all of it on their own. Run both ways round, one admin against the other.
 *
 * Runs after every other test: it throws the "all casinos" kill switch, which
 * signs out a whole group.
 */
import { createHash } from "node:crypto";
import { caller, finish, ok, one, q } from "./lib.mjs";

const NOW = new Date().toISOString();
const DAY = NOW.slice(0, 10);
const sha = (s) => createHash("sha256").update(s).digest("hex");
const TREE = `with recursive tree as (
  select entity_id from entities where entity_id = $1
  union select e.entity_id from entities e join tree on e.parent_entity_id = tree.entity_id)`;

/** One main company: its admin, a casino and leader of its own, and one of everything to aim at. */
async function group(root) {
  const first = async (what, where) => (await one(`${TREE} select min(${what}) id from tree join ${where}`, [root])).id;
  const g = {
    root,
    admin: await first("user_id", "users using (entity_id) where role = 'super_admin' and status = 'active'"),
    cs: await first("user_id", "users using (entity_id) where role = 'cs_agent' and status = 'active'"),
    casino: await first("entity_id", "entities using (entity_id) where entity_type = 'company'"),
    leader: await first("entity_id", "entities using (entity_id) where entity_type = 'leader'"),
    rawKey: `e2e_key_${root}`,
  };
  const insert = async (table, row) => {
    const cols = Object.keys(row);
    return one(`insert into ${table} (${cols}) values (${cols.map((_, i) => `$${i + 1}`)}) returning *`, Object.values(row));
  };
  g.key = (await insert("api_keys", { key_hash: sha(g.rawKey), label: `E2E ${root}`, company_entity_id: g.casino })).key_id;
  g.plan = (await insert("bonus_plans", { name: `E2E plan ${root}`, type: "welcome", percentage: 10, company_entity_id: g.casino })).plan_id;
  const expense = { expense_date: DAY, category: "other", amount: 10, recorded_by_user_id: g.admin };
  g.expense = (await insert("expenses", { ...expense, description: `E2E ${root}`, company_entity_id: g.casino })).expense_id;
  g.loose = (await insert("expenses", { ...expense, description: `E2E no casino ${root}` })).expense_id;
  const claim = { entity_id: g.casino, claimed_by_user_id: g.admin, amount: 10, occurred_at: NOW, recorded_by_user_id: g.admin };
  g.claim = (await insert("claims", { ...claim, reason: `E2E ${root}` })).claim_id;
  g.list = (await insert("lead_lists", { owner_leader_entity_id: g.leader, name: `E2E ${root}`, prefix: `E${root}` })).list_id;
  g.person = (await insert("people", { full_name: `E2E ${root}`, contact_number: `e2e-admin-${root}` })).person_id;
  await insert("list_leads", { list_id: g.list, person_id: g.person, lead_code: `E${root}1`, seq: 1000 });
  g.dist = (await insert("list_distributions", { list_id: g.list, to_entity_id: g.casino, prefix: `EZ${root}X` })).dist_id;
  g.device = (await insert("user_devices", { user_id: g.cs, fingerprint: `e2e-${root}`, status: "pending" })).device_id;
  g.call = await caller(g.admin);
  return g;
}

const roots = (await q("select entity_id id from entities where entity_type = 'main_company' order by 1")).map((r) => r.id);
if (roots.length !== 2) throw Error("This needs a copy with two main companies");
const groups = [await group(roots[0]), await group(roots[1])];
const shared = { raw: "e2e_key_shared" };
shared.key = (await one("insert into api_keys (key_hash, label) values ($1, 'E2E no casino') returning key_id", [sha(shared.raw)])).key_id;

const refused = (name, r) => ok(name, [400, 403, 404].includes(r.status), `${r.status} ${JSON.stringify(r.json)?.slice(0, 200)}`);
const worked = (name, r) => ok(name, r.status === 200 || r.status === 201, `${r.status} ${JSON.stringify(r.json)?.slice(0, 200)}`);

for (const [me, them] of [groups, [...groups].reverse()]) {
  const { call } = me;
  const as = `admin of ${me.root}`;
  const expense = (company_entity_id) => ({ expense_date: DAY, category: "other", description: "E2E new", amount: 5, company_entity_id });
  const claim = (entity_id) => ({ entity_id, claimed_by_user_id: me.admin, amount: 5, occurred_at: NOW, reason: "E2E new" });
  const plan = (company_entity_id) => ({ name: `E2E new ${me.root}`, type: "welcome", percentage: 5, company_entity_id });
  const limits = (company_id) => ({ company_id, view_hours: 48, edit_hours: 24 });
  const list = (owner_leader_entity_id) => ({ owner_leader_entity_id, name: "E2E new", prefix: "EN" });

  // --- lists show their own, and what is shared ---
  const sees = async (name, path, rows, mine, theirs, common) => {
    const ids = rows((await call("GET", path)).json);
    ok(`${as}: ${name} has their own`, ids.includes(mine), "missing");
    ok(`${as}: ${name} leaves out the other group's`, !ids.includes(theirs), "the other group's row is in it");
    if (common) ok(`${as}: ${name} keeps the shared one`, ids.includes(common), "missing");
  };
  const sharedPlan = (await one("select min(plan_id) id from bonus_plans where company_entity_id is null")).id;
  await sees("key list", "/api/api-keys", (j) => j.apiKeys.map((k) => k.key_id), me.key, them.key, shared.key);
  await sees("bonus plans", "/api/bonus-plans", (j) => j.bonusPlans.map((p) => p.plan_id), me.plan, them.plan, sharedPlan);
  await sees("lead lists", "/api/lead-lists", (j) => j.lead_lists.map((l) => l.list_id), me.list, them.list);
  await sees("leads", "/api/leads", (j) => j.leads.map((l) => l.list_id), me.list, them.list);
  await sees("devices", "/api/devices", (j) => j.devices.map((d) => d.device_id), me.device, them.device);
  await sees("kill switch casinos", "/api/kill-switch", (j) => j.casinos.map((c) => c.id), me.casino, them.casino);
  const spent = (j) => j.expenses.map((e) => e.expense_id);
  await sees("expenses in state", "/api/state", spent, me.expense, them.expense);
  await sees("expenses with no casino in state", "/api/state", spent, me.loose, them.loose);
  await sees("claims in state", "/api/state", (j) => j.claims.map((c) => c.claim_id), me.claim, them.claim);

  // --- the other group's ---
  const no = async (name, ...req) => refused(`${as}: no ${name}`, await call(...req));
  await no("key for their casino", "POST", "/api/api-keys", { label: "E2E new", company_entity_id: them.casino });
  await no("key with no casino", "POST", "/api/api-keys", { label: "E2E new" });
  await no("support key with no casino", "POST", "/api/api-keys", { label: "E2E new", scope: "support_read", company_entity_id: null });
  await no("widening a key to no casino", "PATCH", `/api/api-keys/${me.key}`, { company_entity_id: null });
  await no("moving a key to their casino", "PATCH", `/api/api-keys/${me.key}`, { company_entity_id: them.casino });
  await no("taking their key", "PATCH", `/api/api-keys/${them.key}`, { company_entity_id: me.casino });
  await no("revoking their key", "PATCH", `/api/api-keys/${them.key}`, { status: "inactive" });
  await no("deleting their key", "DELETE", `/api/api-keys/${them.key}`);
  await no("CS limits on their casino", "PUT", "/api/settings/cs-limits", limits(them.casino));
  await no("expense on their casino", "POST", "/api/expenses", expense(them.casino));
  await no("edit of their expense", "PATCH", `/api/expenses/${them.expense}`, { amount: 99 });
  await no("moving an expense to their casino", "PATCH", `/api/expenses/${me.expense}`, { company_entity_id: them.casino });
  await no("edit of their expense with no casino", "PATCH", `/api/expenses/${them.loose}`, { amount: 99 });
  await no("delete of their expense", "DELETE", `/api/expenses/${them.expense}`);
  await no("delete of their expense with no casino", "DELETE", `/api/expenses/${them.loose}`);
  await no("claim on their casino", "POST", "/api/claims", claim(them.casino));
  await no("edit of their claim", "PATCH", `/api/claims/${them.claim}`, { amount: 99 });
  await no("moving a claim to their casino", "PATCH", `/api/claims/${me.claim}`, { entity_id: them.casino });
  await no("delete of their claim", "DELETE", `/api/claims/${them.claim}`);
  await no("bonus plan on their casino", "POST", "/api/bonus-plans", plan(them.casino));
  await no("edit of their bonus plan", "PATCH", `/api/bonus-plans/${them.plan}`, { percentage: 99 });
  await no("moving a bonus plan to their casino", "PATCH", `/api/bonus-plans/${me.plan}`, { company_entity_id: them.casino });
  await no("delete of their bonus plan", "DELETE", `/api/bonus-plans/${them.plan}`);
  await no("lead list for their leader", "POST", "/api/lead-lists", list(them.leader));
  await no("reading their lead list", "GET", `/api/lead-lists/${them.list}`);
  await no("lead in their list", "POST", `/api/lead-lists/${them.list}/leads`, { full_name: "E2E" });
  await no("leads in bulk in their list", "POST", `/api/lead-lists/${them.list}/leads/bulk`, { rows: [{ full_name: "E2E" }] });
  await no("sharing their list", "POST", `/api/lead-lists/${them.list}/distribute`, { to_entity_id: me.casino, prefix: "EX" });
  await no("sharing a list with their casino", "POST", `/api/lead-lists/${me.list}/distribute`, { to_entity_id: them.casino, prefix: "EX" });
  await no("sharing a list with their leader", "POST", `/api/lead-lists/${me.list}/distribute`, { to_entity_id: them.leader, prefix: "EX" });
  await no("converting a lead at their casino", "POST", `/api/lead-lists/${them.list}/convert`, { dist_id: them.dist, person_id: them.person });
  await no("approving their staff's device", "PATCH", `/api/devices/${them.device}`, { status: "approved" });
  await no("removing their staff's device", "DELETE", `/api/devices/${them.device}`);
  await no("kill switch on their casino", "POST", "/api/kill-switch", { action: "activate", scope: [them.casino] });

  // Nothing of theirs moved, whatever the answers said.
  const left = await one(
    `select (select count(*) from api_keys where key_id = $1 and company_entity_id = $2 and status = 'active')
          + (select count(*) from expenses where expense_id in ($3, $4) and amount = 10)
          + (select count(*) from claims where claim_id = $5 and amount = 10)
          + (select count(*) from bonus_plans where plan_id = $6 and percentage = 10)
          + (select count(*) from user_devices where device_id = $7 and status = 'pending') as n`,
    [them.key, them.casino, them.expense, them.loose, them.claim, them.plan, them.device],
  );
  ok(`${as}: the other group's rows are as they were`, Number(left.n) === 6, `${left.n} of 6`);

  // --- their own, all of it ---
  const yes = async (name, ...req) => {
    const r = await call(...req);
    worked(`${as}: may ${name}`, r);
    return r.json;
  };
  const key = (await yes("create a key for their casino", "POST", "/api/api-keys", { label: "E2E new", company_entity_id: me.casino }))?.apiKey?.key_id;
  await yes("revoke a key", "PATCH", `/api/api-keys/${key}`, { status: "inactive" });
  await yes("delete a key", "DELETE", `/api/api-keys/${key}`);
  await yes("rename the key with no casino", "PATCH", `/api/api-keys/${shared.key}`, { label: "E2E no casino" });
  await yes("set CS limits", "PUT", "/api/settings/cs-limits", limits(me.casino));
  const spend = (await yes("record an expense", "POST", "/api/expenses", expense(me.casino)))?.expense?.expense_id;
  await yes("edit an expense", "PATCH", `/api/expenses/${spend}`, { amount: 6 });
  await yes("delete an expense", "DELETE", `/api/expenses/${spend}`);
  const loose = (await yes("record an expense with no casino", "POST", "/api/expenses", expense(null)))?.expense?.expense_id;
  await yes("edit an expense with no casino", "PATCH", `/api/expenses/${loose}`, { amount: 6 });
  await yes("delete an expense with no casino", "DELETE", `/api/expenses/${loose}`);
  const owed = (await yes("record a claim", "POST", "/api/claims", claim(me.casino)))?.claim?.claim_id;
  await yes("edit a claim", "PATCH", `/api/claims/${owed}`, { amount: 6 });
  await yes("delete a claim", "DELETE", `/api/claims/${owed}`);
  for (const [name, company] of [["a bonus plan", me.casino], ["a shared bonus plan", null]]) {
    const id = (await yes(`add ${name}`, "POST", "/api/bonus-plans", plan(company)))?.plan?.plan_id;
    await yes(`edit ${name}`, "PATCH", `/api/bonus-plans/${id}`, { percentage: 6 });
    await yes(`delete ${name}`, "DELETE", `/api/bonus-plans/${id}`);
  }
  const { value: cutoffs } = await one("select value from settings where key = 'rebate_cutoffs'");
  await yes("save the shared rebate cutoffs", "PUT", "/api/rebates/cutoffs", { company_entity_id: null, cutoffs });
  const bought = (await yes("add a lead list", "POST", "/api/lead-lists", list(me.leader)))?.lead_list?.list_id;
  const person = (await yes("add a lead", "POST", `/api/lead-lists/${bought}/leads`, { full_name: "E2E own" }))?.lead?.person_id;
  const dist = (await yes("share a list with their casino", "POST", `/api/lead-lists/${bought}/distribute`, { to_entity_id: me.casino, prefix: `EY${me.root}X` }))?.distribution?.dist_id;
  await yes("share a list with their leader", "POST", `/api/lead-lists/${bought}/distribute`, { to_entity_id: me.leader, prefix: "EY" });
  await yes("convert a lead", "POST", `/api/lead-lists/${bought}/convert`, { dist_id: dist, person_id: person });
  await yes("approve their staff's device", "PATCH", `/api/devices/${me.device}`, { status: "approved" });
  await q("update user_devices set status = 'pending' where device_id = $1", [me.device]);

  const RATES = "referral_bonus_pct_by_company";
  await q("insert into settings (key, value) values ($1, $2) on conflict (key) do update set value = excluded.value", [RATES, { [them.casino]: 20 }]);
  await refused(`${as}: no referral rate on their casino`, await call("PUT", "/api/settings/recommend-rate", { company_id: them.casino, pct: 99 }));
  await yes("save a referral rate", "PUT", "/api/settings/recommend-rate", { company_id: me.casino, pct: 15 });
  const rates = (await one("select value from settings where key = $1", [RATES])).value;
  ok(`${as}: saves their own referral rate and leaves the other group's`, rates[me.casino] === 15 && rates[them.casino] === 20, JSON.stringify(rates));

  const hired = `e2e${me.root}x${process.pid}`;
  await yes("add a leader", "POST", "/api/team/leader", { username: hired, email: `${hired}@example.test`, full_name: `E2E ${hired}`, password: "e2e-Passw0rd!", opening_cash: 0 });
  const under = await one("select e.parent_entity_id root from users u join entities e using (entity_id) where u.username = $1", [hired]);
  ok(`${as}: a new leader joins their own group`, under?.root === me.root, `landed under ${under?.root}`);
}

// --- a leader shares a list only inside what they run ---
const leader = await one(
  `select u.user_id id, u.entity_id own, c.company_entity_id casino,
          (select min(x.company_entity_id) from company_leaders x
            where x.valid_to is null and x.company_entity_id not in
              (select company_entity_id from company_leaders where leader_entity_id = u.entity_id and valid_to is null)) other
     from users u join company_leaders c on c.leader_entity_id = u.entity_id and c.valid_to is null
    where u.role = 'company_leader' and u.status = 'active'
      and not exists (select 1 from leader_memberships m where m.user_id = u.user_id)
    order by 1 limit 1`,
);
const lead = await caller(leader.id);
const { list_id: theirs } = await one("insert into lead_lists (owner_leader_entity_id, name, prefix) values ($1, 'E2E', 'EL') returning list_id", [leader.own]);
const share = (to_entity_id) => lead("POST", `/api/lead-lists/${theirs}/distribute`, { to_entity_id, prefix: "EL" });
refused("leader: no sharing a list with a casino they don't run", await share(leader.other));
worked("leader: may share it with one they run", await share(leader.casino));

// --- "All casinos" stops the group of whoever throws it ---
const [mine, other] = [groups[1], groups[0]];
const bot = async (key) => (await (await caller(null, { "x-api-key": key }))("GET", "/api/bot/events?limit=1")).status;
const session = async (g, who) => (await caller(g[who]))("GET", "/api/kill-switch");
const before = { mine: [await caller(mine.admin), await caller(mine.cs)], other: [await caller(other.admin), await caller(other.cs)] };
const signedIn = async (calls) => (await Promise.all(calls.map((c) => c("GET", "/api/kill-switch")))).map((r) => r.status).join();
ok("kill switch: bots run before it", (await bot(mine.rawKey)) === 200 && (await bot(other.rawKey)) === 200, "not running");
const all = (who, action) => who("POST", "/api/kill-switch", { action, scope: "all" });
worked("kill switch: an admin stops all their casinos", await all(before.mine[0], "activate"));
ok("kill switch: their bots are stopped", (await bot(mine.rawKey)) === 410, `${await bot(mine.rawKey)}`);
ok("kill switch: a key with no casino is stopped too", (await bot(shared.raw)) === 410, `${await bot(shared.raw)}`);
ok("kill switch: the other group's bots run on", (await bot(other.rawKey)) === 200, `${await bot(other.rawKey)}`);
ok("kill switch: their staff are signed out", (await signedIn(before.mine)) === "401,401", await signedIn(before.mine));
ok("kill switch: the other group's staff stay signed in", (await signedIn(before.other)) === "200,200", await signedIn(before.other));
await new Promise((r) => setTimeout(r, 1100)); // a token's age is in whole seconds
ok("kill switch: their screen says stopped", (await session(mine, "admin")).json.kill_switch?.active === true, "not active");
ok("kill switch: the other group's screen does not", (await session(other, "admin")).json.kill_switch?.active === false, "active");
await all(await caller(other.admin), "release");
ok("kill switch: the other admin cannot release it", (await bot(mine.rawKey)) === 410, `${await bot(mine.rawKey)}`);
worked("kill switch: their admin releases it", await all(await caller(mine.admin), "release"));
ok("kill switch: their bots run again", (await bot(mine.rawKey)) === 200 && (await bot(shared.raw)) === 200, "still stopped");

// CS keep the brake for the casinos they work.
const desk = await one("select parent_entity_id casino from entities join users using (entity_id) where user_id = $1", [mine.cs]);
const cs = await caller(mine.cs);
worked("kill switch: CS stop their own casino", await cs("POST", "/api/kill-switch", { action: "activate", scope: [desk.casino] }));
refused("kill switch: CS can't stop every casino", await (await caller(other.cs))("POST", "/api/kill-switch", { action: "activate", scope: "all" }));
await finish();
