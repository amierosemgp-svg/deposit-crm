/**
 * A leader sets the recommend rate of their own casinos, and only those. A
 * bonus not handed out yet follows the new rate; one already handed out stays.
 *
 *   leader-rate.mjs <casino id> <a CS of that casino>
 */
import { admin, BASE, caller, finish, leadersOf, ok, one, openBrowser, q } from "./lib.mjs";

const company = Number(process.argv[2]);
const csId = Number(process.argv[3]);
const { mine, theirs } = await leadersOf(company);
const as = {
  leader: await caller(mine.id),
  otherLeader: await caller(theirs.id),
  cs: await caller(csId),
  admin: await caller(await admin(company)),
};
const KEY = "referral_bonus_pct_by_company";
const PATH = "/api/settings/recommend-rate";
const rates = async () => (await one("select value from settings where key = $1", [KEY]))?.value ?? {};
const set = (who, pct, casino = company) => as[who]("PUT", PATH, { company_id: casino, pct });

// The other casino has a rate, this one has none. Both hold one pending bonus
// on a RM 50 first deposit; this one also holds one already handed out.
await q("insert into settings (key, value) values ($1, $2) on conflict (key) do update set value = excluded.value", [
  KEY,
  JSON.stringify({ [theirs.casino]: 25 }),
]);
await q("insert into settings (key, value) values ('referral_bonus_pct', '30') on conflict (key) do update set value = excluded.value");
const players = async (casino, n) =>
  q(
    `select player_id id from players p where company_entity_id = $1
      and not exists (select 1 from referral_bonuses b where b.downline_player_id = p.player_id) order by 1 limit $2`,
    [casino, n],
  );
const bonus = async (up, down, status) =>
  (
    await one(
      `insert into referral_bonuses (upline_player_id, downline_player_id, deposit_amount, bonus_percentage, bonus_amount, status)
       values ($1, $2, 50, 30, 15, $3) returning bonus_id id`,
      [up, down, status],
    )
  ).id;
const [up, d1, d2] = await players(company, 3);
const [farUp, farDown] = await players(theirs.casino, 2);
const pending = await bonus(up.id, d1.id, "pending");
const assigned = await bonus(up.id, d2.id, "assigned");
const far = await bonus(farUp.id, farDown.id, "pending");
const paid = async (id) => {
  const b = await one("select bonus_percentage::float8 pct, bonus_amount::float8 amount from referral_bonuses where bonus_id = $1", [id]);
  return `${b.pct}% = ${b.amount}`;
};

for (const who of ["cs", "otherLeader"]) {
  const r = await set(who, 10);
  ok(`${who} may not set it`, r.status === 403, `got ${r.status}`);
}
ok("refused: nothing changed", (await rates())[company] === undefined && (await paid(pending)) === "30% = 15");

const r = await set("leader", 20);
ok("the leader sets their casino's rate", r.status === 200 && (await rates())[company] === 20, `${r.status} ${JSON.stringify(await rates())}`);
ok("the other casino keeps its rate", (await rates())[theirs.casino] === 25, JSON.stringify(await rates()));
ok("a pending bonus follows", (await paid(pending)) === "20% = 10", await paid(pending));
ok("one already handed out stays", (await paid(assigned)) === "30% = 15", await paid(assigned));
ok("the other casino's bonus stays", (await paid(far)) === "30% = 15", await paid(far));

for (const bad of [0, -5, 101]) {
  const r = await set("leader", bad);
  ok(`refuses ${bad}%`, r.status === 400 && (await rates())[company] === 20, `got ${r.status}`);
}
const both = await Promise.all([set("leader", 12), set("otherLeader", 13, theirs.casino)]);
const after = await rates();
ok("two leaders saving at once keep both", both.every((x) => x.status === 200) && after[company] === 12 && after[theirs.casino] === 13, JSON.stringify(after));

await set("leader", null);
ok("cleared: back to the house rate", (await rates())[company] === undefined && (await paid(pending)) === "30% = 15", await paid(pending));
ok("an admin sets it too", (await set("admin", 22)).status === 200 && (await rates())[company] === 22);

const casino = (await one("select name from entities where entity_id = $1", [company])).name;
const far2 = (await one("select name from entities where entity_id = $1", [theirs.casino])).name;
const { browser, page, errors, until } = await openBrowser({ userId: mine.id, width: 1300, height: 900 });
await page.goto(`${BASE}/settings`);
await page.getByRole("button", { name: "Recommend Bonus" }).click({ timeout: 20000 });
const box = page.getByLabel(`${casino}: recommend bonus %`, { exact: true });
ok("the page shows the saved rate", await until(async () => (await box.inputValue()) === "22"));
ok("the page leaves out a casino that isn't theirs", (await page.getByLabel(`${far2}: recommend bonus %`, { exact: true }).count()) === 0);
await box.fill("15");
await box.press("Enter");
ok("the leader saves from the page", await until(async () => (await rates())[company] === 15), JSON.stringify(await rates()));
ok("no page errors", !errors.length, errors[0]);
if (process.env.E2E_SHOTS) await page.screenshot({ path: `${process.env.E2E_SHOTS}/leader-rate.png` });
await browser.close();

await q("delete from referral_bonuses where bonus_id = any($1)", [[pending, assigned, far]]);
await finish();
