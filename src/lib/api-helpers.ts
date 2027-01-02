import { and, eq, inArray, isNull, lt, or, sql, type SQL } from "drizzle-orm";
import { releaseFailedCreditIn } from "@/lib/failed-credit-in";
import { db } from "@/db";
import {
  bankAccounts,
  bankTransfers,
  deposits,
  entities,
  botEvents,
  gameTransfers,
  settings,
  transactions,
  users,
} from "@/db/schema";
import { AuthError, type AuthedUser } from "./auth";
import {
  IN_FLIGHT_TRANSFER_STATUSES,
  MAX_TRANSFER_ATTEMPTS,
  STUCK_TRANSFER_MS,
} from "./types";

export function jsonError(message: string, status = 400) {
  return Response.json({ error: message }, { status });
}

/**
 * Is this a Postgres unique-violation?
 *
 * Checked through `cause` as well as on the error itself: drizzle wraps driver
 * errors in a DrizzleQueryError, so the pg error code is one level down and a
 * plain `e.code === "23505"` silently never matches — a 409 turns into a 500.
 */
export function isUniqueViolation(e: unknown): boolean {
  const codeOf = (x: unknown) => (x as { code?: string } | null | undefined)?.code;
  return (
    codeOf(e) === "23505" ||
    codeOf((e as { cause?: unknown } | null | undefined)?.cause) === "23505"
  );
}

/**
 * Refuse unless this user may delete a row someone recorded by hand: whoever
 * recorded it, an admin of the row's group, or the leader who runs the
 * recorder's CS desk.
 *
 * `inScope` is whether the row itself belongs to the admin or leader. It is not
 * asked of CS: a desk works every casino of its company, so its being theirs
 * doesn't make each row it keyed theirs. Inside a transaction pass it as `on`.
 */
export async function assertMayRemove(
  user: AuthedUser,
  recordedByUserId: number | null,
  inScope: boolean,
  on: Pick<typeof db, "select"> = db,
): Promise<void> {
  if (recordedByUserId === user.user_id || (user.role === "super_admin" && inScope)) return;
  if (user.role === "company_leader" && inScope && recordedByUserId !== null) {
    const [desk] = await on
      .select({ casino: entities.parent_entity_id })
      .from(users)
      .innerJoin(entities, eq(entities.entity_id, users.entity_id))
      .where(and(eq(users.user_id, recordedByUserId), eq(users.role, "cs_agent")));
    if (desk?.casino && user.companyIds?.includes(desk.casino)) return;
  }
  throw new AuthError(403, "Only the person who recorded it, their leader, or an admin can remove it");
}

/** SQL filter for deposit visibility under the user's scope. */
export function depositScopeFilter(user: AuthedUser): SQL | undefined {
  if (user.companyIds === null) return undefined;
  if (!user.companyIds.length) return isNull(deposits.company_entity_id);
  return or(
    inArray(deposits.company_entity_id, user.companyIds),
    isNull(deposits.company_entity_id),
  );
}

/** Entity IDs whose bank accounts / players / BO accounts the user can see. */
/** Every company a leader holds; falls back to the one they sit on. */
const leaderEntitiesOf = (user: AuthedUser): number[] =>
  user.leaderEntityIds?.length ? user.leaderEntityIds : [user.entity_id];

export async function visibleEntityIds(user: AuthedUser): Promise<number[] | null> {
  if (user.companyIds === null) return null; // unrestricted
  // super_admin / viewer: their whole organisation, main company and leaders
  // included — an account can hang off any of those, not only a company.
  if (user.role === "super_admin" || user.role === "viewer") {
    return user.ownedEntityIds ?? user.companyIds;
  }
  if (user.role === "company_leader") {
    // Every company they hold, not just the one they sit on.
    return [...leaderEntitiesOf(user), ...user.companyIds];
  }
  return user.companyIds; // cs_agent: every casino their company runs
}

