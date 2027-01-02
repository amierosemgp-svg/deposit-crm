/**
 * A member with two IDs in one game. New bookings use the newest; undoing a
 * row goes back to the ID it was booked on, even when a second was linked since.
 *
 *   second-id.mjs <casino id>
 */
import { createHash, randomUUID } from "node:crypto";
import { admin, caller, finish, ok, one, q } from "./lib.mjs";

const company = Number(process.argv[2]);
const GAME = "Mega888";
const api = await caller(await admin(company));
const key = randomUUID();
await q("insert into api_keys(label, key_hash, status, scope) values ('e2e', $1, 'active', 'bot')", [createHash("sha256").update(key).digest("hex")]);
const bot = await caller(null, { "x-api-key": key });

await q("update provider_bo_accounts set current_credit = 100000 where company_entity_id = $1", [company]);
const account = (await one("select account_id id from bank_accounts where entity_id = $1 and status = 'active' order by current_balance desc limit 1", [company])).id;

const used = [];
/** A member with one ID in the game and RM500 on it. */
async function member() {
  const p = await one(
    `select p.player_id id, p.game_accounts->0->>'game_username' old from players p
      where p.company_entity_id = $1 and p.status = 'active' and jsonb_array_length(p.game_accounts) = 1
        and p.game_accounts->0->>'game_name' = $2 and p.player_id <> all($3)
      order by 1 desc limit 1`,
    [company, GAME, used],
  );
  used.push(p.id);
  await q("delete from game_credits where player_id = $1", [p.id]);
  await q("insert into game_credits(player_id, game_name, game_username, current_balance) values ($1, $2, $3, 500)", [p.id, GAME, p.old]);
  return { ...p, fresh: `E2E${p.id}` };
}
const on = async (p, login) =>
  (await one("select current_balance::float8 v from game_credits where player_id = $1 and lower(game_username) = lower($2)", [p.id, login]))?.v ?? 0;
async function expect(name, p, old, fresh, res) {
  const got = [await on(p, p.old), await on(p, p.fresh)];
  ok(name, got[0] === old && got[1] === fresh && res.status < 300, `old ${got[0]}, want ${old} · new ${got[1]}, want ${fresh} · http ${res.status} ${res.json?.error ?? ""}`);
}
const link = (p) =>
  api("PATCH", `/api/players/${p.id}`, { game_accounts: [{ game_name: GAME, game_username: p.fresh }, { game_name: GAME, game_username: p.old }] });
const lastId = async (table, k, p) => (await one(`select max(${k})::int id from ${table} where player_id = $1`, [p.id])).id;
async function deposit(p, extra) {
  const res = await api("POST", "/api/deposits", { player_id: p.id, amount: 10, bank_name: "Maybank", received_into_account_id: account, selected_game: GAME, skip_bot: true, assign_to_me: true, ...extra });
  return { res, path: `/api/deposits/${await lastId("deposits", "deposit_id", p)}` };
}
async function withdrawal(p, amount, extra) {
  const res = await api("POST", "/api/withdrawals", { player_id: p.id, game_name: GAME, requested_amount: amount, bank_name: "Maybank", bank_account_number: "123456", assign_to_me: true, ...extra });
  const id = await lastId("withdrawals", "withdrawal_id", p);
  const path = `/api/withdrawals/${id}`;
  // Some are pulled as they are entered; the rest wait for a click.
  const { status } = await one("select status from withdrawals where withdrawal_id = $1", [id]);
  return { res: status === "requested" ? await api("POST", `${path}/pull`) : res, path };
}

// The bot opens the second ID: it becomes the one in use.
let p = await member();
const { command_id } = await one(
  "insert into bot_commands(command, status, player_id, company_entity_id, params, expires_at) values ('create_player', 'running', $1, $2, $3, now() + interval '1 hour') returning command_id",
  [p.id, company, { game: GAME }],
);
await bot("PATCH", `/api/bot/commands/${command_id}/status`, { status: "completed", result: { game: GAME, game_username: p.fresh } });
const order = (await one("select game_accounts a from players where player_id = $1", [p.id])).a.map((a) => a.game_username).join();
ok("the bot's new ID goes first", order === `${p.fresh},${p.old}`, order);
await expect("a deposit naming no ID uses the newest", p, 500, 10, (await deposit(p)).res);
await expect("a deposit naming the old ID uses that one", p, 510, 10, (await deposit(p, { selected_game_username: p.old })).res);
await expect("a free credit uses the newest", p, 510, 15, await api("POST", "/api/free-credits", { player_id: p.id, game_name: GAME, amount: 5, skip_bot: true, reason: "e2e" }));
await expect("a withdrawal uses the newest", p, 510, 8, (await withdrawal(p, 7)).res);

// Booked before the second ID was linked, undone after.
for (const named of [true, false]) {
  const how = named ? "ID saved" : "no ID saved";
  p = await member();
  const d = await deposit(p, named ? { selected_game_username: p.old } : {});
  await link(p);
  await expect(`deposit, ${how}: delete takes it off the old ID`, p, 500, 0, await api("DELETE", d.path));
  p = await member();
  const w = await withdrawal(p, 20, named ? { game_username: p.old } : {});
  await link(p);
  await expect(`withdrawal, ${how}: delete returns it to the old ID`, p, 500, 0, await api("DELETE", w.path));
}

p = await member();
let row = await deposit(p);
await link(p);
await expect("deposit: a new amount stays on the old ID", p, 530, 0, await api("PATCH", row.path, { deposit_amount: 30 }));
await expect("deposit: Failed takes it off the old ID", p, 500, 0, await api("PATCH", row.path, { status: "failed" }));

p = await member();
row = await deposit(p);
await link(p);
await expect("deposit: picking the new ID moves the credit there", p, 500, 10, await api("PATCH", row.path, { selected_game_username: p.fresh }));

p = await member();
row = await withdrawal(p, 20);
await link(p);
await expect("withdrawal: a new amount stays on the old ID", p, 450, 0, await api("PATCH", row.path, { requested_amount: 50 }));
await expect("withdrawal: then delete returns it all", p, 500, 0, await api("DELETE", row.path));
await finish();
