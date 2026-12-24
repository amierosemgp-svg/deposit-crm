import { sql, type SQL } from "drizzle-orm";
import { db } from "@/db";
import { requireApiKey } from "@/lib/bot-auth";

/**
 * The read-only support API (/api/support/*): what an assistant needs to answer
 * "why is this deposit stuck" without being able to change anything.
 *
 * Three things keep it read-only and safe to hand to an outside developer:
 *   1. its own kind of key (scope "support_read"), refused by the agent API;
 *   2. every query runs in a READ ONLY transaction, so Postgres itself rejects
 *      a write even if a route is one day written wrongly;
 *   3. columns are named one by one. Logins, passwords, PINs and full names are
 *      never selected; phone and bank account numbers come out as last 4.
 */

export class SupportError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export type Row = Record<string, unknown>;
export type Query = <T extends Row = Row>(q: SQL) => Promise<T[]>;

export type SupportContext = {
  sp: URLSearchParams;
  /** The casino to read: the key's own, or ?casino_id=. Null = every casino. */
  casinoId: number | null;
  /** The casino the key is tied to. Null = the key sees every casino. */
  keyCasinoId: number | null;
  q: Query;
};

/** Longest a single query may run before Postgres cancels it. */
const TIMEOUT_MS = 10_000;

/** Authenticate, resolve the casino, run read-only, and shape the errors. */
export async function support(
  request: Request,
  handler: (ctx: SupportContext) => Promise<unknown>,
): Promise<Response> {
  const auth = await requireApiKey(request, "support_read");
  if (!auth.ok) {
    // The kill switch answers agents with an order to wipe themselves. This
    // caller is not an agent, so it just hears that the API is closed.
    if (auth.response.status === 410) {
      return Response.json({ error: "The API is switched off right now" }, { status: 503 });
    }
    return auth.response;
  }
  try {
    const sp = new URL(request.url).searchParams;
    const asked = intParam(sp, "casino_id");
    if (auth.companyId !== null && asked !== null && asked !== auth.companyId) {
      throw new SupportError(403, "This key cannot read that casino");
    }
    const data = await db.transaction(
      async (txn) => {
        await txn.execute(sql.raw(`set local statement_timeout = ${TIMEOUT_MS}`));
        const q: Query = async <T extends Row = Row>(query: SQL) =>
          (await txn.execute(query)).rows as unknown as T[];
        return handler({
          sp,
          casinoId: auth.companyId ?? asked,
          keyCasinoId: auth.companyId,
          q,
        });
      },
      { accessMode: "read only" },
    );
    return Response.json(data, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    if (e instanceof SupportError) {
      return Response.json({ error: e.message }, { status: e.status });
    }
    const code =
      (e as { code?: string })?.code ?? (e as { cause?: { code?: string } })?.cause?.code;
    if (code === "57014") {
      return Response.json(
        { error: "Took too long. Narrow the dates, casino or player." },
        { status: 504 },
      );
    }
    console.error("support api:", e);
    return Response.json({ error: "Server error" }, { status: 500 });
  }
}

// ---- parameters ------------------------------------------------------------

export function intParam(sp: URLSearchParams, name: string): number | null {
  const raw = (sp.get(name) ?? "").trim();
  if (!raw) return null;
  return toId(raw, name);
}

export function toId(raw: string, name = "id"): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0 || n > 2147483647) {
    throw new SupportError(400, `${name} must be a positive whole number`);
  }
  return n;
}

export function numParam(sp: URLSearchParams, name: string): number | null {
  const raw = (sp.get(name) ?? "").trim();
  if (!raw) return null;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new SupportError(400, `${name} must be a number`);
  return n;
}

export function textParam(sp: URLSearchParams, name: string): string | null {
  const raw = (sp.get(name) ?? "").trim();
  if (raw.length > 120) throw new SupportError(400, `${name} is too long`);
  return raw || null;
}

export function oneOf<T extends string>(
  sp: URLSearchParams,
  name: string,
  allowed: readonly T[],
): T | null {
  const raw = textParam(sp, name);
  if (raw === null) return null;
  if (!(allowed as readonly string[]).includes(raw)) {
    throw new SupportError(400, `${name} must be one of: ${allowed.join(", ")}`);
  }
  return raw as T;
}

/** ?limit= (default 50, at most 200) and ?before_id= for the next page. */
export function paging(sp: URLSearchParams) {
  const limit = Math.min(intParam(sp, "limit") ?? 50, 200);
  return { limit, beforeId: intParam(sp, "before_id") };
}

function dayParam(sp: URLSearchParams, name: string): string | null {
  const raw = (sp.get(name) ?? "").trim();
  if (!raw) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw) || Number.isNaN(Date.parse(`${raw}T00:00:00Z`))) {
    throw new SupportError(400, `${name} must be a date like 2026-12-24`);
  }
  return raw;
}

/** ?from= and ?to= as whole Malaysia days, both ends included. */
export function dayRange(sp: URLSearchParams) {
  const from = dayParam(sp, "from");
  const to = dayParam(sp, "to");
  if (from && to && from > to) throw new SupportError(400, "from is after to");
  return { from, to };
}