/**
 * Entities whose bank accounts a user may move money between — bank transfers
 * and leader settlements.
 *
 * Wider than visibleEntityIds for a CS agent only. Their desk backs up one
 * casino from another (a CTC top-up) and records the leaders settling up, and
 * both name accounts across the whole company that owns their casino: the
 * company itself and every casino under it. That is the same family
 * transferAllowed lets money move within. Everyone else is unchanged.
 */
export async function transferEntityIds(user: AuthedUser): Promise<number[] | null> {
  const visible = await visibleEntityIds(user);
  if (user.role !== "cs_agent" || visible === null) return visible;
  const all = await db
    .select({
      id: entities.entity_id,
      parent: entities.parent_entity_id,
      type: entities.entity_type,
    })
    .from(entities);
  const parents = new Set(
    all
      .filter((e) => visible.includes(e.id) && e.parent !== null)
      .map((e) => e.parent!)
      .filter((id) => all.some((e) => e.id === id && e.type === "leader")),
  );
  const family = all.filter(
    (e) => parents.has(e.id) || (e.parent !== null && parents.has(e.parent) && e.type === "company"),
  );
  return [...new Set([...visible, ...family.map((e) => e.id)])];
}

/**
 * Entities whose leaders a user may name on a leader settlement.
 *
 * A CS desk records the leaders settling up across the whole house — any two
 * leaders under its main company, not just the one that owns its casino. So
 * for a CS agent this is the main company's entire tree; everyone else keeps
 * transferEntityIds. Which bank accounts a CS desk may name stays narrower:
 * transferEntityIds still decides that.
 */
export async function leaderTransferEntityIds(user: AuthedUser): Promise<number[] | null> {
  if (user.role !== "cs_agent") return transferEntityIds(user);
  return organisationEntityIds(user);
}

/**
 * Which leader settlements a user may READ — narrower than who they may name.
 *
 * A CS desk names any leader in the house (leaderTransferEntityIds), but its
 * list shows only settlements touching its own company — the company that owns
 * its casino and the casinos under it — plus any it recorded itself. Reading
 * with the naming scope put every other company's settlements, a leader moving
 * money between their own accounts included, on every desk in the house.
 * Everyone else reads what they could already name.
 *
 * `from` / `to` / `createdBy` are the row's columns, so the list and the
 * worksheet can share it whatever they alias the table as.
 */
export async function leaderTransferReadFilter(
  user: AuthedUser,
  cols: { from: SQL; to: SQL; createdBy: SQL; fromCompany: SQL; toCompany: SQL },
): Promise<SQL> {
  const scope =
    user.role === "cs_agent" ? await transferEntityIds(user) : await leaderTransferEntityIds(user);
  if (scope === null) return sql`true`;
  const mine = user.role === "cs_agent" ? sql` OR ${cols.createdBy} = ${user.user_id}` : sql``;
  if (!scope.length) return user.role === "cs_agent" ? sql`(${cols.createdBy} = ${user.user_id})` : sql`false`;
  const ids = sql.join(scope.map((id) => sql`${id}`), sql`, `);
  /**
   * An end that names its casino is seen by that casino only. One person can
   * hold many groups, and matching on the person put a Fishingstar payment to
   * Jeffery on all seven of his groups' sheets.
   *
   * An end with no casino — every row keyed before the column existed — falls
   * back to the person: the company they sit on or hold.
   */
  return sql`(${cols.fromCompany} IN (${ids}) OR ${cols.toCompany} IN (${ids}) OR EXISTS (
    SELECT 1 FROM users u
     WHERE ((u.user_id = ${cols.from} AND ${cols.fromCompany} IS NULL)
            OR (u.user_id = ${cols.to} AND ${cols.toCompany} IS NULL))
       AND (u.entity_id IN (${ids})
            OR EXISTS (SELECT 1 FROM leader_memberships m
                        WHERE m.user_id = u.user_id AND m.leader_entity_id IN (${ids}))))${mine})`;
}

