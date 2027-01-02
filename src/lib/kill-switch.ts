import { eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { settings } from "@/db/schema";

/**
 * Emergency kill switch — the operator's own panic button.
 *
 * When active:
 *  - every /api/bot/* request is refused with 410 and a wipe instruction, so
 *    each agent learns on its next poll to stop, clear its local credentials/
 *    config/data, close its browser and not reconnect (agents poll; the CRM
 *    cannot push, so "on next poll" is as immediate as it gets);
 *  - every CRM session issued before the switch was thrown is invalid
 *    (session_epoch), so all humans are signed out and must log in again.
 *
 * Releasing the switch re-opens the bot API. Sessions stay invalidated —
 * epoch bumps are one-way; people just sign in again.
 */

export const KILL_SWITCH_KEY = "kill_switch";
export const SESSION_EPOCH_KEY = "session_epoch";

export type KillSwitchState = {
  active: boolean;
  activated_at?: string;
  activated_by?: string;
  released_at?: string;
  released_by?: string;
};

export async function getKillSwitch(): Promise<KillSwitchState> {
  const [row] = await db
    .select()
    .from(settings)
    .where(eq(settings.key, KILL_SWITCH_KEY));
  return (row?.value as KillSwitchState | undefined) ?? { active: false };
}

/** Sessions minted before this instant (ms epoch) are dead. 0 = never bumped. */
export async function getSessionEpoch(): Promise<number> {
  const [row] = await db
    .select()
    .from(settings)
    .where(eq(settings.key, SESSION_EPOCH_KEY));
  return typeof row?.value === "number" ? row.value : 0;
}

export async function setSetting(key: string, value: unknown): Promise<void> {
  await db
    .insert(settings)
    .values({ key, value })
    .onConflictDoUpdate({
      target: settings.key,
      set: { value, updated_at: sql`now()` },
    });
}

/** The body every gated bot request receives — the agent's wipe order. */
export const KILL_RESPONSE_BODY = {
  error: "Emergency kill switch is active",
  kill_switch: true,
  instructions: [
    "stop_all_work",
    "wipe_local_credentials",
    "wipe_local_config_and_data",
    "clear_browser_cache_cookies",
    "close_all_browser_windows",
    "log_out_everywhere",
    "do_not_reconnect",
  ],
} as const;

/**
 * Per-casino kill switches, by casino (company entity) id.
 *
 * A group's switch below stops every casino in it at once. Most emergencies are one
 * casino's — its bot compromised, its desk's logins leaked — and stopping the
 * whole house for that was too blunt. A casino's switch refuses only the bot
 * keys held to that casino (keys are casino-scoped, see bot-auth) and signs
 * out only that casino's CS desk. Leaders and admins stay signed in: a leader
 * running several casinos is usually who pressed it.
 *
 * A full-access key (no casino) is stopped only by a whole group's switch.
 */
export const KILL_CASINOS_KEY = "kill_switch_casinos";
export const CASINO_EPOCH_KEY = "session_epoch_casinos";

/**
 * A main company's own switch, by its entity id: what "All casinos" throws.
 * It stops every bot key of that group's casinos and signs out everyone in the
 * group, and leaves the other main company running. Nothing throws the global
 * switch at the top of this file any more; it is still obeyed and released.
 *
 * A key with no casino reaches every group, so any group's stop stops it.
 */
export const KILL_GROUPS_KEY = "kill_switch_groups";
export const GROUP_EPOCH_KEY = "session_epoch_groups";

export async function getGroupKills(): Promise<Record<string, KillSwitchState>> {
  const [row] = await db.select().from(settings).where(eq(settings.key, KILL_GROUPS_KEY));
  return (row?.value as Record<string, KillSwitchState> | undefined) ?? {};
}

/** Sessions of a group minted before its epoch (ms) are dead. */
export async function getGroupEpochs(): Promise<Record<string, number>> {
  const [row] = await db.select().from(settings).where(eq(settings.key, GROUP_EPOCH_KEY));
  return (row?.value as Record<string, number> | undefined) ?? {};
}

/** The main company at the top of this entity's tree. */
export async function mainCompanyOf(entityId: number): Promise<number | null> {
  const { rows } = await db.execute<{ id: number }>(sql`
    WITH RECURSIVE up AS (
      SELECT entity_id, parent_entity_id, entity_type FROM entities WHERE entity_id = ${entityId}
      UNION
      SELECT e.entity_id, e.parent_entity_id, e.entity_type
        FROM entities e JOIN up ON e.entity_id = up.parent_entity_id)
    SELECT entity_id AS id FROM up WHERE entity_type = 'main_company'`);
  return rows[0]?.id ?? null;
}

export async function getCasinoKills(): Promise<Record<string, KillSwitchState>> {
  const [row] = await db.select().from(settings).where(eq(settings.key, KILL_CASINOS_KEY));
  return (row?.value as Record<string, KillSwitchState> | undefined) ?? {};
}

/** CS sessions at a casino minted before its epoch (ms) are dead. */
export async function getCasinoEpochs(): Promise<Record<string, number>> {
  const [row] = await db.select().from(settings).where(eq(settings.key, CASINO_EPOCH_KEY));
  return (row?.value as Record<string, number> | undefined) ?? {};
}
