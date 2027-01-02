/**
 * Shared setup for the browser and API tests. See README.md.
 *
 * Everything here writes, so it only ever talks to a throwaway database on
 * this machine: run.mjs makes it, and the check below refuses anything else.
 */
import { createRequire } from "node:module";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { SignJWT } from "jose";
import pg from "pg";

const { E2E_DATABASE_URL, E2E_SECRET, E2E_BASE } = process.env;
if (!E2E_DATABASE_URL || !E2E_SECRET || !E2E_BASE) throw Error("Start this through scripts/e2e/run.mjs");
const target = new URL(E2E_DATABASE_URL);
if (target.hostname !== "localhost" || !/^\/crm_e2e_/.test(target.pathname)) {
  throw Error("These tests write: they only run on a local crm_e2e_* database");
}

export const BASE = E2E_BASE;
export const db = new pg.Pool({ connectionString: E2E_DATABASE_URL, max: 3 });
export const q = async (text, args) => (await db.query(text, args)).rows;
export const one = async (text, args) => (await q(text, args))[0];

let failed = 0;
export function ok(name, pass, detail = "") {
  if (!pass) failed++;
  console.log(pass ? "ok  " : "FAIL", name, pass ? "" : detail);
}
export async function finish() {
  await db.end();
  console.log(failed ? `${failed} FAILED` : "all ok");
  process.exit(failed ? 1 : 0);
}

/** A signed-in cookie. Not for CS in a browser: their page checks for a real sign-in. */
export async function cookieFor(userId) {
  const user = await one("select user_id, username, full_name, role, entity_id from users where user_id = $1", [userId]);
  return new SignJWT(user)
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime("2h")
    .sign(new TextEncoder().encode(E2E_SECRET));
}
/** A super admin who can see this casino: each only reaches the group they belong to. */
export const admin = async (company) =>
  (
    await one(
      `with recursive up as (
         select entity_id, parent_entity_id from entities where entity_id = $1
         union all
         select e.entity_id, e.parent_entity_id from entities e join up on e.entity_id = up.parent_entity_id)
       select u.user_id id from users u join up using (entity_id)
        where u.role = 'super_admin' and u.status = 'active' order by 1 limit 1`,
      [company],
    )
  ).id;

/** A leader of this casino, and a leader who shares none of their casinos. Each with one casino they hold. */
export async function leadersOf(company) {
  // Everyone's casinos, as the app works them out: the company they sit on and any granted since.
  const HELD = `
    with held as (
      select u.user_id, u.entity_id home, c.company_entity_id casino
        from users u
        join company_leaders c on c.valid_to is null
         and (c.leader_entity_id = u.entity_id
              or exists (select 1 from leader_memberships m where m.user_id = u.user_id and m.leader_entity_id = c.leader_entity_id))
       where u.role = 'company_leader' and u.status = 'active')`;
  const mine = await one(`${HELD} select user_id id, casino from held where casino = $1 order by 1 limit 1`, [company]);
  const theirs = await one(
    `${HELD} select user_id id, min(casino) casino from held
      where user_id not in (select user_id from held where casino in (select casino from held where user_id = $1))
      group by 1 order by 1 limit 1`,
    [mine.id],
  );
  return { mine, theirs };
}

/** Call the API as a user, or with other headers (the bot's key). */
export async function caller(userId, headers) {
  const h = headers ?? { cookie: `crm_session=${await cookieFor(userId)}` };
  return async (method, path, body) => {
    const res = await fetch(BASE + path, {
      method,
      headers: { ...h, "content-type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: await res.json().catch(() => null) };
  };
}

/** playwright-core is not a dependency: it comes from PLAYWRIGHT_CORE or npx's cache. */
function findPlaywright() {
  const cache = join(homedir(), ".npm/_npx");
  const dirs = [
    process.env.PLAYWRIGHT_CORE,
    ...(existsSync(cache) ? readdirSync(cache).map((d) => join(cache, d, "node_modules/playwright-core")) : []),
  ];
  const dir = dirs.find((d) => d && existsSync(join(d, "package.json")));
  if (!dir) throw Error("No Playwright. Run: npx playwright install chromium-headless-shell");
  return createRequire(join(dir, "package.json"))(dir);
}

/** The newest headless Chromium on this machine: npx's Playwright may want a build it never fetched. */
function findChromium() {
  const cache = join(homedir(), "Library/Caches/ms-playwright");
  const builds = (existsSync(cache) ? readdirSync(cache) : [])
    .filter((d) => d.startsWith("chromium_headless_shell-"))
    .sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1]));
  for (const build of builds) {
    for (const dir of readdirSync(join(cache, build))) {
      const file = ["chrome-headless-shell", "headless_shell"].map((f) => join(cache, build, dir, f)).find(existsSync);
      if (file) return file;
    }
  }
  return undefined;
}

export async function openBrowser({ userId, width = 2600, height = 1000 } = {}) {
  const browser = await findPlaywright().chromium.launch({ executablePath: findChromium() });
  const context = await browser.newContext({ viewport: { width, height } });
  if (userId) await context.addCookies([{ name: "crm_session", url: BASE, value: await cookieFor(userId) }]);
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  page.setDefaultNavigationTimeout(30000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const until = async (check, ms = 12000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (await check().catch(() => false)) return true;
      await page.waitForTimeout(120);
    }
    return false;
  };
  const toast = () =>
    page.evaluate(() => [...document.querySelectorAll("[data-sonner-toast]")].map((x) => x.textContent).join(" ~ "));
  return { browser, page, errors, until, toast };
}

/** A member of one casino with two games its kiosks can serve, and a bank to pay into. */
export async function memberOf(company) {
  const bank = await one(
    `select account_id id, bank_name || ' ' || account_number label from bank_accounts a
      where status = 'active' and current_balance > 300 and entity_id = $1
        and (select count(*) from bank_accounts x
              where x.bank_name = a.bank_name and x.account_number = a.account_number) = 1
      order by 1 limit 1`,
    [company],
  );
  const stocked = new Set(
    (
      await q(
        "select lower(game_name) g from provider_bo_accounts where company_entity_id = $1 and status = 'active' and current_credit > 500",
        [company],
      )
    ).map((r) => r.g),
  );
  const members = await q(
    `select p.player_id id, p.username code, p.company_entity_id company, e.name casino, p.game_accounts accounts
       from players p join entities e on e.entity_id = p.company_entity_id
      where p.company_entity_id = $1 and p.status = 'active' and jsonb_array_length(p.game_accounts) between 2 and 3
      order by 1 desc limit 40`,
    [company],
  );
  for (const m of members) {
    const games = [...new Set(m.accounts.map((a) => a.game_name))].filter((g) => stocked.has(g.toLowerCase()));
    const same = await one("select count(*)::int n from players where lower(username) = lower($1)", [m.code]);
    if (bank && games.length >= 2 && same.n === 1) return { ...m, games, bank };
  }
  throw Error(`Casino ${company} has no member these tests can use`);
}