/**
 * Every entity under the main company this user belongs to — the whole house.
 * Used to name leaders on a settlement: a desk or a leader settles with any
 * leader in the organisation, not only those of its own company.
 */
export async function organisationEntityIds(user: AuthedUser): Promise<number[]> {
  const all = await db
    .select({ id: entities.entity_id, parent: entities.parent_entity_id })
    .from(entities);
  const byId = new Map(all.map((e) => [e.id, e]));
  // Up to the root of this desk's own tree; the bound stops a parent cycle.
  let root = byId.get(user.entity_id);
  for (let hops = 0; root?.parent && hops < 20; hops++) root = byId.get(root.parent) ?? root;
  if (!root) return [];
  const tree = new Set<number>([root.id]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const e of all) {
      if (e.parent !== null && tree.has(e.parent) && !tree.has(e.id)) {
        tree.add(e.id);
        grew = true;
      }
    }
  }
  return [...tree];
}

/** Full entity subtree visible to the user (for hierarchy page). */
export async function visibleEntityTree(user: AuthedUser) {
  const all = await db.select().from(entities);
  if (user.companyIds === null) return all;

  const roots =
    user.role === "super_admin" || user.role === "viewer"
      ? (user.ownedEntityIds ?? [...user.companyIds])
      : user.role === "company_leader"
        // Every company they hold *and* every casino those run. A casino shared
        // with another company is not their child in the tree, so walking
        // downwards alone would leave them scoped to its players and deposits
        // while its name rendered as "#34".
        ? [...leaderEntitiesOf(user), ...user.companyIds]
        : [...user.companyIds];
  const byId = new Map(all.map((e) => [e.entity_id, e]));

  // 1. The user's own subtree: roots + everything descending from them.
  const subtree = new Set<number>(roots);
  let grew = true;
  while (grew) {
    grew = false;
    for (const e of all) {
      if (
        e.parent_entity_id &&
        subtree.has(e.parent_entity_id) &&
        !subtree.has(e.entity_id)
      ) {
        subtree.add(e.entity_id);
        grew = true;
      }
    }
  }

  /**
   * 2. Ancestors, for context only — never their other children.
   *
   * How far up depends on who is asking. A leader sees the group they belong
   * to; a CS agent sees the company that owns their casino and stops there.
   * The desk has no business knowing the shape of the organisation above its
   * own company, and the group card carried the super admins' logins with it.
   */
  const ancestorLimit = user.role === "cs_agent" ? 1 : Infinity;
  const keep = new Set<number>(subtree);
  for (const rootId of roots) {
    let cur = byId.get(rootId)?.parent_entity_id
      ? byId.get(byId.get(rootId)!.parent_entity_id!)
      : undefined;
    for (let up = 0; cur && up < ancestorLimit; up++) {
      keep.add(cur.entity_id);
      cur = cur.parent_entity_id ? byId.get(cur.parent_entity_id) : undefined;
    }
  }
  return all.filter((e) => keep.has(e.entity_id));
}

/**
 * Bank-transfer authorization rule, checked against the entity tree:
 *  1. company → company with the same parent leader
 *  2. leader → a company that is the leader's own direct child
 */
/**
 * An archived member is out of play: nothing new may be booked against them.
 *
 * The pickers and the search already hide them, so hitting this means a
 * pasted code, a stale tab or a direct API call — exactly the cases the UI
 * cannot cover. Restoring the member from the Archived filter is the way
 * through, which the message says so CS is not left guessing.
 */
export function assertNotArchived(player: { status: string; username: string }) {
  if (player.status === "archived") {
    throw new AuthError(
      422,
      `${player.username} is archived — restore the member first if this is right`,
    );
  }
}