export function inDays(col: SQL, range: { from: string | null; to: string | null }): SQL[] {
  const out: SQL[] = [];
  if (range.from) out.push(sql`${col} >= ${`${range.from} 00:00:00+08`}::timestamptz`);
  if (range.to) {
    out.push(sql`${col} < ${`${range.to} 00:00:00+08`}::timestamptz + interval '1 day'`);
  }
  return out;
}

export function where(parts: SQL[]): SQL {
  return parts.length ? sql`where ${sql.join(parts, sql` and `)}` : sql``;
}

// ---- output ----------------------------------------------------------------

/** A timestamp as Malaysia time, e.g. 2026-12-24T14:50:10+08:00. */
export function myt(col: SQL): SQL {
  return sql`to_char(${col} at time zone 'Asia/Kuala_Lumpur', 'YYYY-MM-DD"T"HH24:MI:SS"+08:00"')`;
}

/** Only the last 4 characters of a phone or account number. */
export function last4(col: SQL): SQL {
  return sql`case when length(${col}) > 4 then '…' || right(${col}, 4) end`;
}

const SECRET = /pass|pin$|secret|token|api_?key|hash|cookie|credential|otp/i;
const PERSONAL = /account_number|account_holder|contact|phone|full_name|telegram|wechat|^tel$|_ip$|^ip$/i;

/** Strip secrets and personal details out of a logged JSON blob, at any depth. */
export function scrub(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(scrub);
  if (value && typeof value === "object") {
    const o = value as Row;
    // An edit is logged as { field, from, to }: the name sits in a value.
    if (typeof o.field === "string" && (SECRET.test(o.field) || PERSONAL.test(o.field))) {
      return { field: o.field, hidden: true };
    }
    return Object.fromEntries(
      Object.entries(o).map(([k, v]) =>
        SECRET.test(k) || PERSONAL.test(k) ? [k, "[hidden]"] : [k, scrub(v)],
      ),
    );
  }
  if (typeof value === "string") {
    return value.replace(/[a-z0-9]*_?(dbk|sup)_[0-9a-f]{16,}/gi, "[hidden key]");
  }
  return value;
}

function hidesSomething(value: unknown): boolean {
  return /"hidden":true|\[hidden\]/.test(JSON.stringify(value ?? null));
}

// ---- shared pieces of a record's story -------------------------------------

/** The money trail: every ledger row this record wrote. */
export async function ledgerFor(
  q: Query,
  input: { types: string[]; referenceId: number; playerId: number },
) {
  // reference_id is shared by deposits, withdrawals and transfers, so the type
  // and the player are what tell record 500 of one from record 500 of another.
  const rows = await q(sql`
    select t.transaction_id, t.type::text as type, t.amount::float8 as amount, t.game_name,
           t.details->>'action' as action, u.username as by_user, t.details,
           ${myt(sql`t.created_at`)} as at
      from transactions t left join users u on u.user_id = t.user_id
     where t.reference_id = ${input.referenceId} and t.player_id = ${input.playerId}
       and t.type::text in (${sql.join(input.types.map((t) => sql`${t}`), sql`, `)})
     order by t.transaction_id limit 100`);
  return rows.map((r) => ({ ...r, details: scrub(r.details) }));
}

/** Who edited it in the CRM, from the activity log. */
export async function editsFor(q: Query, targetType: string, targetId: number) {
  const rows = await q(sql`
    select a.action, a.summary, coalesce(u.username, a.actor_label) as by_user, a.changes,
           ${myt(sql`a.occurred_at`)} as at
      from activity_log a left join users u on u.user_id = a.actor_user_id
     where a.target_type = ${targetType} and a.target_id = ${targetId}
     order by a.log_id limit 100`);
  return rows.map((r) => {
    const changes = scrub(r.changes);
    // The summary spells out the same values, so it goes when they do.
    return { ...r, changes, summary: hidesSomething(changes) ? "[hidden]" : scrub(r.summary) };
  });
}

/** What the bot logged against it. */
export async function botEventsFor(
  q: Query,
  column: "deposit_id" | "withdrawal_id" | "game_transfer_id",
  id: number,
) {
  const rows = await q(sql`
    select e.event_id, e.bot_id, e.level::text as level, e.event, e.message, e.context,
           ${myt(sql`e.created_at`)} as at
      from bot_events e where ${sql.raw(`e.${column}`)} = ${id}
     order by e.event_id desc limit 100`);
  return rows.reverse().map((r) => ({ ...r, message: scrub(r.message), context: scrub(r.context) }));
}

/**
 * The balances the bot read from the game back office around a job. This is
 * what explains a wrong amount: a sync just before a pull is the leftover.
 */
export async function syncsAround(
  q: Query,
  input: { playerId: number; from: SQL; to: SQL },
) {
  return q(sql`
    select t.game_name, t.details->>'game_username' as game_username,
           (t.details->>'balance_before')::float8 as balance_before,
           (t.details->>'balance_after')::float8 as balance_after,
           ${myt(sql`t.created_at`)} as at
      from transactions t
     where t.player_id = ${input.playerId} and t.type = 'bo_adjustment'
       and t.details->>'action' = 'balance_sync'
       and t.created_at between ${input.from} and ${input.to}
     order by t.transaction_id limit 50`);
}
