import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db";
import { entities, settings } from "@/db/schema";
import { AuthError, authErrorResponse, requireWriteUser } from "@/lib/auth";
import { jsonError } from "@/lib/api-helpers";
import { logActivity } from "@/lib/activity-log";
import { forgetCsLimits, readCsLimits } from "@/lib/cs-limits";
import { CS_LIMITS_KEY, csEditFits, csLimitLabel, resolveCsLimit } from "@/lib/cs-limits-shared";

const hours = z.number().int().min(0).max(24 * 366).nullable(); // 0 = this month
const schema = z.object({
  company_id: z.number().int().positive(),
  view_hours: hours,
  edit_hours: hours,
});

/**
 * PUT /api/settings/cs-limits — set one casino's CS limits: how far back its
 * CS desk sees, and how far back it may still edit.
 *
 * A leader sets their own casinos; the super admin any. One casino per call,
 * merged into the map in SQL, so two leaders saving at once never overwrite
 * each other's casinos.
 */
export async function PUT(request: Request) {
  try {
    const user = await requireWriteUser();
    if (user.role !== "super_admin" && user.role !== "company_leader") {
      throw new AuthError(403, "Only a leader or the super admin sets CS limits");
    }
    const parsed = schema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return jsonError(parsed.error.issues[0]?.message ?? "Invalid payload");
    const { company_id, view_hours, edit_hours } = parsed.data;

    if (!csEditFits(view_hours, edit_hours)) {
      return jsonError("CS can't edit further back than they can see — shorten the edit limit");
    }
    if (user.role !== "super_admin" && !(user.companyIds ?? []).includes(company_id)) {
      throw new AuthError(403, "That casino isn't one of yours");
    }
    const [casino] = await db
      .select({ name: entities.name })
      .from(entities)
      .where(and(eq(entities.entity_id, company_id), eq(entities.entity_type, "company")));
    if (!casino) return jsonError("Casino not found", 404);

    const before = resolveCsLimit(await readCsLimits(), company_id);
    const entry = { [String(company_id)]: { view_hours, edit_hours } };
    await db
      .insert(settings)
      .values({ key: CS_LIMITS_KEY, value: entry })
      .onConflictDoUpdate({
        target: settings.key,
        set: {
          value: sql`coalesce(${settings.value}, '{}'::jsonb) || excluded.value`,
          updated_at: sql`now()`,
        },
      });
    forgetCsLimits();

    const changes = [
      { field: "cs_view", from: csLimitLabel(before.view_hours), to: csLimitLabel(view_hours) },
      { field: "cs_edit", from: csLimitLabel(before.edit_hours), to: csLimitLabel(edit_hours) },
    ].filter((c) => c.from !== c.to);
    if (changes.length) {
      await logActivity({
        category: "settings",
        action: "settings.cs_limits",
        summary: `${casino.name}: CS see ${csLimitLabel(view_hours)}, edit ${csLimitLabel(edit_hours)}`,
        actor: user,
        companyEntityId: company_id,
        targetType: "settings",
        targetLabel: casino.name,
        changes,
      });
    }

    return Response.json({ ok: true, limits: await readCsLimits() });
  } catch (e) {
    return authErrorResponse(e) ?? (console.error(e), jsonError("Server error", 500));
  }
}
