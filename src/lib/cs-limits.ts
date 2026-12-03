import { eq, sql, type SQL } from "drizzle-orm";
import { db } from "@/db";
import { players, settings } from "@/db/schema";
import { AuthError, type AuthedUser } from "@/lib/auth";
import { instantMs } from "@/lib/date-range";
import {
  CS_LIMIT_DEFAULT,
  CS_LIMITS_KEY,
  csCutoffMs,
  csEditCutoffMs,
  csLimitLabel,
  resolveCsLimit,
  type CsLimitMap,
} from "@/lib/cs-limits-shared";

/**
 * The server half of the per-casino CS limits (see cs-limits-shared).
 *
 * Leaders and admins are never limited; only the cs_agent role is.
 */

/**
 * The map is one small settings row read on nearly every request a CS makes,
 * so it is held for a few seconds. A leader's change reaches every CS within
 * that, and at once on the instance that saved it.
 */
let cached: { at: number; map: CsLimitMap } | null = null;
const TTL_MS = 15_000;

export async function readCsLimits(): Promise<CsLimitMap> {
  if (cached && Date.now() - cached.at < TTL_MS) return cached.map;
  const [row] = await db.select().from(settings).where(eq(settings.key, CS_LIMITS_KEY));
  const map = ((row?.value as CsLimitMap | undefined) ?? {}) as CsLimitMap;
  cached = { at: Date.now(), map };
  return map;
}

export function forgetCsLimits(): void {
  cached = null;
}

const since = (now: number, hours: number | null) => {
  const ms = csCutoffMs(hours, now);
  return ms === -Infinity ? "-infinity" : new Date(ms).toISOString();
};

/**
 * The view limit as one SQL condition, for a CS reading a list.
 *
 * Each casino keeps its own cutoff, so a CS on two casinos sees three days of
 * one and a month of the other in the same list: `date >= CASE company WHEN …`.
 * A row whose casino is unknown falls back to the default.
 *
 * Returns undefined for anyone who is not a CS, which drizzle's and() skips.
 */
export async function csViewWhere(
  user: AuthedUser,
  companyCol: SQL | unknown,
  dateCol: SQL | unknown,
): Promise<SQL | undefined> {
  if (user.role !== "cs_agent") return undefined;
  const map = await readCsLimits();
  const now = Date.now();
  const fallback = since(now, CS_LIMIT_DEFAULT.view_hours);
  const ids = user.companyIds ?? Object.keys(map).map(Number);
  if (!ids.length) return sql`${dateCol} >= ${fallback}::timestamptz`;
  const whens = ids.map(
    (id) => sql`WHEN ${id}::int THEN ${since(now, resolveCsLimit(map, id).view_hours)}::timestamptz`,
  );
  return sql`${dateCol} >= (CASE ${companyCol} ${sql.join(whens, sql` `)} ELSE ${fallback}::timestamptz END)`;
}

/**
 * Refuse a CS change to a row older than its casino's edit limit.
 *
 * Hiding old rows was never enough on its own: the edit and delete routes took
 * any id in the CS's company, so a September deposit opened by mistake was
 * re-booked on 1 Dec and moved CIMB and the Mega888 kiosk with it.
 *
 * Pass the row's casino, or its player when the row carries only that.
 */
export async function assertCsCanEdit(
  user: AuthedUser,
  row: { companyId?: number | null; playerId?: number | null; createdAt: string | null | undefined },
): Promise<void> {
  if (user.role !== "cs_agent" || !row.createdAt) return;
  let companyId = row.companyId ?? null;
  if (companyId === null && row.playerId) {
    const [p] = await db
      .select({ company: players.company_entity_id })
      .from(players)
      .where(eq(players.player_id, row.playerId));
    companyId = p?.company ?? null;
  }
  const limit = resolveCsLimit(await readCsLimits(), companyId);
  const cutoff = csEditCutoffMs(limit);
  if (cutoff === -Infinity) return;
  const at = instantMs(row.createdAt);
  if (at > 0 && at < cutoff) {
    const reach =
      limit.edit_hours === 0 || csCutoffMs(limit.view_hours) > csCutoffMs(limit.edit_hours)
        ? "this month"
        : `the last ${csLimitLabel(limit.edit_hours)}`;
    throw new AuthError(403, `CS can only change rows from ${reach} — ask a leader to change it`);
  }
}
