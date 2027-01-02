import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db";
import { entities } from "@/db/schema";
import { logActivity } from "@/lib/activity-log";
import { AuthError, authErrorResponse, requireUser, requireWriteUser } from "@/lib/auth";
import { jsonError } from "@/lib/api-helpers";
import { MONTH_RE } from "@/lib/monthly-sheet";
import { loadMonthlySheet } from "@/lib/monthly-sheet-data";

/**
 * GET /api/reports/monthly-sheet?leader=<entity id>&month=YYYY-MM
 *
 * The figures behind the boss's monthly close sheet for one leader
 * (lib/monthly-sheet-data.ts); the page lays them out (lib/monthly-sheet.ts).
 * Super admin only, and only leaders of their own main company: anyone else's
 * answers exactly as one that does not exist.
 */
export async function GET(request: Request) {
  try {
    const user = await requireUser();
    if (user.role !== "super_admin") {
      throw new AuthError(403, "Only the super admin can open the monthly sheet");
    }

    const url = new URL(request.url);
    const month = url.searchParams.get("month") ?? "";
    const leaderId = Number(url.searchParams.get("leader"));
    if (!MONTH_RE.test(month)) return jsonError("month must be YYYY-MM");
    if (!Number.isInteger(leaderId) || leaderId <= 0) return jsonError("leader is required");

    const mine = user.ownedEntityIds === null || user.ownedEntityIds.includes(leaderId);
    const data = mine ? await loadMonthlySheet(db, leaderId, month, user.companyIds) : null;
    if (!data) return jsonError("Leader not found", 404);
    return Response.json(data);
  } catch (e) {
    return authErrorResponse(e) ?? (console.error(e), jsonError("Server error", 500));
  }
}

const patchSchema = z.object({
  casino_id: z.number().int().positive(),
  costing_pct: z.number().min(0).max(100).nullable(),
});

/**
 * PATCH /api/reports/monthly-sheet — a casino's own costing %, or null for the
 * house rate per game. Here and not on /api/entities, because whole entity
 * rows go to leaders, CS and the agent bot.
 */
export async function PATCH(request: Request) {
  try {
    const user = await requireWriteUser();
    if (user.role !== "super_admin") {
      throw new AuthError(403, "Only the super admin sets costing");
    }
    const parsed = patchSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return jsonError("Costing must be 0 to 100, or empty for the house rates");
    const { casino_id, costing_pct } = parsed.data;
    if (user.companyIds !== null && !user.companyIds.includes(casino_id)) {
      return jsonError("Casino not found", 404);
    }
    const [casino] = await db
      .select({ name: entities.name, costing_pct: sql<number | null>`costing_pct::float8` })
      .from(entities)
      .where(and(eq(entities.entity_id, casino_id), eq(entities.entity_type, "company")));
    if (!casino) return jsonError("Casino not found", 404);

    if (casino.costing_pct !== costing_pct) {
      await db.execute(sql`UPDATE entities SET costing_pct = ${costing_pct} WHERE entity_id = ${casino_id}`);
      const say = (v: number | null) => (v === null ? "by game" : `${v}%`);
      await logActivity({
        category: "settings",
        action: "settings.costing",
        summary: `${casino.name}: costing ${say(casino.costing_pct)} → ${say(costing_pct)}`,
        actor: user,
        // No companyEntityId: that would show the line to the casino's leader.
        targetType: "entity",
        targetId: casino_id,
        targetLabel: casino.name,
        changes: [{ field: "costing_pct", from: casino.costing_pct, to: costing_pct }],
      });
    }
    return Response.json({ ok: true });
  } catch (e) {
    return authErrorResponse(e) ?? (console.error(e), jsonError("Server error", 500));
  }
}
