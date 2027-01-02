import { aliasedTable, and, asc, desc, eq, getTableColumns, inArray, isNull, or, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { csViewWhere } from "@/lib/cs-limits";
import { db } from "@/db";
import {
  bankAccounts,
  bankTransfers,
  bonusPlans,
  botCommands,
  botHealth,
  companyLeaders,
  leaderMemberships,
  deposits,
  entities,
  claims,
  expenses,
  gameCredits,
  gameTransfers,
  players,
  providerBoAccounts,
  providerBoAdjustments,
  referralBonuses,
  settings,
  users,
  withdrawals,
} from "@/db/schema";
import { authErrorResponse, requireUser } from "@/lib/auth";
import {
  autoConfirmExpiredTransfers,
  depositScopeFilter,
  leaderTransferEntityIds,
  organisationEntityIds,
  retryStuckGameTransfers,
  transferEntityIds,
  visibleEntityIds,
  visibleEntityTree,
} from "@/lib/api-helpers";
import { poolStock } from "@/lib/game-account-pool";
import { casinosOfLeaders } from "@/lib/leader-casinos";
import { botCommandJson, expireStaleBotCommands } from "@/lib/bot-commands";

/** Members per company, per scope, for MEMBER_COUNTS_TTL_MS — see the GET. */
const MEMBER_COUNTS_TTL_MS = 60_000;
const memberCounts = new Map<
  string,
  { at: number; rows: { company_entity_id: number | null; members: number }[] }
>();

/**
 * How often the lazy sweeps below actually run, regardless of poll rate.
 *
 * They were firing on every single poll — three sweeps, four sequential
 * round trips, every 10 seconds, per open tab — which on an idle system found
 * nothing to do four times a minute per user. Everything they settle is
 * measured in minutes (a 5-minute transfer stall, a 10-minute command TTL), so
 * checking four times a minute was never buying anything over checking twice.
 *
 * Per-instance, not global: a warm serverless instance keeps this between
 * invocations, and several instances each sweeping once a period is still far
 * less work than every request sweeping. It is a throttle, not a lock — the
 * sweeps are all idempotent and safe to run concurrently.
 */
const SWEEP_INTERVAL_MS = 30_000;
let lastSweptAt = 0;

/**
 * GET /api/state — the CRM's single scoped hydration endpoint.
 * Returns every collection the UI needs, filtered by the user's role scope.
 * The frontend polls this each minute, and re-reads it after a save or action.
 */
export async function GET(request: Request) {
  try {
    const user = await requireUser();
    // Screens ask GET /api/game-credits for the balances they show, and say so
    // here. A tab opened before that existed doesn't, and has no other way to
    // get them: it keeps receiving every balance until it is next reloaded.
    const wantBalances = new URL(request.url).searchParams.get("balances") !== "0";

    /**
     * The roster is no longer sent here at all.
     *
     * It used to be the whole payload, and a version stamp kept it from being
     * re-sent while unchanged. That held up to a few hundred members. Importing
     * Pokercity's master list took it to 12,280 — 8 MB of JSON — and the stamp
     * stopped helping, because completing a deposit writes players.total_deposits
     * and the trigger moves updated_at: during a shift the roster changes every
     * minute or two, so almost every ten-second poll shipped all 8 MB again.
     *
     * Nothing ever needed the whole list. A sheet needs the members on the rows
     * it drew, a search box needs what matches the typing, and a hierarchy page
     * needs a count. Those are GET /api/players (paged, searchable, and
     * hydrate-by-id) and the counts below.
     */

    // Lazy sweeps: settle any bank transfer whose confirmation window expired,
    // restart any game transfer the agent has gone quiet on, and settle any
    // on-demand agent command nobody picked up — so a crawl requested while the
    // agent was down never fires hours late.
    //
    // In parallel and throttled: they are independent of each other and of
    // everything below, so making the caller wait for them one after another
    // was pure latency. The cron jobs in vercel.json run the first two anyway;
    // this is the "someone has the CRM open" path, not the guarantee.
    if (Date.now() - lastSweptAt >= SWEEP_INTERVAL_MS) {
      lastSweptAt = Date.now();
      await Promise.all([
        autoConfirmExpiredTransfers(),
        retryStuckGameTransfers(),
        expireStaleBotCommands(),
      ]);
    }

    const entityTree = await visibleEntityTree(user);

    /**
     * Who currently runs each visible company. Small — one row per company per
     * leader — and the hierarchy cannot be drawn without it now that a company
     * may sit under more than one leader.
     */
    const ownership = entityTree.length
      ? await db
          .select()
          .from(companyLeaders)
          .where(
            and(
              isNull(companyLeaders.valid_to),
              inArray(
                companyLeaders.company_entity_id,
                entityTree.map((e) => e.entity_id),
              ),
            ),
          )
      : [];
    /**
     * Which leaders hold which extra companies.
     *
     * A handful of rows — one per grant beyond the company a leader was created
     * under — so the hierarchy can show a leader on every company they hold
     * without asking per user.
     */
    const memberships = entityTree.length
      ? await db
          .select()
          .from(leaderMemberships)
          .where(
            inArray(
              leaderMemberships.leader_entity_id,
              entityTree.map((e) => e.entity_id),
            ),
          )
      : [];

    const entityIds = await visibleEntityIds(user);
    const companyIds =
      user.companyIds ??
      entityTree.filter((e) => e.entity_type === "company").map((e) => e.entity_id);

    const canSeePlayers = companyIds.length > 0 || user.companyIds === null;
    const playerScope =
      user.companyIds === null
        ? undefined
        : inArray(players.company_entity_id, companyIds);

    // Withdrawals, credits, transfers and bonuses are scoped to the viewer's
    // players by a subquery, never by a list of ids: a list becomes one bind
    // parameter per player, and Postgres refuses a statement with more than
    // 65,535 of them — which the whole house passed on 2026-09-30.
    const scopedPlayerIds = db
      .select({ player_id: players.player_id })
      .from(players)
      .where(playerScope);
    const inPlayerScope = (column: AnyPgColumn) =>
      user.companyIds === null ? undefined : inArray(column, scopedPlayerIds);

    // How many members each company holds — what the hierarchy pages were
    // counting by walking the roster. Counting 288k players took 2.3s of every
    // 10-second poll, for a figure nobody needs to the second: held a minute.
    const countsKey = user.companyIds === null ? "all" : companyIds.join(",");
    const cachedCounts = memberCounts.get(countsKey);
    const playerCounts = !canSeePlayers
      ? []
      : cachedCounts && Date.now() - cachedCounts.at < MEMBER_COUNTS_TTL_MS
        ? cachedCounts.rows
        : await db
            .select({
              company_entity_id: players.company_entity_id,
              members: sql<number>`count(*)::int`,
            })
            .from(players)
            .where(playerScope)
            .groupBy(players.company_entity_id);
    if (canSeePlayers && playerCounts !== cachedCounts?.rows) {
      memberCounts.set(countsKey, { at: Date.now(), rows: playerCounts });
    }

    // CS agents' look-back window (see lib/cs-limits). Leaders and admins see the
    // full window.
    // Per casino: a CS on two casinos sees each one's own window.
    const [csDeposits, csWithdrawals, csGameTransfers, csBankTransfers] = await Promise.all([
      csViewWhere(user, deposits.company_entity_id, deposits.created_at),
      csViewWhere(user, players.company_entity_id, withdrawals.created_at),
      csViewWhere(
        user,
        sql`(SELECT p.company_entity_id FROM players p WHERE p.player_id = ${gameTransfers.player_id})`,
        gameTransfers.created_at,
      ),
      csViewWhere(
        user,
        sql`(SELECT a.entity_id FROM bank_accounts a WHERE a.account_id = ${bankTransfers.from_account_id})`,
        bankTransfers.created_at,
      ),
    ]);

    const accountEntityIds =
      entityIds ?? entityTree.map((e) => e.entity_id);
    const scopedAccounts = await db
      .select()
      .from(bankAccounts)
      .where(
        user.companyIds === null
          ? undefined
          : inArray(bankAccounts.entity_id, accountEntityIds),
      );
    const accountIds = scopedAccounts.map((a) => a.account_id);

    /**
     * Accounts the transfer pickers offer — bank transfers and leader
     * settlements. The same list as bankAccounts except for a CS desk, which
     * moves money across its whole company, not just its casino (see
     * transferEntityIds). Kept apart so the deposit, payout and expense
     * pickers stay on the desk's own casino. Each carries its owner's name and
     * parent: a sister casino is not in the desk's entity tree to look them up.
     */
    const transferIds = user.role === "cs_agent" ? await transferEntityIds(user) : null;

    /**
     * Every leader a CS desk may name on a settlement — the whole house, not
     * just the one owning its casino. Names and the companies they hold only:
     * the staff list proper (logins, IP allowlists) stays scoped to the desk's
     * own tree. A leader gets the same; admins' users list already covers this.
     */
    // A leader settles with leaders of other companies too, so it needs their
    // names as much as a desk does — not their logins, only names and holdings.
    const leaderScope =
      user.role === "cs_agent"
        ? await leaderTransferEntityIds(user)
        : user.role === "company_leader"
          ? await organisationEntityIds(user)
          : null;
    const transferLeaders = leaderScope?.length
      ? await (async () => {
          const people = await db
            .select({
              user_id: users.user_id,
              full_name: users.full_name,
              entity_id: users.entity_id,
              status: users.status,
            })
            .from(users)
            .where(and(eq(users.role, "company_leader"), inArray(users.entity_id, leaderScope)));
          const held = people.length
            ? await db
                .select({ user_id: leaderMemberships.user_id, id: leaderMemberships.leader_entity_id })
                .from(leaderMemberships)
                .where(inArray(leaderMemberships.user_id, people.map((p) => p.user_id)))
            : [];
          return people.map((p) => ({
            ...p,
            held_entity_ids: [
              p.entity_id,
              ...held.filter((h) => h.user_id === p.user_id).map((h) => h.id),
            ],
          }));
        })()
      : [];

    /**
     * The casinos each nameable leader runs, for the Leader Transfer sheet's
     * From / To Casino cells. A desk's own tree doesn't reach another group's
     * casinos, so the names come from here. An admin names every leader.
     */
    const casinoLeaderIds =
      user.role === "super_admin"
        ? (
            await db
              .select({ id: users.user_id })
              .from(users)
              .where(eq(users.role, "company_leader"))
          ).map((u) => u.id)
        : transferLeaders.map((l) => l.user_id);
    const leaderCasinos = Object.fromEntries(
      await casinosOfLeaders(db, casinoLeaderIds),
    );
    /**
     * Names — names only — of the house's desks and leaders, for the rows they
     * keyed. A settlement or a shared row can be keyed by a CS from another
     * company, who is outside the reader's staff list, and the sheet showed
     * "—" for them. No logins, roles or allowlists: the staff list proper
     * stays scoped to the reader's own tree. An admin's list already has all.
     */
    const staffNames =
      user.role === "super_admin" || user.role === "viewer"
        ? {}
        : Object.fromEntries(
            (
              await db
                .select({ id: users.user_id, name: users.full_name })
                .from(users)
                .where(
                  and(
                    inArray(users.role, ["cs_agent", "company_leader"]),
                    inArray(users.entity_id, (await organisationEntityIds(user)).concat(-1)),
                  ),
                )
            ).map((u) => [u.id, u.name]),
          );
    const transferAccounts = (
      transferIds
        ? await db
            .select({
              ...getTableColumns(bankAccounts),
              entity_name: entities.name,
              entity_parent_id: entities.parent_entity_id,
            })
            .from(bankAccounts)
            .innerJoin(entities, eq(entities.entity_id, bankAccounts.entity_id))
            .where(inArray(bankAccounts.entity_id, transferIds.length ? transferIds : [-1]))
        : scopedAccounts
    ) as (typeof scopedAccounts[number] & {
      entity_name?: string;
      entity_parent_id?: number | null;
    })[];

    const [
      scopedDeposits,
      scopedWithdrawals,
      scopedCredits,
      scopedGameTransfers,
      scopedBankTransfers,
      scopedBoAccounts,
      allUsers,
      allSettings,
    ] = await Promise.all([
      db
        .select()
        .from(deposits)
        .where(
          and(
            depositScopeFilter(user),
            csDeposits,
          ),
        )
        .orderBy(desc(deposits.created_at))
        .limit(500),
      /**
       * Withdrawals carry the member's company on the row.
       *
       * A withdrawal belongs to a company only through its player, and the
       * screens that scope by company used to look that up in the roster. The
       * roster is no longer shipped, and this is one join rather than twelve
       * thousand rows.
       */
      canSeePlayers
        ? db
            .select({
              ...getTableColumns(withdrawals),
              company_entity_id: players.company_entity_id,
            })
            .from(withdrawals)
            .innerJoin(players, eq(players.player_id, withdrawals.player_id))
            .where(
              and(
                inPlayerScope(withdrawals.player_id),
                csWithdrawals,
              ),
            )
            .orderBy(desc(withdrawals.created_at))
            .limit(500)
        : Promise.resolve([]),
      canSeePlayers && wantBalances
        ? db.select().from(gameCredits).where(inPlayerScope(gameCredits.player_id))
        : Promise.resolve([]),
      canSeePlayers
        ? db
            .select()
            .from(gameTransfers)
            .where(
              and(
                inPlayerScope(gameTransfers.player_id),
                csGameTransfers,
              ),
            )
            .orderBy(desc(gameTransfers.created_at))
            .limit(200)
        : Promise.resolve([]),
      accountIds.length
        ? db
            .select()
            .from(bankTransfers)
            .where(
              and(
                user.companyIds === null
                  ? undefined
                  : or(
                      inArray(bankTransfers.from_account_id, accountIds),
                      // A CS desk can send between two sister casinos; what
                      // it sent stays in its own list.
                      eq(bankTransfers.initiated_by_user_id, user.user_id),
                    ),
                csBankTransfers,
              ),
            )
            .orderBy(desc(bankTransfers.created_at))
            .limit(200)
        : user.companyIds === null
          ? db.select().from(bankTransfers).orderBy(desc(bankTransfers.created_at)).limit(200)
          : Promise.resolve([]),
      db
        .select()
        .from(providerBoAccounts)
        .where(
          user.companyIds === null
            ? undefined
            : inArray(providerBoAccounts.company_entity_id, companyIds.length ? companyIds : [-1]),
        ),
      db
        .select({
          user_id: users.user_id,
          username: users.username,
          full_name: users.full_name,
          role: users.role,
          entity_id: users.entity_id,
          status: users.status,
          last_login_at: users.last_login_at,
          created_at: users.created_at,
          two_factor_enabled: users.two_factor_enabled,
          telegram_username: users.telegram_username,
          ip_allowlist: users.ip_allowlist,
          opening_cash: users.opening_cash,
          opening_cash_at: users.opening_cash_at,
        })
        .from(users)
        .where(
          user.companyIds === null
            ? undefined
            : inArray(
                users.entity_id,
                /**
                 * Logins from the visible tree, minus the group's own.
                 *
                 * The tree includes ancestors so a card can be drawn with a
                 * name on it; that is display context, not a staff list. It
                 * meant a CS agent's hierarchy page listed every super admin's
                 * username — the accounts worth attacking, handed to the
                 * widest-held role in the company.
                 */
                entityTree
                  .filter(
                    (e) =>
                      user.role === "super_admin" ||
                      e.entity_type !== "main_company",
                  )
                  .map((e) => e.entity_id),
              ),
        )
        .orderBy(asc(users.user_id)),
      db.select().from(settings),
    ]);

    // Everything below depends only on values already resolved above —
    // companyIds, accountIds, the player scope, boIds — and nothing here depends on
    // anything else here. They used to be seven `await`s in a row, which on a
    // Singapore→Mumbai link cost seven full round trips (~1.5s) to fetch data
    // the database could have been working on all at once.
    const boIds = scopedBoAccounts.map((b) => b.bo_account_id);
    const downlinePlayer = aliasedTable(players, "downline_player");

    const [
      scopedBonusPlans,
      inboundIds,
      bots,
      scopedCommands,
      scopedExpenses,
      scopedClaims,
      scopedAdjustments,
      scopedReferralBonuses,
    ] = await Promise.all([
      // The bonus catalogue: everyone sees the house-wide plans, plus any
      // pinned to a company they can see. Inactive ones come too — the admin
      // screen needs them, and the deposits dropdown filters them out itself.
      db
        .select()
        .from(bonusPlans)
        .where(
          user.companyIds === null
            ? undefined
            : or(
                isNull(bonusPlans.company_entity_id),
                inArray(
                  bonusPlans.company_entity_id,
                  companyIds.length ? companyIds : [-1],
                ),
              ),
        )
        .orderBy(asc(bonusPlans.type), asc(bonusPlans.name)),

      // Transfers *into* my accounts that originate elsewhere (pending inbox).
      accountIds.length
        ? db
            .select()
            .from(bankTransfers)
            .where(inArray(bankTransfers.to_account_id, accountIds))
            .orderBy(desc(bankTransfers.created_at))
            .limit(200)
        : Promise.resolve([]),

      // Agent process health — system-wide, shown to any authed user.
      db.select().from(botHealth).orderBy(desc(botHealth.last_heartbeat_at)),

      // On-demand commands (the Crawl banks button). Only the recent tail: the
      // UI needs the one in flight and the last outcome, not the history.
      // Unscoped commands crawl every bank, this user's included, so they come
      // too.
      db
        .select()
        .from(botCommands)
        .where(
          and(
            // Crawls only: the per-player balance checks and account requests
            // are read on the player's profile, and twenty of them would push
            // the crawl in flight out of this tail.
            eq(botCommands.command, "crawl_bank"),
            user.companyIds === null
              ? undefined
              : or(
                  isNull(botCommands.company_entity_id),
                  inArray(
                    botCommands.company_entity_id,
                    companyIds.length ? companyIds : [-1],
                  ),
                ),
          ),
        )
        .orderBy(desc(botCommands.command_id))
        .limit(20),

      /**
       * Expenses, scoped like everything else: a company's own.
       *
       * They were the admin's book alone, then admins plus bank charges. The
       * desk pays for things out of the company's accounts every day, so they
       * keep the same list — for their own companies, never the group's.
       */
      user.role === "super_admin"
        ? db
            .select()
            .from(expenses)
            // And those with no casino that their own group recorded.
            .where(
              user.companyIds === null
                ? undefined
                : or(
                    inArray(expenses.company_entity_id, user.companyIds),
                    and(
                      isNull(expenses.company_entity_id),
                      inArray(
                        expenses.recorded_by_user_id,
                        db
                          .select({ id: users.user_id })
                          .from(users)
                          .where(inArray(users.entity_id, user.ownedEntityIds ?? [])),
                      ),
                    ),
                  ),
            )
            .orderBy(desc(expenses.expense_date))
            .limit(500)
        : user.companyIds?.length
          ? db
              .select()
              .from(expenses)
              .where(inArray(expenses.company_entity_id, user.companyIds))
              .orderBy(desc(expenses.expense_date))
              .limit(500)
          : Promise.resolve([]),

      /**
       * Claims — money a person put in that the company owes back. Scoped the
       * same way expenses are: a company's own book, never the group's.
       */
      user.companyIds === null
        ? db.select().from(claims).orderBy(desc(claims.occurred_at)).limit(500)
        : user.companyIds?.length
          ? db
              .select()
              .from(claims)
              .where(inArray(claims.entity_id, user.companyIds))
              .orderBy(desc(claims.occurred_at))
              .limit(500)
          : Promise.resolve([]),

      boIds.length
        ? db
            .select()
            .from(providerBoAdjustments)
            .where(inArray(providerBoAdjustments.bo_account_id, boIds))
            .orderBy(desc(providerBoAdjustments.created_at))
            .limit(200)
        : Promise.resolve([]),

      // Recommend (referral) bonuses, keyed on the *upline* — the player who
      // earns them. Scoped the same way the player list is, so a leader sees
      // exactly the bonuses belonging to players they can already see. The
      // downline's name is joined here rather than looked up in the browser
      // because the downline may sit outside the viewer's scope entirely.
      canSeePlayers
        ? db
            .select({
              bonus_id: referralBonuses.bonus_id,
              upline_player_id: referralBonuses.upline_player_id,
              downline_player_id: referralBonuses.downline_player_id,
              downline_username: downlinePlayer.username,
              downline_full_name: downlinePlayer.full_name,
              deposit_id: referralBonuses.deposit_id,
              deposit_amount: referralBonuses.deposit_amount,
              bonus_percentage: referralBonuses.bonus_percentage,
              bonus_amount: referralBonuses.bonus_amount,
              status: referralBonuses.status,
              game_name: referralBonuses.game_name,
              skip_bot: referralBonuses.skip_bot,
              game_transfer_id: referralBonuses.game_transfer_id,
              assigned_by_user_id: referralBonuses.assigned_by_user_id,
              assigned_at: referralBonuses.assigned_at,
              note: referralBonuses.note,
              created_at: referralBonuses.created_at,
            })
            .from(referralBonuses)
            .leftJoin(
              downlinePlayer,
              eq(referralBonuses.downline_player_id, downlinePlayer.player_id),
            )
            .where(inPlayerScope(referralBonuses.upline_player_id))
            .orderBy(desc(referralBonuses.bonus_id))
            .limit(500)
        : Promise.resolve([]),
    ]);

    const transferMap = new Map(
      [...scopedBankTransfers, ...inboundIds].map((t) => [t.transfer_id, t]),
    );

    return Response.json({
      me: user,
      entities: entityTree,
      companyLeaders: ownership,
      leaderMemberships: memberships,
      users: allUsers,
      // Per-company member counts, in place of the roster itself.
      playerCounts,
      deposits: scopedDeposits,
      withdrawals: scopedWithdrawals,
      ...(wantBalances ? { gameCredits: scopedCredits } : {}),
      gameTransfers: scopedGameTransfers,
      bankAccounts: scopedAccounts,
      transferAccounts,
      transferLeaders,
      leaderCasinos,
      staffNames,
      bankTransfers: [...transferMap.values()].sort((a, b) =>
        b.created_at.localeCompare(a.created_at),
      ),
      boAccounts: scopedBoAccounts,
      boAdjustments: scopedAdjustments,
      bonusPlans: scopedBonusPlans,
      referralBonuses: scopedReferralBonuses,
      expenses: scopedExpenses,
      claims: scopedClaims,
      botHealth: bots,
      // Through botCommandJson, never raw: a create_player row carries the new
      // account's password until the bot finishes, and it is not CS's to see here.
      botCommands: scopedCommands.map((c) => botCommandJson(c)),
      // Counts only — how many pre-registered accounts are left per game, so
      // the UI can warn before the pool runs dry. The accounts themselves are
      // never shipped to the browser.
      gameAccountStock: await poolStock(),
      settings: Object.fromEntries(allSettings.map((s) => [s.key, s.value])),
    });
  } catch (e) {
    const authRes = authErrorResponse(e);
    if (authRes) return authRes;
    console.error("GET /api/state failed:", e);
    return Response.json({ error: "Server error" }, { status: 500 });
  }
}
