/** Copies a local database, serves the build on it, runs every test, cleans up. See README.md. */
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import bcrypt from "bcryptjs";
import pg from "pg";

const PORT = 3077;
const template = process.env.E2E_TEMPLATE ?? "crm_rehearse_greatchina_1231";
const name = `crm_e2e_${process.pid}`;
const url = `postgres://localhost:5432/${name}`;
const env = {
  ...process.env,
  E2E_DATABASE_URL: url,
  E2E_SECRET: randomBytes(24).toString("hex"),
  E2E_BASE: `http://localhost:${PORT}`,
  E2E_CS_PASSWORD: randomBytes(9).toString("hex"),
};

if (!existsSync(".next/BUILD_ID")) throw Error("No build. Run: pnpm build");
await new Promise((free, taken) => {
  const probe = createServer().once("error", () => taken(Error(`Port ${PORT} is in use`)));
  probe.listen(PORT, () => probe.close(free));
});

let server;
let cleaned = false;
function clean() {
  if (cleaned) return;
  cleaned = true;
  server?.kill();
  execFileSync("dropdb", ["--if-exists", "--force", name]);
}
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => { clean(); process.exit(1); });

const run = (label, file, ...args) =>
  new Promise((done) => {
    let out = "";
    const child = spawn(process.execPath, [`scripts/e2e/${file}`, ...args.map(String)], { env });
    const limit = setTimeout(() => { out += "FAIL took over 3 minutes\n"; child.kill(); }, 180_000);
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("close", (code) => {
      clearTimeout(limit);
      const passed = out.match(/^ok /gm)?.length ?? 0;
      console.log(`${code ? "FAIL" : "ok  "} ${label} (${passed} checks)`);
      if (code) console.log(out.split("\n").filter((l) => l && !l.startsWith("ok ")).join("\n"));
      done(code === 0);
    });
  });

let passed = false;
try {
  execFileSync("createdb", ["-T", template, name]);
  // Newer than the copy. Safe to run again once the copy has it.
  for (const file of ["2027-01-02-bot-events-casino.sql", "2027-01-02-company-costing.sql"]) {
    execFileSync("psql", ["-q", "-v", "ON_ERROR_STOP=1", "-d", url, "-f", `drizzle/${file}`]);
  }
  const db = new pg.Client({ connectionString: url });
  await db.connect();
  // Casinos with a bank, two stocked kiosks, a CS of their own, and members in two games.
  const { rows } = await db.query(`
    select b.entity_id id,
           (select min(u.user_id) from users u join entities e using (entity_id)
             where e.parent_entity_id = b.entity_id and u.role = 'cs_agent' and u.status = 'active') cs,
           (select count(*) from players p where p.company_entity_id = b.entity_id and p.status = 'active'
               and p.game_accounts @> '[{"game_name":"Mega888"},{"game_name":"918Kiss"}]')::int both
      from bank_accounts b
     where b.status = 'active' and b.current_balance > 300
       and (select count(distinct lower(game_name)) from provider_bo_accounts k
             where k.company_entity_id = b.entity_id and k.status = 'active' and k.current_credit > 500) >= 2
       and (select count(*) from players p where p.company_entity_id = b.entity_id and p.status = 'active'
               and jsonb_array_length(p.game_accounts) between 2 and 3) >= 40
     group by 1 order by 1`);
  const usable = rows.filter((r) => r.cs);
  const ids = usable.find((r) => r.both >= 8);
  const [cash, credit, desk] = usable.filter((r) => r !== ids);
  if (!ids || !desk) throw Error(`${template} has too few stocked casinos for these tests`);
  await db.query("update users set password_hash = $1, two_factor_enabled = false, ip_allowlist = '[]' where user_id = any($2)", [
    await bcrypt.hash(env.E2E_CS_PASSWORD, 4),
    usable.map((r) => r.cs),
  ]);
  await db.end();

  server = spawn("node_modules/.bin/next", ["start", "-p", String(PORT)], {
    env: { ...env, DATABASE_URL: url, SESSION_SECRET: env.E2E_SECRET },
    stdio: "ignore",
  });
  const up = async () => (await fetch(`${env.E2E_BASE}/login`).catch(() => null))?.ok;
  for (let i = 0; i < 100 && !(await up()); i++) await new Promise((r) => setTimeout(r, 200));
  if (!(await up())) throw Error("The server did not start");

  // One lane per casino, its tests in turn; the lanes run side by side.
  const lane = async (...tests) => {
    let good = true;
    for (const t of tests) good = (await run(...t)) && good;
    return good;
  };
  const sheets = (casino, names) => [
    [`${names}: admin`, "sheets.mjs", casino.id, names],
    [`${names}: CS`, "sheets.mjs", casino.id, names, casino.cs],
  ];
  const results = await Promise.all([
    lane(["second ID", "second-id.mjs", ids.id], ["transfers", "transfers.mjs", ids.id], ["players list", "players-list.mjs", ids.id]),
    lane(["menu and top bar on small screens", "menu.mjs", ids.id, ids.cs], ["new players in reports", "new-players.mjs", ids.id], ["casinos outside the reader's scope", "casino-scope.mjs"], ["recommend bonus rate", "recommend-rate.mjs", ids.id], ["bot feed by casino", "bot-feed.mjs"], ["monthly sheet", "monthly-sheet.mjs"]),
    lane(...sheets(cash, "Deposit,Withdrawal")),
    lane(...sheets(credit, "Free Credit,Game Transfer"), ["first save", "first-save.mjs", credit.id]),
    lane(...sheets(desk, "Clear Bank,Leader Transfer,Expenses,Claims"), ["who may delete a recorded row", "leader-delete.mjs", desk.id, desk.cs]),
  ]);
  // Alone and last: it signs out a whole group.
  results.push(await run("admins stay in their own main company", "admin-scope.mjs"));
  passed = results.every(Boolean);
} finally {
  clean();
}
console.log(passed ? "\nall ok" : "\nFAILED");
process.exit(passed ? 0 : 1);
