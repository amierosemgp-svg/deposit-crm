/**
 * Narrow screens, where the sidebar is not docked: the top bar opens it as a drawer, and keeps its own controls in reach.
 *
 *   menu.mjs <casino id, for an admin who can see it> <a CS of that casino>
 */
import { admin, BASE, finish, ok, one, openBrowser } from "./lib.mjs";

const { browser, page, errors, until } = await openBrowser({ userId: await admin(Number(process.argv[2])), width: 375, height: 740 });
const button = page.getByRole("button", { name: "Open menu" });
const drawer = page.getByRole("dialog");
const sidebar = page.locator("aside");
/** Every button, picker and field in the top bar that is cut off, covered or has the wrong cursor. */
const outOfReach = (p) =>
  p.locator("header").evaluate((bar) =>
    [...bar.querySelectorAll("button, [role=combobox], input:not([aria-hidden])")]
      .filter((e) => e.checkVisibility())
      .filter((e) => {
        const r = e.getBoundingClientRect();
        const top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
        const cursor = e.tagName === "INPUT" || getComputedStyle(e).cursor === "pointer";
        return r.left < 0 || r.right > innerWidth || r.width < 32 || !e.contains(top) || !cursor;
      })
      .map((e) => e.ariaLabel || e.textContent),
  );
const TOP_BAR = ["Open menu", "Keyboard shortcuts", "Emergency kill switch", /^Switch to (light|dark) theme$/, "Notifications", /^Account: /];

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
  const bar = page.locator("header");
  await until(() => bar.getByRole("combobox").last().isVisible());
  const shown = await Promise.all([
    ...TOP_BAR.map((name) => bar.getByRole("button", { name }).isVisible()),
    bar.getByRole("textbox", { name: "Search players" }).isVisible(),
    bar.getByRole("combobox").last().isVisible(),
  ]);
  ok(`${width}px: the top bar has all its controls`, shown.every(Boolean), JSON.stringify(shown));
  const bad = await outOfReach(page);
  ok(`${width}px: each one is on screen and clickable`, !bad.length, bad.join(", "));
}

await page.setViewportSize({ width: 375, height: 740 });
await button.click();
await drawer.getByRole("link", { name: "Players", exact: true }).click();
ok("a link goes to its page", await until(async () => new URL(page.url()).pathname === "/players"));
ok("and closes the menu", await until(async () => (await drawer.count()) === 0));
await button.click();
await drawer.getByRole("link", { name: "Players", exact: true }).click();
ok("so does the page you are on", await until(async () => (await drawer.count()) === 0));
for (const [tab, help] of [["Players", "Entry: Name"], ["Archived", "Members taken out of play"]]) {
  await page.getByRole("button", { name: tab, exact: true }).click();
  const box = await page.getByText(help).boundingBox();
  ok(`375px: the ${tab} help text has the full width`, box?.x === 0 && box.width === 375, JSON.stringify(box));
}

// On a phone the search box is small until used, and its results take the screen's width.
const search = page.getByRole("textbox", { name: "Search players" });
// The sheet takes the focus just after a tab opens; typing before that would lose it.
await until(() => page.evaluate(() => document.activeElement?.matches("main div")));
await search.fill("a");
const results = page.locator("header li button");
ok("375px: searching lists players", await until(() => results.first().isVisible()));
const field = await search.boundingBox();
const result = await results.first().boundingBox();
ok("375px: with room to type and to read them", field.width > 180 && result.x >= 0 && result.width > 340 && result.x + result.width <= 375, JSON.stringify([field, result]));
await search.fill("");
await page.keyboard.press("Escape");

await page.locator("header").getByRole("combobox").last().click();
ok("375px: the casino picker opens", await until(() => page.getByRole("option").first().isVisible()));
ok("375px: its options show a pointer", (await page.getByRole("option").first().evaluate((e) => getComputedStyle(e).cursor)) === "pointer");
await page.keyboard.press("Escape");
await until(async () => (await page.getByRole("option").count()) === 0);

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
  for (const width of [375, 768, 1023]) {
    for (const theme of ["light", "dark"]) {
      await page.setViewportSize({ width, height: 740 });
      await page.evaluate((d) => document.documentElement.classList.toggle("dark", d), theme === "dark");
      if (await drawer.count()) await page.keyboard.press("Escape");
      await until(async () => (await drawer.count()) === 0);
      await page.waitForTimeout(400);
      await page.screenshot({ path: `${process.env.E2E_SHOTS}/topbar-${width}-${theme}.png` });
    }
  }
  await button.click();
  for (const [name, width, dark] of [["375-light", 375, false], ["375-dark", 375, true], ["768-dark", 768, true]]) {
    await page.setViewportSize({ width, height: 740 });
    await page.evaluate((d) => document.documentElement.classList.toggle("dark", d), dark);
    await page.waitForTimeout(400);
    await page.screenshot({ path: `${process.env.E2E_SHOTS}/menu-${name}.png` });
  }
}
ok("no page errors", !errors.length, errors[0]);
await browser.close();

// CS stop their casino from a phone too. Opened and cancelled, never confirmed.
const { username } = await one("select username from users where user_id = $1", [Number(process.argv[3])]);
const desk = await openBrowser({ width: 375, height: 740 });
await desk.page.goto(`${BASE}/login`);
await desk.page.locator("input").first().fill(username);
await desk.page.locator("input[type=password]").fill(process.env.E2E_CS_PASSWORD);
await desk.page.keyboard.press("Enter");
await desk.page.waitForURL((u) => !u.pathname.includes("login"), { timeout: 20000 });
const kill = desk.page.getByRole("button", { name: "Emergency kill switch" });
ok("CS, 375px: the kill switch shows", await desk.until(() => kill.isVisible()));
const badForCs = await outOfReach(desk.page);
ok("CS, 375px: every control is on screen and clickable", !badForCs.length, badForCs.join(", "));
await kill.click();
const panel = desk.page.getByRole("dialog").or(desk.page.getByRole("alertdialog")).filter({ hasText: /kill switch/i });
ok("CS, 375px: and opens its panel", await desk.until(() => panel.isVisible()));
const stop = await panel.getByRole("button", { name: /^stop$/i }).boundingBox();
ok("CS, 375px: with Stop on screen", !!stop && stop.x >= 0 && stop.x + stop.width <= 375 && stop.y + stop.height <= 740, JSON.stringify(stop));
await desk.page.keyboard.press("Escape");
ok("CS: no page errors", !desk.errors.length, desk.errors[0]);
await desk.browser.close();

await finish();
