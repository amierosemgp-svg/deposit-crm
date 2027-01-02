/**
 * Runs one drizzle/ SQL file on staging or live, and logs it in drizzle/APPLIED.md.
 *
 *   node scripts/apply-sql.mjs <staging|live|local:dbname> drizzle/<file>.sql            preview
 *   node scripts/apply-sql.mjs <staging|live|local:dbname> drizzle/<file>.sql --apply    run
 *
 * Needs psql. Each statement commits on its own unless the file has BEGIN/COMMIT.
 * A statement waits 3 s for a lock, then stops. Put SET lock_timeout = 0; before
 * CREATE INDEX CONCURRENTLY, which has to wait for older transactions.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SITES = {
  staging: { env: ".env.staging.local", key: "DATABASE_URL", ref: "uqvsezsybhwdqdovenhm" },
  live: { env: ".env.sg.local", key: "ADMIN_DATABASE_URL", ref: "jkynmmdukhmtsfoawmys" },
};

function stop(message) {
  console.error(message);
  process.exit(1);
}

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const [target, path, ...extra] = args.filter((a) => a !== "--apply");
const local = target?.match(/^local:(\w+)$/)?.[1];
if ((!SITES[target] && !local) || !path || extra.length) {
  stop("Usage: node scripts/apply-sql.mjs <staging|live|local:dbname> drizzle/<file>.sql [--apply]");
}

const repo = dirname(dirname(fileURLToPath(import.meta.url)));
const git = (...a) => execFileSync("git", ["-C", repo, ...a], { encoding: "utf8" }).trim();
const file = relative(repo, resolve(path));
if (!/^drizzle\/[\w.-]+\.sql$/.test(file) || !existsSync(join(repo, file))) stop(`Not a SQL file in drizzle/: ${path}`);
// The log names a commit, so what ran can always be read back.
if (!local && git("status", "--porcelain", "--", file)) stop(`Commit ${file} first.`);

/** The password goes through the environment: arguments show up in `ps`. */
function connection() {
  if (local) return { PGHOST: "localhost", PGPORT: "5432", PGDATABASE: local };
  const { env, key, ref } = SITES[target];
  // The env files sit in the main checkout, not in its worktrees.
  const envPath = join(dirname(git("rev-parse", "--path-format=absolute", "--git-common-dir")), env);
  const raw = readFileSync(envPath, "utf8").match(new RegExp(`^${key}=["']?(postgres[^"'\\s]+)`, "m"))?.[1];
  if (!raw) stop(`No ${key} in ${env}`);
  const url = new URL(raw);
  const user = decodeURIComponent(url.username);
  if (user.split(".")[1] !== ref) stop(`${env} does not point at the ${target} database. Nothing was run.`);
  return {
    PGHOST: url.hostname,
    PGPORT: "5432", // session mode: SET and CONCURRENTLY do not work through 6543
    PGUSER: user,
    PGPASSWORD: decodeURIComponent(url.password),
    PGDATABASE: url.pathname.slice(1),
    PGSSLMODE: "require",
  };
}

const env = { ...process.env, PGCONNECT_TIMEOUT: "10", ...connection() };
const psql = (...a) => spawnSync("psql", ["-X", "-v", "ON_ERROR_STOP=1", ...a], { env, encoding: "utf8" });

const ping = psql("-Atc", "select current_database()");
if (ping.status !== 0) stop(`Cannot reach ${target}: ${ping.error?.message ?? ping.stderr}`);

const logPath = join(repo, "drizzle/APPLIED.md");
const before = readFileSync(logPath, "utf8").split("\n").filter((l) => l.includes(`| ${target} |`) && l.includes(file));
console.log(`${target}: ${file}\n${before.length ? `Logged before:\n${before.join("\n")}` : "Not in the log for this database."}\n`);

if (!apply) {
  console.log(readFileSync(join(repo, file), "utf8"));
  console.log("Preview only. Add --apply to run it.");
  process.exit(0);
}

const run = psql("-c", "SET lock_timeout = '3s'", "-f", join(repo, file));
const done = run.stdout.split("\n").filter((l) => l && l !== "SET");
const failed = run.status !== 0;
console.log(done.join("\n"));
if (run.stderr) console.error(run.stderr);

const invalid = psql("-Atc", "select indexrelid::regclass from pg_index where not indisvalid").stdout.trim();
if (invalid) console.error(`INVALID indexes, drop and build again: ${invalid.replaceAll("\n", ", ")}`);

if (!local) {
  const when = new Date().toLocaleString("sv-SE", { timeZone: "Asia/Kuala_Lumpur" }).slice(0, 16);
  const result = `${failed ? "FAILED after: " : ""}${done.join(", ") || "nothing"}`;
  appendFileSync(logPath, `| ${when} | ${target} | ${file} | ${git("log", "-1", "--format=%h", "--", file)} | ${result} |\n`);
  console.log(`Logged in drizzle/APPLIED.md. Commit it.`);
}
if (failed || invalid) process.exit(1);
