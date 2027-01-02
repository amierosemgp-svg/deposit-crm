import bcrypt from "bcryptjs";
import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db";
import { entities, users } from "@/db/schema";
import { AuthError, authErrorResponse, requireWriteUser } from "@/lib/auth";
import { jsonError } from "@/lib/api-helpers";
import { logActivity } from "@/lib/activity-log";

const schema = z.object({
  full_name: z.string().min(1),
  company_name: z.string().min(1).optional(), // optionally spin up their first company
  username: z.string().min(2).regex(/^[a-z0-9_]+$/i, "Letters, numbers, underscores only"),
  email: z.string().email(),
  password: z.string().min(8),
  // Cash on hand at onboarding, like a bank account's opening balance.
  opening_cash: z.number().nonnegative(),
});

/**
 * POST /api/team/leader — super_admin adds a leader (shareholder).
 * Creates the leader entity under the admin's own main company + the company_leader user,
 * and optionally their first company.
 */
export async function POST(request: Request) {
  try {
    const user = await requireWriteUser();
    if (user.role !== "super_admin") {
      throw new AuthError(403, "Only the super admin can add leaders");
    }
    const parsed = schema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) {
      return jsonError(parsed.error.issues[0]?.message ?? "Invalid payload");
    }
    const body = parsed.data;

    const [main] = await db
      .select()
      .from(entities)
      .where(
        and(
          eq(entities.entity_type, "main_company"),
          user.ownedEntityIds === null ? undefined : inArray(entities.entity_id, user.ownedEntityIds),
        ),
      );
    if (!main) return jsonError("Main company entity missing", 500);

    const result = await db.transaction(async (txn) => {
      const [leaderEntity] = await txn
        .insert(entities)
        .values({
          parent_entity_id: main.entity_id,
          entity_type: "leader",
          name: body.full_name,
        })
        .returning();
      if (body.company_name) {
        await txn.insert(entities).values({
          parent_entity_id: leaderEntity.entity_id,
          entity_type: "company",
          name: body.company_name,
        });
      }
      const [created] = await txn
        .insert(users)
        .values({
          username: body.username.toLowerCase(),
          email: body.email.toLowerCase(),
          full_name: body.full_name,
          password_hash: await bcrypt.hash(body.password, 10),
          role: "company_leader",
          entity_id: leaderEntity.entity_id,
          opening_cash: body.opening_cash,
          opening_cash_at: new Date().toISOString(),
        })
        .returning();
      return created;
    });

    await logActivity({
      category: "user",
      action: "user.created",
      summary: `Leader "${result.username}" (${result.full_name}) added${body.company_name ? ` with company ${body.company_name}` : ""}`,
      actor: user,
      // A leader sits above any single company, so this is a system-level row.
      companyEntityId: null,
      targetType: "user",
      targetId: result.user_id,
      targetLabel: result.username,
      context: {
        role: "company_leader",
        email: result.email,
        company: body.company_name ?? null,
        opening_cash: body.opening_cash,
      },
    });

    const { password_hash: _h, ...safe } = result;
    return Response.json({ user: safe }, { status: 201 });
  } catch (e) {
    const authRes = authErrorResponse(e);
    if (authRes) return authRes;
    if (e instanceof Error && e.message.includes("duplicate")) {
      return jsonError("Username or email already exists", 409);
    }
    console.error(e);
    return jsonError("Server error", 500);
  }
}