export async function transferAllowed(
  fromEntityId: number,
  toEntityId: number,
): Promise<{ allowed: boolean; reason?: string }> {
  if (fromEntityId === toEntityId) {
    return { allowed: true }; // internal rebalance between own accounts
  }
  const rows = await db
    .select()
    .from(entities)
    .where(inArray(entities.entity_id, [fromEntityId, toEntityId]));
  const from = rows.find((e) => e.entity_id === fromEntityId);
  const to = rows.find((e) => e.entity_id === toEntityId);
  if (!from || !to) return { allowed: false, reason: "Entity not found" };

  if (
    from.entity_type === "company" &&
    to.entity_type === "company" &&
    from.parent_entity_id === to.parent_entity_id
  ) {
    return { allowed: true };
  }
  if (
    from.entity_type === "leader" &&
    to.entity_type === "company" &&
    to.parent_entity_id === from.entity_id
  ) {
    return { allowed: true };
  }
  // And back: a company sweeping its takings up to its own leader.
  if (
    from.entity_type === "company" &&
    to.entity_type === "leader" &&
    from.parent_entity_id === to.entity_id
  ) {
    return { allowed: true };
  }
  return {
    allowed: false,
    reason:
      "Transfers are only allowed between companies under the same leader, or between a leader and their own company",
  };
}

export async function getSettingNumber(key: string, fallback: number) {
  const [row] = await db.select().from(settings).where(eq(settings.key, key));
  const n = Number(row?.value);
  return Number.isFinite(n) ? n : fallback;
}

/** Credit recipients of expired pending transfers (lazy sweep + cron both call this). */
export async function autoConfirmExpiredTransfers(): Promise<number> {
  const nowIso = new Date().toISOString();
  const expired = await db
    .select()
    .from(bankTransfers)
    .where(
      and(
        eq(bankTransfers.status, "pending_confirmation"),
        lt(bankTransfers.expires_at, nowIso),
        // Manual (skip-agent) transfers never auto-confirm — a human decides.
        eq(bankTransfers.skip_bot, false),
      ),
    );
  for (const t of expired) {
    await db.transaction(async (txn) => {
      const [locked] = await txn
        .select()
        .from(bankTransfers)
        .where(
          and(
            eq(bankTransfers.transfer_id, t.transfer_id),
            eq(bankTransfers.status, "pending_confirmation"),
          ),
        )
        .for("update");
      if (!locked) return;
      const [toAccount] = await txn
        .select()
        .from(bankAccounts)
        .where(eq(bankAccounts.account_id, t.to_account_id))
        .for("update");
      await txn
        .update(bankAccounts)
        .set({
          current_balance: +(toAccount.current_balance + t.amount).toFixed(2),
        })
        .where(eq(bankAccounts.account_id, t.to_account_id));
      await txn
        .update(bankTransfers)
        .set({ status: "auto_confirmed", confirmed_at: nowIso })
        .where(eq(bankTransfers.transfer_id, t.transfer_id));
      await txn.insert(transactions).values({
        entity_id: toAccount.entity_id,
        type: "bank_transfer",
        amount: t.amount,
        reference_id: t.transfer_id,
        details: { action: "auto_confirmed", reason: "confirmation window expired" },
      });
    });
  }
  return expired.length;
}

/**
 * Re-queue game transfers the agent has gone quiet on.
 *
 * A transfer waits in "pending" for the agent to claim it, then sits in
 * "processing" until the agent reports back. When many land at once the agent can
 * drop one — and nothing else ever moves it, so CS watches a transfer hang
 * forever. This sweep moves anything quiet for STUCK_TRANSFER_MS into
 * "solving", which is both the visible "we are recovering this" state and a
 * re-queue: the agent picks solving items up the same as pending ones. After
 * MAX_TRANSFER_ATTEMPTS it is failed with a reason instead.
 *
 * No credits move here either way — a transfer that hasn't completed hasn't
 * moved any.
 *
 * Runs lazily on every /api/state read (so it self-heals while anyone has the
 * CRM open) and from the cron as a safety net.
 */
