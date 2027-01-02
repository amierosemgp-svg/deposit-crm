/**
 * Undoing a game transfer gives back what it took, not what it moved: a wallet
 * with less than the amount on record only ever lost what it had.
 *
 *   transfers.mjs <casino id>
 */
import { admin, caller, finish, ok, one, q } from "./lib.mjs";

const company = Number(process.argv[2]);
const [A, B] = ["Mega888", "918Kiss"];
const api = await caller(await admin(company));
await q("update provider_bo_accounts set current_credit = 100000 where company_entity_id = $1", [company]);

const login = (g) => `(select g->>'game_username' from jsonb_array_elements(p.game_accounts) g where g->>'game_name' = '${g}' limit 1)`;
const members = await q(
  `select p.player_id id, ${login(A)} a, ${login(B)} b from players p
    where p.company_entity_id = $1 and p.status = 'active' and p.game_accounts @> $2::jsonb order by 1 limit 8`,
  [company, JSON.stringify([{ game_name: A }, { game_name: B }])],
);
/** A member with this much in the first game and nothing in the second. */
async function start(held) {
  const p = members.shift();
  await q("delete from game_credits where player_id = $1", [p.id]);
  for (const [game, name, v] of [[A, p.a, held], [B, p.b, 0]]) {
    await q("insert into game_credits(player_id, game_name, game_username, current_balance) values ($1, $2, $3, $4)", [p.id, game, name, v]);
  }
  return p;
}
async function wallets(p) {
  const rows = await q("select game_name g, sum(current_balance)::float8 v from game_credits where player_id = $1 group by 1", [p.id]);
  const v = Object.fromEntries(rows.map((r) => [r.g, r.v]));
  return `${v[A] ?? 0}/${v[B] ?? 0}`;
}
const kiosks = async () =>
  JSON.stringify(await q("select game_name, sum(current_credit)::float8 v from provider_bo_accounts where company_entity_id = $1 group by 1 order by 1", [company]));
const move = (p, as = api) => as("POST", "/api/game-transfers", { player_id: p.id, from_game: A, to_game: B, amount: 100, skip_bot: true });
async function expect(name, p, want, res) {
  const got = await wallets(p);
  ok(name, got === want && res.status < 300, `got ${got}, want ${want} · http ${res.status} ${res.json?.error ?? ""}`);
}

const before = await kiosks();
for (const held of [0, 40, 500]) {
  const p = await start(held);
  const left = (moved) => Math.max(0, held - moved);
  const added = await move(p);
  const path = `/api/game-transfers/${added.json?.transfer?.transfer_id}`;
  const say = (step) => `wallet of ${held}, moving 100: ${step}`;
  await expect(say("add"), p, `${left(100)}/100`, added);
  await expect(say("edit to 150"), p, `${left(150)}/150`, await api("PATCH", path, { amount: 150 }));
  await expect(say("edit to 30"), p, `${left(30)}/30`, await api("PATCH", path, { amount: 30 }));
  await expect(say("a note moves nothing"), p, `${left(30)}/30`, await api("PATCH", path, { note: "e2e" }));
  await expect(say("Failed"), p, `${held}/0`, await api("PATCH", path, { status: "failed" }));
  await expect(say("Completed"), p, `${left(30)}/30`, await api("PATCH", path, { status: "completed" }));
  await expect(say("swapped round"), p, `${held + 30}/0`, await api("PATCH", path, { from_game: B, to_game: A }));
  await expect(say("delete"), p, `${held}/0`, await api("DELETE", path));
}

// Booked before the ledger recorded what was taken.
for (const held of [0, 500]) {
  const p = await start(held);
  const id = (await move(p)).json.transfer.transfer_id;
  await q("update transactions set details = details - 'from_debited' where type = 'game_transfer' and reference_id = $1", [id]);
  await expect(`older row, wallet of ${held}: delete`, p, `${held}/0`, await api("DELETE", `/api/game-transfers/${id}`));
}
ok("kiosks are back", before === (await kiosks()), `${before} → ${await kiosks()}`);

// Only the CS who made it may undo it.
const cs = (inside) =>
  one(
    `select u.user_id id from users u join entities e using (entity_id)
      where u.role = 'cs_agent' and u.status = 'active' and (e.parent_entity_id = $1) = $2 order by 1 limit 1`,
    [company, inside],
  );
const p = await start(0);
const own = await caller((await cs(true)).id);
const other = await caller((await cs(false)).id);
const made = await move(p, own);
ok("CS adds a transfer", made.status === 201, `http ${made.status} ${made.json?.error ?? ""}`);
const path = `/api/game-transfers/${made.json?.transfer?.transfer_id}`;
const refused = await other("DELETE", path);
ok("another CS can't delete it", [403, 409].includes(refused.status) && (await wallets(p)) === "0/100", `http ${refused.status}`);
await expect("the CS who made it can", p, "0/0", await own("DELETE", path));
await finish();
