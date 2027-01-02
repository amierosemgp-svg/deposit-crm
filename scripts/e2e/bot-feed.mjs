/**
 * The bot's live feed shows a reader only the casinos they may see, and so does
 * everywhere else the same events are read: the system log, the agent's own
 * read and the support API. An event with no casino is shown to no one signed in.
 */
import { createHash } from "node:crypto";
import { caller, finish, ok, one } from "./lib.mjs";

const sha = (s) => createHash("sha256").update(s).digest("hex");
const TAG = "e2e.feed";

// Two casinos of one group run by different companies, the first with a CS
// desk, and one casino of the other group.
const pair = await one(
  `with recursive tree as (
     select entity_id, entity_id root from entities where entity_type = 'main_company'
     union all select e.entity_id, tree.root from entities e join tree on e.parent_entity_id = tree.entity_id),
   casino as (
     select tree.root, c.company_entity_id id, c.leader_entity_id leader
       from company_leaders c join tree on tree.entity_id = c.company_entity_id where c.valid_to is null)
   select a.root, a.id mine, a.leader, b.id sibling
     from casino a join casino b on b.root = a.root and b.leader <> a.leader
    where exists (select 1 from users u join entities e using (entity_id)
                   where e.parent_entity_id = a.id and u.role = 'cs_agent' and u.status = 'active')
      and exists (select 1 from users u where u.entity_id = a.leader and u.role = 'company_leader' and u.status = 'active'
                   and not exists (select 1 from leader_memberships m where m.user_id = u.user_id))
      and not exists (select 1 from casino x join casino y on y.leader = x.leader where x.id = a.id and y.id = b.id)
    order by a.id, b.id limit 1`,
);
const other = await one(
  `with recursive tree as (
     select entity_id, entity_id root from entities where entity_type = 'main_company'
     union all select e.entity_id, tree.root from entities e join tree on e.parent_entity_id = tree.entity_id)
   select tree.root, min(e.entity_id) id from tree join entities e using (entity_id)
    where e.entity_type = 'company' and tree.root <> $1 group by 1 order by 1 limit 1`,
  [pair.root],
);
const user = async (role, entity) =>
  (await one("select min(user_id) id from users where role = $1 and status = 'active' and entity_id = $2", [role, entity])).id;
const desk = (
  await one(
    `select min(u.user_id) id from users u join entities e using (entity_id)
      where e.parent_entity_id = $1 and u.role = 'cs_agent' and u.status = 'active'`,
    [pair.mine],
  )
).id;

const key = async (name, casino, scope = "bot") => {
  const raw = `e2e_feed_${name}`;
  await one("insert into api_keys (key_hash, label, company_entity_id, scope) values ($1, $2, $3, $4) returning key_id", [sha(raw), raw, casino, scope]);
  return caller(null, { "x-api-key": raw });
};

// The agent posts through its own API, one key per casino and the same bot id
// on all of them, as the real one does.
const bots = {
  mine: await key("mine", pair.mine),
  sibling: await key("sibling", pair.sibling),
  other: await key("other", other.id),
  none: await key("none", null),
};
for (const [name, post] of Object.entries(bots)) {
  const one = await post("POST", "/api/bot/events", { bot_id: TAG, level: "warn", event: TAG, message: name });
  const batch = await post("POST", "/api/bot/events", { bot_id: TAG, events: [{ level: "warn", event: TAG, message: name }] });
  ok(`${name}: the agent posts one event and a batch`, one.status === 201 && batch.status === 201, `${one.status} ${batch.status}`);
}

const ALL = ["mine", "none", "other", "sibling"];
/** Whose events came back, and both of each. */
const shows = (name, rows, want) => {
  const got = (rows ?? []).map((r) => r.message ?? r.summary).sort();
  const wanted = want.flatMap((w) => [w, w]).sort();
  ok(name, JSON.stringify(got) === JSON.stringify(wanted), `wanted ${wanted}; got ${got}`);
};

const readers = [
  ["admin", await user("super_admin", pair.root), ["mine", "sibling"]],
  ["admin of the other group", await user("super_admin", other.root), ["other"]],
  ["leader", await user("company_leader", pair.leader), ["mine"]],
  ["CS", desk, ["mine"]],
];
for (const [name, id, want] of readers) {
  const call = await caller(id);
  shows(`${name}: the live feed`, (await call("GET", `/api/bot-events?bot_id=${TAG}`)).json?.events, want);
  shows(`${name}: the live feed, tailed`, (await call("GET", `/api/bot-events?bot_id=${TAG}&since_id=1`)).json?.events, want);
  const log = await call("GET", `/api/system-log?source=agent&q=${TAG}`);
  if (name === "CS") {
    ok("CS: no system log", log.status === 403, `${log.status}`);
    continue;
  }
  shows(`${name}: the system log`, log.json?.entries, want);
  ok(`${name}: the system log counts the same`, log.json?.total === want.length * 2, `${log.json?.total}`);
}

for (const [name, want] of [["mine", ["mine"]], ["other", ["other"]], ["none", ALL]]) {
  const { json } = await bots[name]("GET", `/api/bot/events?bot_id=${TAG}`);
  shows(`the agent's read, key of ${name}`, json?.events, want);
}

for (const [name, casino, want] of [["mine", pair.mine, ["mine"]], ["none", null, ALL]]) {
  const support = await key(`support_${name}`, casino, "support_read");
  const { json } = await support("GET", "/api/support/bots");
  shows(`support API, key of ${name}`, json?.recent_problems?.filter((e) => e.event === TAG), want);
}
await finish();