export async function retryStuckGameTransfers(): Promise<{
  restarted: number;
  failed: number;
}> {
  const nowIso = new Date().toISOString();
  const cutoff = new Date(Date.now() - STUCK_TRANSFER_MS).toISOString();

  const stuck = await db
    .select()
    .from(gameTransfers)
    .where(
      and(
        inArray(gameTransfers.status, IN_FLIGHT_TRANSFER_STATUSES),
        // started_at is backfilled for every row, but fall back to created_at
        // so a transfer can never dodge the sweep by having a null start.
        or(
          lt(gameTransfers.started_at, cutoff),
          and(
            isNull(gameTransfers.started_at),
            lt(gameTransfers.created_at, cutoff),
          ),
        ),
      ),
    );

  let restarted = 0;
  let failed = 0;

  for (const t of stuck) {
    await db.transaction(async (txn) => {
      // Re-read under a lock: the agent may have claimed or finished it in the
      // meantime, in which case this transfer is no longer ours to touch.
      const [locked] = await txn
        .select()
        .from(gameTransfers)
        .where(
          and(
            eq(gameTransfers.transfer_id, t.transfer_id),
            inArray(gameTransfers.status, IN_FLIGHT_TRANSFER_STATUSES),
          ),
        )
        .for("update");
      if (!locked) return;
      // It moved since the scan — give the new state its own full window.
      if (locked.started_at && locked.started_at > cutoff) return;

      const attempts = locked.attempt_count ?? 1;
      const minutes = Math.round(STUCK_TRANSFER_MS / 60000);

      if (attempts >= MAX_TRANSFER_ATTEMPTS) {
        await txn
          .update(gameTransfers)
          .set({
            status: "failed",
            completed_at: nowIso,
            note: `Gave up after ${attempts} attempts — the agent never reported back. No credits were moved; retry the transfer or move it in the provider back-office by hand.`,
          })
          .where(eq(gameTransfers.transfer_id, t.transfer_id));
        await txn.insert(transactions).values({
          player_id: locked.player_id,
          type: "game_transfer",
          amount: locked.transfer_amount,
          game_name: `${locked.from_game} → ${locked.to_game}`,
          reference_id: locked.transfer_id,
          details: {
            source: "system",
            action: "failed",
            reason: "no agent response",
            attempts,
          },
        });
        await releaseFailedCreditIn(txn, locked, "the agent never reported back");
        failed += 1;
        return;
      }

      await txn
        .update(gameTransfers)
        .set({
          status: "solving",
          attempt_count: attempts + 1,
          // Restarting the clock is what re-queues it: the agent polls
          // ?status=pending,solving, and CS sees the running time reset.
          started_at: nowIso,
          note: `No response for ${minutes}m — re-queued (attempt ${attempts + 1} of ${MAX_TRANSFER_ATTEMPTS}).`,
        })
        .where(eq(gameTransfers.transfer_id, t.transfer_id));
      await txn.insert(transactions).values({
        player_id: locked.player_id,
        type: "game_transfer",
        amount: locked.transfer_amount,
        game_name: `${locked.from_game} → ${locked.to_game}`,
        reference_id: locked.transfer_id,
        details: {
          source: "system",
          action: "solving",
          attempt: attempts + 1,
        },
      });
      restarted += 1;
    });
  }

  return { restarted, failed };
}

/** How long the agent's live feed is kept before being trimmed. */
export const BOT_EVENT_RETENTION_DAYS = 14;

/**
 * Trim the agent's live feed.
 *
 * The feed is written freely — the agent shouldn't have to think about cost when
 * deciding whether to post — so something has to bound it. This is an
 * operational log, not a ledger: a fortnight is long enough to investigate
 * anything anyone is still asking about.
 */
export async function trimBotEvents(): Promise<number> {
  const cutoff = new Date(
    Date.now() - BOT_EVENT_RETENTION_DAYS * 24 * 60 * 60 * 1000,
  ).toISOString();
  const deleted = await db
    .delete(botEvents)
    .where(lt(botEvents.created_at, cutoff))
    .returning({ event_id: botEvents.event_id });
  return deleted.length;
}
