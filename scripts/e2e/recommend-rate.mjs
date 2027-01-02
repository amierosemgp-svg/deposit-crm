/**
 * The Recommend Bonus tab states the rate this casino pays, not a fixed one.
 *
 *   recommend-rate.mjs <casino id>
 *
 * Changes this casino's rate; leader-rate.mjs does too, so they run in the same lane.
 */
import { admin, BASE, caller, finish, ok, one, openBrowser, q } from "./lib.mjs";

const company = Number(process.argv[2]);
const userId = await admin(company);
const call = await caller(userId);
const member = await one(
  `select player_id id, username code from players p
    where company_entity_id = $1 and status = 'active'
      and (select count(*) from players x where lower(x.username) = lower(p.username)) = 1
    order by 1 desc limit 1`,
  [company],
);
const KEY = "referral_bonus_pct_by_company";
const setOwn = (pct) =>
  q(
    `insert into settings (key, value) values ($1, $2)
     on conflict (key) do update set value = excluded.value`,
    [KEY, JSON.stringify(pct === null ? {} : { [company]: pct })],
  );
const house = Number((await one("select value from settings where key = 'referral_bonus_pct'"))?.value ?? 30);
const rate = async () => (await call("GET", `/api/players/${member.id}/referral-bonuses`)).json?.rate;

await setOwn(null);
ok("no rate of its own: the house rate", (await rate()) === house, `got ${await rate()}, want ${house}`);

const own = house === 17.5 ? 12.5 : 17.5;
await setOwn(own);
ok("its own rate", (await rate()) === own, `got ${await rate()}, want ${own}`);

const { browser, page, errors, until } = await openBrowser({ userId, width: 1700, height: 900 });
await page.goto(`${BASE}/players`);
await page.locator("[data-page-search]").first().fill(member.code);
await page.locator("[data-sheet-grid] tbody").getByText(member.code, { exact: true }).first().click({ timeout: 20000 });
await page.getByTitle("Open the player's details").click();
await page.getByRole("button", { name: "Recommend Bonus" }).click();
const banner = page.getByText(/each downline.s first deposit/);
const want = `${own}% of each downline's first deposit, once per downline.`;
await until(async () => (await banner.innerText()) === want);
const got = await banner.innerText().catch(() => "no banner");
ok("the tab says so", got === want, got);
if (process.env.E2E_SHOTS) await page.screenshot({ path: `${process.env.E2E_SHOTS}/recommend-rate.png` });
ok("no page errors", !errors.length, errors[0]);
await browser.close();
await finish();
