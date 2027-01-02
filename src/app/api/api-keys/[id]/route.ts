import { eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db";
import { apiKeys, entities } from "@/db/schema";
import { AuthError, authErrorResponse, requireUser } from "@/lib/auth";
import { jsonError } from "@/lib/api-helpers";
import { describeChanges, diffFields, logActivity } from "@/lib/activity-log";

function requireAdmin(user: Awaited<ReturnType<typeof requireUser>>) {
  if (user.role !== "super_admin") {
    throw new AuthError(403, "Only the super admin manages API keys");
  }
}

/** A key of the admin's own casinos, or an older one with no casino. Another group's answers as if it didn't exist. */
async function loadKey(user: Awaited<ReturnType<typeof requireUser>>, id: number) {
  const [key] = await db.select().from(apiKeys).where(eq(apiKeys.key_id, id));
  const theirs =
    key &&
    (key.company_entity_id === null ||
      user.companyIds === null ||
      user.companyIds.includes(key.company_entity_id));
  if (!theirs) throw new AuthError(404, "Key not found");
  return key;
}

const patchSchema = z.object({
  label: z.string().min(2).max(80).optional(),
  status: z.enum(["active", "inactive"]).optional(), // inactive = revoked
  allowed_ips: z.array(z.string()).nullable().optional(),
  // Re-scope a key already handed out to another of the admin's casinos. Saves
  // re-issuing the key to the bot team. Null is refused below, unless the key
  // has no casino already.
  company_entity_id: z.number().int().positive().nullable().optional(),
});

/** PATCH /api/api-keys/:id — rename, revoke/reactivate, set IP allowlist, set casino scope. */
export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const user = await requireUser();
    requireAdmin(user);
    const { id } = await params;
    const parsed = patchSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return jsonError("Invalid payload");
    const patch = parsed.data;

    const before = await loadKey(user, Number(id));
    if (patch.company_entity_id === null && before.company_entity_id !== null) {
      return jsonError("Pick the casino this key is for");
    }

    if (patch.company_entity_id != null) {
      if (user.companyIds !== null && !user.companyIds.includes(patch.company_entity_id)) {
        throw new AuthError(403, "That casino isn't one of yours");
      }
      const [company] = await db
        .select({ type: entities.entity_type })
        .from(entities)
        .where(eq(entities.entity_id, patch.company_entity_id));
      if (!company || company.type !== "company") {
        return jsonError("Scope must be a casino (company entity)");
      }
    }

    const [updated] = await db
      .update(apiKeys)
      .set({
        ...(patch.label !== undefined ? { label: patch.label } : {}),
        ...(patch.status !== undefined ? { status: patch.status } : {}),
        ...(patch.allowed_ips !== undefined
          ? { allowed_ips: patch.allowed_ips?.length ? patch.allowed_ips : null }
          : {}),
        ...(patch.company_entity_id !== undefined
          ? { company_entity_id: patch.company_entity_id }
          : {}),
      })
      .where(eq(apiKeys.key_id, Number(id)))
      .returning({
        key_id: apiKeys.key_id,
        label: apiKeys.label,
        hint: apiKeys.hint,
        status: apiKeys.status,
        allowed_ips: apiKeys.allowed_ips,
        company_entity_id: apiKeys.company_entity_id,
        last_used_at: apiKeys.last_used_at,
        created_at: apiKeys.created_at,
      });
    if (!updated) return jsonError("Key not found", 404);

    const changes = diffFields(before, patch);
    if (changes.length) {
      await logActivity({
        category: "api_key",
        action:
          patch.status && patch.status !== before.status
            ? `api_key.${patch.status === "active" ? "reactivated" : "revoked"}`
            : "api_key.updated",
        summary: `API key "${updated.label}" — ${describeChanges(changes)}`,
        actor: user,
        companyEntityId: updated.company_entity_id,
        targetType: "api_key",
        targetId: updated.key_id,
        targetLabel: updated.label,
        changes,
      });
    }

    return Response.json({ apiKey: updated });
  } catch (e) {
    return authErrorResponse(e) ?? (console.error(e), jsonError("Server error", 500));
  }
}

/** DELETE /api/api-keys/:id — permanently remove a key. */
export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const user = await requireUser();
    requireAdmin(user);
    const { id } = await params;
    const before = await loadKey(user, Number(id));
    await db.delete(apiKeys).where(eq(apiKeys.key_id, Number(id)));

    await logActivity({
      category: "api_key",
      action: "api_key.deleted",
      summary: `API key "${before.label}" deleted (${before.hint})`,
      actor: user,
      companyEntityId: before.company_entity_id,
      targetType: "api_key",
      targetId: before.key_id,
      targetLabel: before.label,
      context: { hint: before.hint },
    });

    return Response.json({ ok: true });
  } catch (e) {
    return authErrorResponse(e) ?? (console.error(e), jsonError("Server error", 500));
  }
}
