/**
 * New players on the Daily and Sales reports: the casino asked for, and only
 * casinos the reader may see.
 *
 *   new-players.mjs <casino id>
 */
import { admin, caller, finish, ok, one, q } from "./lib.mjs";

const company = Number(process.argv[2]);
const FIRSTS = `
  with f as (
    select distinct on (player_id) player_id, company_entity_id casino,
           deposit_date as at, (deposit_date at time zone 'Asia/Kuala_Lumpur')::date as day
      from deposits
     where status <> 'failed' and player_id is not null
       and player_id in (select player_id from players)
     order by player_id, deposit_date)`;
// A finished month, so rows the other tests add today cannot move the count.
const { from, to } = await one(
  `${FIRSTS} select date_trunc('month', day)::date::text "from",
          (date_trunc('month', day) + interval '1 month - 1 day')::date::text "to"
     from f where casino = $1 and day < date_trunc('month', now())
    group by 1, 2 order by count(*) desc limit 1`,
  [company],
);
const counted = new Map(
  (await q(`${FIRSTS} select casino, count(*)::int n from f where day between $1 and $2 group by 1`, [from, to])).map((r) => [r.casino, r.n]),
);
const everyone = [...counted.values()].reduce((a, b) => a + b, 0);
const mine = counted.get(company);
ok("the month has other casinos' new players too", mine > 0 && everyone > mine, `${mine} of ${everyone}`);

const range = `from=${from}&to=${to}`;
const np = async (call, report, more = "") => (await call("GET", `/api/reports/${report}?${range}${more}`)).json?.summary?.np;
const REPORTS = [["Daily Report", "daily-report", ""], ["Sales Report", "sales-report", ""], ["Sales Report by day", "sales-report", "&group=day"]];

const asAdmin = await caller(await admin(company));
for (const [name, path, more] of REPORTS) {
  const got = await np(asAdmin, path, `&company=${company}${more}`);
  ok(`${name}: one casino's new players`, got === mine, `got ${got}, want ${mine}`);
}

// A leader, with nothing picked: their casinos, each from the day they took it over.
const leader = await one(
  `${FIRSTS}
   select u.user_id id, count(*)::int n
     from users u join company_leaders c on c.leader_entity_id = u.entity_id
     join f on f.casino = c.company_entity_id and f.at >= c.valid_from and (c.valid_to is null or f.at < c.valid_to)
    where u.role = 'company_leader' and u.status = 'active' and f.day between $1 and $2
      and not exists (select 1 from leader_memberships m where m.user_id = u.user_id and m.leader_entity_id <> u.entity_id)
    group by 1 having count(*) < $3 order by 2 desc limit 1`,
  [from, to, everyone],
);
const theirs = leader.n;
const asLeader = await caller(leader.id);
for (const [name, path, more] of REPORTS) {
  const got = await np(asLeader, path, more);
  ok(`${name}: a leader sees only their casinos`, got === theirs && theirs < everyone, `got ${got}, want ${theirs}, all casinos ${everyone}`);
}
await finish();
