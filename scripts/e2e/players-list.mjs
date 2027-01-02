/**
 * The member roster: opens at the top, pages past the second page, and so does a search.
 *
 *   players-list.mjs <casino id, for an admin who can see it>
 */
import { admin, BASE, finish, ok, one, openBrowser } from "./lib.mjs";

const { browser, page, errors, until } = await openBrowser({ userId: await admin(Number(process.argv[2])), width: 1700, height: 900 });
const counts = async () => {
  const text = await page.getByText(/showing [\d,]+ of [\d,]+/).first().innerText().catch(() => "");
  const [, shown, total] = text.replaceAll(",", "").match(/showing (\d+) of (\d+)/) ?? [];
  return { shown: Number(shown ?? 0), total: Number(total ?? 0) };
};
const box = page.locator("[data-sheet-grid] > div").first();

await page.goto(`${BASE}/players`);
await until(async () => (await counts()).shown > 0, 20000);
await page.waitForTimeout(1500);
ok("opens with one page", (await counts()).shown === 100, JSON.stringify(await counts()));
ok("opens at the top", (await box.evaluate((e) => e.scrollTop)) === 0);

async function pageDown(times) {
  await box.hover();
  for (let i = 0; i < times; i++) {
    const before = (await counts()).shown;
    if (before === (await counts()).total) return;
    await page.mouse.wheel(0, 40000);
    await until(async () => (await counts()).shown > before, 6000);
  }
}
await pageDown(4);
ok("keeps loading past the second page", (await counts()).shown === 500, JSON.stringify(await counts()));
await box.evaluate((e) => { e.scrollTop = 0; });
await page.waitForTimeout(500);
const first = await box.evaluate((e) => e.querySelector("tbody tr")?.innerText.trim().split(/\s/)[0]);
ok("row 1 is still there", first === "1", first);

// A code prefix that fills two to eight pages, so the end is reachable.
const { prefix, n } = await one(`
  select lower(left(username, 3)) prefix, count(*)::int n from players
   where status <> 'archived' and username ~ '^[A-Za-z]{2}[0-9]'
   group by 1 having count(*) between 150 and 600 order by 2 limit 1`);
const all = (await counts()).total;
await page.locator("[data-page-search]").first().fill(prefix);
await until(async () => { const c = await counts(); return c.total > 0 && c.total < all; }, 15000);
await pageDown(12);
const end = await counts();
ok(`search "${prefix}" loads to the end`, end.shown === end.total && end.total >= Math.min(n, 150), JSON.stringify(end));
ok("no page errors", !errors.length, errors[0]);
await browser.close();
await finish();
