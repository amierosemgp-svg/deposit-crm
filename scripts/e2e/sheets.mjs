/**
 * Add, edit and delete a row on every sheet, through the page, and check that
 * each balance it touched ends where it started.
 *
 *   sheets.mjs <casino id> <sheet,sheet,…> [cs user id]
 */
import { admin, BASE, finish, memberOf, ok, one, openBrowser, q } from "./lib.mjs";

const [company, only, cs] = process.argv.slice(2);
const m = await memberOf(Number(company));
const [g1, g2] = m.games;
const NOTE = "zz e2e";
const today = new Date().toLocaleDateString("en-GB", { timeZone: "Asia/Kuala_Lumpur", day: "numeric", month: "numeric", year: "numeric" });

// Two leaders with a name of their own and a casino under them.
const leaders = await q(`
  select distinct on (u.user_id) u.full_name name, e.name casino
    from users u join company_leaders c on c.leader_entity_id = u.entity_id and c.valid_to is null
    join entities e on e.entity_id = c.company_entity_id
   where u.role = 'company_leader' and u.status = 'active'
     and (select count(*) from users x where x.full_name = u.full_name) = 1
   order by u.user_id, e.name limit 2`);

// name, table, key, amount column, whose row, what to type, then each edit and how it reads in the database
const SHEETS = [
  ["Deposit", "deposits", "deposit_id", "deposit_amount", "player_id",
    { "Member Code": m.code, Product: g1, Amount: "1.23", Bank: m.bank.label, Mode: "manual", "Assign to me": "yes" },
    [["Amount", "2.34", (r) => +r.deposit_amount === 2.34], ["Remark", NOTE, (r) => r.remark === NOTE],
      ["Bonus %", "10", (r) => +r.bonus_percentage === 10],
      ["Product", g2, (r) => r.selected_game?.toLowerCase() === g2.toLowerCase()],
      ["Status", "Failed", (r) => r.status === "failed"], ["Status", "Completed", (r) => r.status === "completed"]]],
  ["Withdrawal", "withdrawals", "withdrawal_id", "requested_amount", "player_id",
    { "Member Code": m.code, Product: g1, Amount: "1.23", Bank: "Maybank", "Bank Account": "1234567890", "Paid From": m.bank.label, Mode: "manual", "Assign to me": "yes" },
    [["Amount", "2.34", (r) => +r.requested_amount === 2.34],
      ["Bank Account", "9876543210", (r) => r.bank_account_number === "9876543210"],
      ["Remark 2", NOTE, (r) => JSON.stringify(r).includes(NOTE)],
      ["Status", "Credits pulled", (r) => r.status === "credits_pulled"],
      ["Paid From", m.bank.label, (r) => r.status === "paid" && r.paid_from_account_id === m.bank.id]]],
  ["Free Credit", "transactions", "transaction_id", "amount", "player_id",
    { "Member Code": m.code, Product: g1, Amount: "1.23", Mode: "manual" },
    [["Amount", "2.34", (r) => +r.amount === 2.34], ["Remark", NOTE, (r) => JSON.stringify(r.details).includes(NOTE)]]],
  ["Game Transfer", "game_transfers", "transfer_id", "transfer_amount", "player_id",
    { "Member Code": m.code, "From Game": g1, "To Game": g2, Amount: "1.23", Mode: "manual", "Assign to me": "yes" },
    [["Amount", "2.34", (r) => +r.transfer_amount === 2.34], ["Status", "Failed", (r) => r.status === "failed"],
      ["Status", "Completed", (r) => r.status === "completed"]]],
  ["Clear Bank", "bank_cash_outs", "cash_out_id", "amount", null,
    { "Bank Account": m.bank.label, Amount: "1.23", "Taken By": leaders[0].name },
    [["Amount", "2.34", (r) => +r.amount === 2.34], ["Notes", NOTE, (r) => r.notes === NOTE],
      ["Status", "Reversed", (r) => !!r.reversed_at], ["Status", "Debited", (r) => !r.reversed_at]]],
  ["Leader Transfer", "leader_transfers", "transfer_id", "amount", null,
    { "From Leader": leaders[0].name, "From Casino": leaders[0].casino, "From Account": "Cash", "To Leader": leaders[1].name, "To Casino": leaders[1].casino, "To Account": "Cash", Amount: "1.23" },
    [["Amount", "2.34", (r) => +r.amount === 2.34], ["Note", NOTE, (r) => r.note === NOTE]]],
  ["Expenses", "expenses", "expense_id", "amount", null,
    { Date: today, Category: "Rent", Description: NOTE, Amount: "1.23", Casino: m.casino, "Paid From": m.bank.label },
    [["Amount", "2.34", (r) => +r.amount === 2.34], ["Description", `${NOTE} 2`, (r) => r.description === `${NOTE} 2`],
      ["Notes", NOTE, (r) => r.notes === NOTE]]],
  ["Claims", "claims", "claim_id", "amount", null,
    { Date: today, "Owed To": leaders[0].name, "Owed By": m.casino, Amount: "1.23", Reason: NOTE },
    [["Amount", "2.34", (r) => +r.amount === 2.34], ["Notes", NOTE, (r) => r.notes === NOTE]]],
].filter(([name]) => only.split(",").includes(name));

