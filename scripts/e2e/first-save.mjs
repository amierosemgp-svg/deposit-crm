/** A member code the page has never met saves once, the first time, and says so while it waits. */
import { admin, BASE, finish, memberOf, ok, one, openBrowser } from "./lib.mjs";

const company = Number(process.argv[2]);
const m = await memberOf(company);
const { browser, page, errors, until, toast } = await openBrowser({ userId: await admin(company) });
// Hold the lookups back, so the save always gets there before the typeahead.
await page.route(/players\?.*(q|code)=/, async (route) => {
  await new Promise((done) => setTimeout(done, route.request().url().includes("code=") ? 1500 : 6000));
  await route.continue().catch(() => {});
});
await page.goto(`${BASE}/transactions`);
await page.waitForLoadState("networkidle", { timeout: 20000 }).catch(() => {});
await page.waitForTimeout(1200);

const { max } = await one("select coalesce(max(deposit_id), 0)::int max from deposits");
const cols = await page.evaluate(() =>
  [...document.querySelectorAll("[data-sheet-grid] thead tr:nth-child(2) th")].map((x) => x.textContent.replace(/[*▾\s]+$/, "").trim().toLowerCase()),
);
const draft = page.locator("[data-sheet-grid] .overflow-auto").last().locator("tbody tr").first();
for (const [name, value] of [["product", m.games[0]], ["amount", "1.23"], ["bank", m.bank.label], ["mode", "manual"]]) {
  await draft.locator("td").nth(cols.indexOf(name)).click();
  await page.keyboard.type(value);
  await page.waitForTimeout(400);
  await page.keyboard.press("Tab");
}
await draft.locator("td").nth(cols.indexOf("member code")).click();
await page.keyboard.type(m.code);
await page.keyboard.press("Meta+s");
ok("the button says Saving", await until(async () => (await page.getByRole("button", { name: /Saving/ }).count()) > 0, 1400));
const saved = async () => (await one("select count(*)::int n from deposits where deposit_id > $1 and player_id = $2", [max, m.id])).n;
await until(async () => (await saved()) > 0);
await page.waitForTimeout(1500);
ok("saved once, the first time", (await saved()) === 1, `${await saved()} saved · ${await toast()}`);
ok("no page errors", !errors.length, errors[0]);
await browser.close();
await finish();
