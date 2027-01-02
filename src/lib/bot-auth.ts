import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { apiKeys } from "@/db/schema";
import {
  KILL_RESPONSE_BODY,
  getCasinoKills,
  getGroupKills,
  getKillSwitch,
  mainCompanyOf,
} from "@/lib/kill-switch";

export type BotAuthResult =
  | {
      ok: true;
      keyId: number;
      label: string;
      /** When set, the key only sees this company's data. null = full access. */
      companyId: number | null;
    }
  | { ok: false; response: Response };

/**
 * Authenticate an agent request via the X-API-Key header.
 * Optionally enforces the key's IP allowlist (when configured).
 */
export async function requireBotKey(request: Request): Promise<BotAuthResult> {
  return requireApiKey(request, "bot");
}

/** The same key check for either kind of key; see apiKeys.scope. */
export async function requireApiKey(
  request: Request,
  scope: "bot" | "support_read",
): Promise<BotAuthResult> {
  // Emergency kill switch: the whole bot API answers with the wipe order —
  // even to valid keys — so every agent learns to stop and self-clean on its
  // very next poll, whatever endpoint that happens to be.
  const [kill, groups] = await Promise.all([getKillSwitch(), getGroupKills()]);
  if (kill.active) {
    return {
      ok: false,
      response: Response.json(KILL_RESPONSE_BODY, { status: 410 }),
    };
  }

  const raw =
    request.headers.get("x-api-key") ??
    request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
  if (!raw) {
    return {
      ok: false,
      response: Response.json(
        { error: "Missing API key (X-API-Key header)" },
        { status: 401 },
      ),
    };
  }

  const hash = createHash("sha256").update(raw).digest("hex");
  const [key] = await db.select().from(apiKeys).where(eq(apiKeys.key_hash, hash));

  if (!key || key.status !== "active") {
    return {
      ok: false,
      response: Response.json({ error: "Invalid API key" }, { status: 401 }),
    };
  }

  // A read-only support key must never reach the agent API, which moves money
  // — and an agent key has no business in the support API.
  if (key.scope !== scope) {
    return {
      ok: false,
      response: Response.json(
        { error: "This API key is not allowed to use this API" },
        { status: 403 },
      ),
    };
  }

  if (key.allowed_ips && key.allowed_ips.length > 0) {
    const ip =
      request.headers.get("x-vercel-forwarded-for")?.split(",")[0]?.trim() ??
      request.headers.get("x-real-ip") ??
      request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ??
      "";
    if (!key.allowed_ips.includes(ip)) {
      return {
        ok: false,
        response: Response.json(
          { error: `IP ${ip || "unknown"} not allowed for this key` },
          { status: 403 },
        ),
      };
    }
  }

  // The switch for every casino of a main company: the same wipe order, for
  // that group's keys. A key with no casino reaches them too, so it stops.
  const stopped = Object.entries(groups).filter(([, g]) => g.active);
  if (stopped.length) {
    const group = key.company_entity_id === null ? null : await mainCompanyOf(key.company_entity_id);
    if (group === null || stopped.some(([id]) => id === String(group))) {
      return {
        ok: false,
        response: Response.json(KILL_RESPONSE_BODY, { status: 410 }),
      };
    }
  }

  // This key's casino has its own switch thrown: the same wipe order, for
  // this casino's agents only.
  if (key.company_entity_id != null) {
    const casino = (await getCasinoKills())[String(key.company_entity_id)];
    if (casino?.active) {
      return {
        ok: false,
        response: Response.json(
          { ...KILL_RESPONSE_BODY, casino_id: key.company_entity_id },
          { status: 410 },
        ),
      };
    }
  }

  // Fire-and-forget usage stamp
  db.update(apiKeys)
    .set({ last_used_at: new Date().toISOString() })
    .where(eq(apiKeys.key_id, key.key_id))
    .then(
      () => {},
      () => {},
    );

  return {
    ok: true,
    keyId: key.key_id,
    label: key.label,
    companyId: key.company_entity_id ?? null,
  };
}