/** Every figure a mistake could leave wrong: the bank, the casino's kiosks, the member's wallets and total. */
async function money() {
  const figures = { bank: (await one("select current_balance::float8 v from bank_accounts where account_id = $1", [m.bank.id])).v };
  for (const r of await q("select lower(game_name) g, sum(current_credit)::float8 v from provider_bo_accounts where company_entity_id = $1 group by 1", [m.company])) figures[`kiosk ${r.g}`] = r.v;
  for (const r of await q("select lower(game_name) g, sum(current_balance)::float8 v from game_credits where player_id = $1 group by 1", [m.id])) figures[`wallet ${r.g}`] = r.v;
  figures["lifetime deposits"] = (await one("select total_deposits::float8 v from players where player_id = $1", [m.id])).v;
  return figures;
}
function moved(before, after) {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .map((k) => [k, +((after[k] ?? 0) - (before[k] ?? 0)).toFixed(2)])
    .filter(([, d]) => d)
    .map(([k, d]) => `${k} ${d > 0 ? "+" : ""}${d}`)
    .join(", ");
}

const { browser, page, errors, until, toast } = await openBrowser({ userId: cs ? undefined : await admin(company) });
const refused = [];
page.on("response", (r) => {
  if (r.url().includes("/api/worksheet/rows") && r.status() >= 400) refused.push(`${r.status()} ${r.url().split("?")[1]}`);
});
if (cs) {
  const { username } = await one("select username from users where user_id = $1", [cs]);
  await page.goto(`${BASE}/login`);
  await page.locator("input").first().fill(username);
  await page.locator("input[type=password]").fill(process.env.E2E_CS_PASSWORD);
  await page.keyboard.press("Enter");
  await page.waitForURL((u) => !u.pathname.includes("login"), { timeout: 20000 });
}
await page.goto(`${BASE}/transactions`);
await page.waitForLoadState("networkidle", { timeout: 20000 }).catch(() => {});

for (const [sheet, table, key, amount, owner, fill, edits] of SHEETS) {
  const tab = page.getByRole("button", { name: sheet, exact: true }).or(page.getByRole("tab", { name: sheet, exact: true }));
  await until(async () => (await tab.count()) > 0, 5000);
  if (!(await tab.count())) {
    ok(`${sheet}: this role can open it`, false, "no such tab");
    continue;
  }
  const start = await money();
  const { max } = await one(`select coalesce(max(${key}), 0)::int max from ${table}`);
  await tab.first().click();
  await page.waitForLoadState("networkidle", { timeout: 8000 }).catch(() => {});
  await page.waitForTimeout(700);

  const cols = await page.evaluate(() =>
    [...document.querySelectorAll("[data-sheet-grid] thead tr:nth-child(2) th")].map((x) => x.textContent.replace(/[*▾\s]+$/, "").trim().toLowerCase()),
  );
  const at = (name) => {
    const i = cols.indexOf(name.toLowerCase());
    if (i < 0) throw Error(`${sheet}: no column ${name}`);
    return i;
  };
  const draft = page.locator("[data-sheet-grid] .overflow-auto").last().locator("tbody tr").first();
  for (const [name, value] of Object.entries(fill)) {
    await draft.locator("td").nth(at(name)).click();
    await page.keyboard.type(value);
    await page.waitForTimeout(450);
    await page.keyboard.press("Tab");
    await page.waitForTimeout(130);
  }
  await page.keyboard.press("Meta+s");

  // Only this test's rows: others may be adding to the same table.
  const mine = () =>
    q(`select * from ${table} where ${key} > $1 and ${amount} = 1.23 ${owner ? `and ${owner} = $2` : ""}`, owner ? [max, m.id] : [max]);
  await until(async () => (await mine()).length > 0, 20000);
  await page.waitForTimeout(800);
  const rows = await mine();
  ok(`${sheet}: add saves one row`, rows.length === 1, `${rows.length} saved · ${await toast()}`);
  if (rows.length !== 1) continue;

  const id = rows[0][key];
  const stored = () => one(`select * from ${table} where ${key} = $1`, [id]);
  const row = page.locator("[data-sheet-grid] > div").first().locator("tbody tr")
    .filter({ has: page.locator("td", { hasText: new RegExp(`^\\s*${id}\\s*$`) }) }).first();
  ok(`${sheet}: it shows on the sheet`, await until(async () => (await row.count()) === 1));

  for (const [name, value, reads] of edits) {
    const cell = row.locator("td").nth(at(name));
    await cell.dblclick();
    await page.keyboard.press("Meta+a");
    await page.keyboard.type(value);
    await page.waitForTimeout(450);
    await page.keyboard.press("Enter");
    ok(`${sheet}: edit ${name}`, await until(async () => reads(await stored()), 8000), await toast());
    // These two show a name of their own, not what was typed.
    if (name === "Paid From" || name === "Product") continue;
    const shows = async () => (await cell.innerText()).replace("%", "").trim().toLowerCase().startsWith(value.toLowerCase());
    ok(`${sheet}: the sheet shows the new ${name}`, await until(shows, 6000), await cell.innerText().catch(() => "-"));
  }

  await page.keyboard.press("Escape");
  await row.locator("td").nth(at("Amount")).click();
  await page.waitForTimeout(350);
  await page.getByRole("button", { name: /^Delete/ }).first().click();
  // The box must name what the row holds now, not what it held before the edits.
  const box = await page.getByRole("dialog").innerText();
  const now = Number((await stored())[amount]).toFixed(2);
  ok(`${sheet}: the delete box shows the saved amount`, box.includes(now), `saved ${now}, box: ${box.replace(/\s+/g, " ").slice(-90)}`);
  await page.getByRole("dialog").getByRole("button", { name: /delete/i }).last().click();
  ok(`${sheet}: delete`, await until(async () => !(await stored()), 9000), await toast());
  ok(`${sheet}: it leaves the sheet`, await until(async () => (await row.count()) === 0, 6000));
  await page.waitForTimeout(400);
  const left = moved(start, await money());
  ok(`${sheet}: every balance is back`, !left, left);
}
ok("no read of a sheet is refused", !refused.length, refused[0]);
ok("no page errors", !errors.length, errors.slice(0, 2).join(" | "));
await browser.close();
await finish();
