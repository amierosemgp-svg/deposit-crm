/**
 * The menu on narrow screens, where the sidebar is not docked: the top bar opens it as a drawer.
 *
 *   menu.mjs <casino id, for an admin who can see it>
 */
import { admin, BASE, finish, ok, openBrowser } from "./lib.mjs";

const { browser, page, errors, until } = await openBrowser({ userId: await admin(Number(process.argv[2])), width: 375, height: 740 });
const button = page.getByRole("button", { name: "Open menu" });
const drawer = page.getByRole("dialog");
const sidebar = page.locator("aside");

await page.goto(`${BASE}/dashboard`);
for (const width of [375, 768, 1023]) {
  await page.setViewportSize({ width, height: 740 });
  ok(`${width}px: the menu button shows`, await until(() => button.isVisible()));
  const box = await button.boundingBox();
  ok(`${width}px: and is on screen`, !!box && box.x >= 0 && box.x + box.width <= width, JSON.stringify(box));
  await button.click();
  const last = drawer.getByRole("link").last();
  ok(`${width}px: it opens the menu`, await until(() => drawer.getByRole("link", { name: "Players", exact: true }).isVisible()));
  await last.scrollIntoViewIfNeeded();
  ok(`${width}px: the last page can be clicked`, await last.click({ trial: true, timeout: 3000 }).then(() => true, () => false));
  await page.keyboard.press("Escape");
  ok(`${width}px: Escape closes it`, await until(async () => (await drawer.count()) === 0));
}

await page.setViewportSize({ width: 375, height: 740 });
await button.click();
await drawer.getByRole("link", { name: "Players", exact: true }).click();
ok("a link goes to its page", await until(async () => new URL(page.url()).pathname === "/players"));
ok("and closes the menu", await until(async () => (await drawer.count()) === 0));
await button.click();
await drawer.getByRole("link", { name: "Players", exact: true }).click();
ok("so does the page you are on", await until(async () => (await drawer.count()) === 0));

await button.click();
await until(() => drawer.isVisible());
await page.setViewportSize({ width: 1280, height: 740 });
ok("widening the window closes it", await until(async () => (await drawer.count()) === 0));
ok("1280px: the sidebar is docked, with no drawer button", (await sidebar.isVisible()) && !(await button.isVisible()));
await page.getByRole("button", { name: "Collapse sidebar" }).click();
ok("1280px: it still collapses", await until(async () => (await sidebar.boundingBox()).width === 64));
await page.setViewportSize({ width: 375, height: 740 });
await button.click();
ok("collapsed on desktop, the drawer still has labels", await until(() => drawer.getByText("Players", { exact: true }).isVisible()));
// Visible is not enough: the drawer fades in, and must end up solid and over the page.
ok("the drawer covers the page", await until(() => drawer.evaluate((e) => {
  const r = e.getBoundingClientRect();
  return getComputedStyle(e).opacity === "1" && r.left === 0 && r.height === innerHeight && e.contains(document.elementFromPoint(r.width / 2, innerHeight / 2));
})));
if (process.env.E2E_SHOTS) {
  for (const [name, width, dark] of [["375-light", 375, false], ["375-dark", 375, true], ["768-dark", 768, true]]) {
    await page.setViewportSize({ width, height: 740 });
    await page.evaluate((d) => document.documentElement.classList.toggle("dark", d), dark);
    await page.waitForTimeout(400);
    await page.screenshot({ path: `${process.env.E2E_SHOTS}/menu-${name}.png` });
  }
}
ok("no page errors", !errors.length, errors[0]);
await browser.close();
await finish();
