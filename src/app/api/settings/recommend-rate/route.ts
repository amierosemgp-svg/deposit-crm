import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db";
import { entities, players, referralBonuses, settings } from "@/db/schema";
import { AuthError, authErrorResponse, requireWriteUser } from "@/lib/auth";
import { jsonError } from "@/lib/api-helpers";
import { logActivity } from "@/lib/activity-log";
import { bonusOn } from "@/lib/bonus-math";
import { REFERRAL_PCT_BY_COMPANY_KEY, referralPercentage } from "@/lib/referral";

const schema = z.object({
  company_id: z.number().int().positive(),
  // null = no rate of its own: the casino pays the house rate.
  pct: z.number().gt(0, "Rate must be above 0").max(100, "Rate can't exceed 100").nullable(),
});

/**
 * PUT /api/settings/recommend-rate — set one casino's recommend bonus rate.
 *
 * A leader or a super admin sets their own casinos. One casino per call, merged
 * into the map in SQL, so two leaders saving at once never overwrite each
 * other's casinos.
 *
 * Bonuses still waiting to be handed out move to the new rate in the same
 * transaction. One already handed out keeps its own: the credit has moved.
 */
export async function PUT(request: Request) {
  try {
    const user = await requireWriteUser();
    if (user.role !== "super_admin" && user.role !== "company_leader") {
      throw new AuthError(403, "Only a leader or the super admin sets the recommend rate");
    }
    const parsed = schema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return jsonError(parsed.error.issues[0]?.message ?? "Invalid payload");
    const { company_id, pct } = parsed.data;

    if (user.companyIds !== null && !user.companyIds.includes(company_id)) {
      throw new AuthError(403, "That casino isn't one of yours");
    }
    const [casino] = await db
      .select({ name: entities.name })
      .from(entities)
      .where(and(eq(entities.entity_id, company_id), eq(entities.entity_type, "company")));
    if (!casino) return jsonError("Casino not found", 404);

    const id = String(company_id);
    const { before, after, moved } = await db.transaction(async (txn) => {
      const before = await referralPercentage(txn, company_id);
      await txn
        .insert(settings)
        .values({ key: REFERRAL_PCT_BY_COMPANY_KEY, value: pct === null ? {} : { [id]: pct } })
        .onConflictDoUpdate({
          target: settings.key,
          set: {
            value: sql`(coalesce(${settings.value}, '{}'::jsonb) - ${id}::text) || excluded.value`,
            updated_at: sql`now()`,
          },
        });
      const after = await referralPercentage(txn, company_id);

      const pending = await txn
        .select({
          bonus_id: referralBonuses.bonus_id,
          deposit_amount: referralBonuses.deposit_amount,
          bonus_percentage: referralBonuses.bonus_percentage,
        })
        .from(referralBonuses)
        .where(
          and(
            eq(referralBonuses.status, "pending"),
            inArray(
              referralBonuses.downline_player_id,
              txn.select({ id: players.player_id }).from(players).where(eq(players.company_entity_id, company_id)),
            ),
          ),
        )
        .for("update");
      const stale = pending.filter((b) => b.bonus_percentage !== after);
      for (const b of stale) {
        await txn
          .update(referralBonuses)
          .set({ bonus_percentage: after, bonus_amount: bonusOn(b.deposit_amount, after) })
          .where(eq(referralBonuses.bonus_id, b.bonus_id));
      }
      return { before, after, moved: stale.length };
    });

    if (before !== after || moved) {
      await logActivity({
        category: "settings",
        action: "settings.recommend_rate",
        summary: `${casino.name}: recommend bonus ${after}%${moved ? `, ${moved} pending recalculated` : ""}`,
        actor: user,
        companyEntityId: company_id,
        targetType: "settings",
        targetLabel: casino.name,
        changes: [{ field: "recommend_rate", from: before, to: after }],
      });
    }

    return Response.json({ ok: true, rate: after, recalculated: moved });
  } catch (e) {
    return authErrorResponse(e) ?? (console.error(e), jsonError("Server error", 500));
  }
}
