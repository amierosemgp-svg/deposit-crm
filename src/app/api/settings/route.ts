import { sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db";
import { settings } from "@/db/schema";
import { AuthError, authErrorResponse, requireWriteUser } from "@/lib/auth";
import { jsonError } from "@/lib/api-helpers";
import { diffFields, logActivity } from "@/lib/activity-log";

const TIME = z.string().regex(/^([01]?\d|2[0-3]):[0-5]\d$/, "Time must be HH:MM");

const schema = z.object({
  transfer_auto_confirm_hours: z.number().int().min(1).max(168).optional(),
  // Smallest withdrawable balance, in RM. 0 disables the check, which is the
  // default so adding this setting changes nothing until someone sets it.
  min_withdrawal_amount: z.number().min(0).max(1_000_000).optional(),
  games: z.array(z.string().min(1)).optional(),
  banks: z.array(z.string().min(1)).optional(),
  // When a rebate day / week / month rolls over, in business time. The
  // Rebates page measures each player's loss between two of these.
  rebate_cutoffs: z
    .object({
      daily: z.object({ time: TIME }),
      weekly: z.object({ weekday: z.number().int().min(0).max(6), time: TIME }),
      monthly: z.object({ day: z.number().int().min(1).max(31), time: TIME }),
    })
    .optional(),
  /**
   * Whether an unapproved browser may sign in. "off" records devices and
   * refuses none — the default, and what an existing database has. Approve
   * the team's real machines first, then switch this on; the other order
   * locks out the whole desk at once.
   */
  device_policy: z.enum(["off", "enforce"]).optional(),
  /**
   * The recommend (referral) bonus rate per casino, {"<company id>": 20}. A
   * casino left out pays the house rate. Sent whole: a casino removed from the
   * map goes back to the house rate. Only the admin's own casinos are read from
   * it; the other main company's rates stay as stored.
   */
  referral_bonus_pct_by_company: z
    .record(z.string().regex(/^\d+$/), z.number().gt(0, "Rate must be above 0").max(100, "Rate can't exceed 100"))
    .optional(),
});

const KEYS = [
  "transfer_auto_confirm_hours",
  "min_withdrawal_amount",
  "games",
  "banks",
  "rebate_cutoffs",
  "device_policy",
  "referral_bonus_pct_by_company",
] as const;

/** PATCH /api/settings — super_admin edits system configuration. */
export async function PATCH(request: Request) {
  try {
    const user = await requireWriteUser();
    if (user.role !== "super_admin") {
      throw new AuthError(403, "Only the super admin edits system settings");
    }
    const parsed = schema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) {
      return jsonError(parsed.error.issues[0]?.message ?? "Invalid payload");
    }
    const patch = parsed.data;
    const nowIso = new Date().toISOString();

    // Read the old values first — after the upsert there is nothing to diff
    // against, and "settings changed" without the numbers is not an audit.
    const before = Object.fromEntries(
      (await db.select().from(settings)).map((r) => [r.key, r.value]),
    );

    if (patch.referral_bonus_pct_by_company && user.companyIds !== null) {
      const mine = new Set(user.companyIds.map(String));
      const stored = (before.referral_bonus_pct_by_company ?? {}) as Record<string, number>;
      patch.referral_bonus_pct_by_company = Object.fromEntries([
        ...Object.entries(stored).filter(([id]) => !mine.has(id)),
        ...Object.entries(patch.referral_bonus_pct_by_company).filter(([id]) => mine.has(id)),
      ]);
    }

    for (const key of KEYS) {
      const value = patch[key];
      if (value === undefined) continue;
      await db
        .insert(settings)
        .values({ key, value, updated_at: nowIso })
        .onConflictDoUpdate({
          target: settings.key,
          set: { value: sql`excluded.value`, updated_at: nowIso },
        });
    }

    const changes = diffFields(before, patch);
    if (changes.length) {
      await logActivity({
        category: "settings",
        action: "settings.updated",
        summary: `System settings changed: ${changes.map((c) => c.field).join(", ")}`,
        actor: user,
        targetType: "settings",
        targetLabel: changes.map((c) => c.field).join(", ").slice(0, 120),
        changes,
      });
    }

    const rows = await db.select().from(settings);
    return Response.json({
      settings: Object.fromEntries(rows.map((r) => [r.key, r.value])),
    });
  } catch (e) {
    return authErrorResponse(e) ?? (console.error(e), jsonError("Server error", 500));
  }
}
