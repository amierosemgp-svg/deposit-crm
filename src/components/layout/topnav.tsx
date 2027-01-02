"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { ArrowLeftRight, Bell, LogOut, Menu, Search } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { KillSwitchHeaderButton } from "@/components/kill-switch";
import { ShortcutsButton } from "@/components/shortcuts-modal";
import { Skeleton } from "@/components/ui/skeleton";
import { initialsOf, formatRelative, formatRM } from "@/lib/format";
import { cn } from "@/lib/utils";
import { useStore } from "@/lib/store";
import { PlayerSearch } from "./player-search";
import { ThemeToggle } from "./theme-toggle";
import type { UserRole } from "@/lib/types";

/**
 * The leader/company scope pickers read as a breadcrumb, not as controls —
 * bare text plus the chevron, no border or fill. Width hugs the label so a
 * short name doesn't leave a gap before the search box.
 */
const SCOPE_TRIGGER =
  "h-9 w-fit max-w-44 shrink-0 cursor-pointer max-lg:min-w-0 max-lg:shrink border-transparent bg-transparent px-0 hover:bg-transparent dark:bg-transparent dark:hover:bg-transparent";

/**
 * Hang the popup off the trigger's left edge instead of centring the selected
 * item over it, and pull it back by the item's own pl-1.5 so the option text
 * lands on the same pixel as the label above it. `w-auto` because the trigger
 * is only as wide as its label — anchor-width would clip longer names.
 */
const SCOPE_CONTENT_PROPS = {
  align: "start",
  alignOffset: -6,
  alignItemWithTrigger: false,
  className: "w-auto **:data-[slot=select-item]:cursor-pointer",
} as const;

/**
 * Filter box pinned to the top of a scope dropdown — with seventy-odd casinos
 * the list no longer fits on screen. Keys typed here stay here: the dropdown's
 * own typeahead would otherwise jump the highlight on every letter. Arrow keys
 * and Escape still reach the list; Enter picks the first match.
 */
function ScopeSearch({
  value,
  onChange,
  onPickFirst,
  inputRef,
}: {
  value: string;
  onChange: (v: string) => void;
  onPickFirst: () => void;
  inputRef: React.RefObject<HTMLInputElement | null>;
}) {
  return (
    <div className="sticky top-0 z-10 -mx-1 -mt-1 mb-1 border-b border-border bg-popover px-2 py-1.5">
      <div className="flex items-center gap-1.5">
        <Search className="size-3.5 shrink-0 text-muted-foreground" />
        <input
          ref={inputRef}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              e.stopPropagation();
              onPickFirst();
            } else if (!["ArrowDown", "ArrowUp", "Escape", "Tab"].includes(e.key)) {
              e.stopPropagation();
            }
          }}
          placeholder="Search…"
          className="h-6 w-full min-w-40 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
        />
      </div>
    </div>
  );
}

const matches = (q: string, ...texts: Array<string | null | undefined>) => {
  const v = q.trim().toLowerCase();
  return !v || texts.some((t) => t?.toLowerCase().includes(v));
};

/** Focus the search box once the dropdown has opened and placed its own focus. */
function focusSoon(ref: React.RefObject<HTMLInputElement | null>) {
  requestAnimationFrame(() => requestAnimationFrame(() => ref.current?.focus()));
}

/** Hairline between the borderless header controls. */
function ScopeDivider() {
  return <span aria-hidden className="h-5 w-px shrink-0 bg-border" />;
}

/**
 * The CS login whose casino has already been picked for them this page load.
 * Module-level rather than a ref so moving between pages, which may remount
 * the header, doesn't undo a casino they switched to themselves.
 */
let csCasinoDefaultedFor: number | null = null;

const ROLE_LABELS: Record<UserRole, string> = {
  super_admin: "Super Admin",
  company_leader: "Company",
  cs_agent: "CS Agent",
  viewer: "Viewer",
};

export function TopNav() {
  const router = useRouter();

  const me = useStore((s) => s.me);
  const entities = useStore((s) => s.entities);
  const bankAccounts = useStore((s) => s.bankAccounts);
  const bankTransfers = useStore((s) => s.bankTransfers);
  const selectedCompanyId = useStore((s) => s.selectedCompanyId);
  const setSelectedCompanyId = useStore((s) => s.setSelectedCompanyId);
  const selectedLeaderId = useStore((s) => s.selectedLeaderId);
  const setSelectedLeaderId = useStore((s) => s.setSelectedLeaderId);
  const sidebarCollapsed = useStore((s) => s.sidebarCollapsed);
  const toggleSidebar = useStore((s) => s.toggleSidebar);
  const mobileMenuOpen = useStore((s) => s.mobileMenuOpen);
  const setMobileMenuOpen = useStore((s) => s.setMobileMenuOpen);
  const notifications = useStore((s) => s.notifications);
  const clearNotifications = useStore((s) => s.clearNotifications);
  const logout = useStore((s) => s.logout);

  const companies = useMemo(
    () => useStore.getState().companies(),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [entities],
  );
  /**
   * The main company of the tree the signed-in user actually sits in.
   *
   * This was `entities.find(main_company)` — the first row in the table, which
   * was right only while there was exactly one. With two, everyone saw the
   * older one's name in the corner regardless of which organisation they had
   * signed in to. Walks up from the user's own entity instead, falling back to
   * the first root for a user whose chain is missing.
   */
  const mainEntity = useMemo(() => {
    const byId = new Map(entities.map((e) => [e.entity_id, e]));
    let node = me ? byId.get(me.entity_id) : undefined;
    for (let hops = 0; node && hops < 10; hops++) {
      if (node.entity_type === "main_company") return node;
      node = node.parent_entity_id ? byId.get(node.parent_entity_id) : undefined;
    }
    return entities.find((e) => e.entity_type === "main_company");
  }, [entities, me]);

  /**
   * What the corner names: the thing this user works inside.
   *
   * A CS agent's world is one casino, a leader's is their company, the main
   * company's is the whole group — so each sees the level they actually
   * operate at rather than the group name three levels above them, which told
   * a Pokercity CS nothing they didn't know.
   *
   * Derived from where the user's entity sits, not from their role: a CS desk
   * hangs off a casino, so the casino is its parent, and everything else names
   * itself.
   */
  const scopeEntity = useMemo(() => {
    const byId = new Map(entities.map((e) => [e.entity_id, e]));
    const own = me ? byId.get(me.entity_id) : undefined;
    if (!own) return mainEntity;
    if (own.entity_type === "cs") {
      return (own.parent_entity_id ? byId.get(own.parent_entity_id) : undefined) ?? own;
    }
    return own;
  }, [entities, me, mainEntity]);

  /**
   * A CS desk starts on its own casino.
   *
   * It can reach every casino its company runs, but on "All Casinos" the
   * deposit sheet's Bank list offered every one of those casinos' accounts —
   * a Pokercity desk saw Abdullah Club's RHB beside its own. Starting on its
   * own casino keeps the list to its own accounts until it switches.
   */
  useEffect(() => {
    if (me?.role !== "cs_agent" || scopeEntity?.entity_type !== "company") return;
    if (csCasinoDefaultedFor === me.user_id) return;
    csCasinoDefaultedFor = me.user_id;
    setSelectedCompanyId(scopeEntity.entity_id);
  }, [me, scopeEntity, setSelectedCompanyId]);

  // "View as company" — only the main-company super admin sees this. It scopes
  // the whole CRM to a leader's companies and narrows the company dropdown.
  const leaders = useMemo(
    () => entities.filter((e) => e.entity_type === "leader"),
    [entities],
  );
  const showLeaderSelect = me?.role === "super_admin" && leaders.length > 0;

  /**
   * The company a leader signs in as — AB, not one of its casinos.
   *
   * A super admin picks a company from the dropdown beside this; a leader has
   * exactly one and cannot change it, so it reads as a label rather than a
   * control. Without it the header showed a leader nothing but the group name,
   * and the casino dropdown alone doesn't say whose casinos they are.
   */
  const ownCompany = useMemo(() => {
    if (me?.role !== "company_leader") return null;
    const own = entities.find((e) => e.entity_id === me.entity_id);
    return own?.entity_type === "leader" ? own : null;
  }, [entities, me]);
  const visibleCompanies = useMemo(
    () =>
      selectedLeaderId === null
        ? companies
        : companies.filter((c) => c.leader_entity_id === selectedLeaderId),
    [companies, selectedLeaderId],
  );

  // Incoming bank transfers waiting for our confirmation (bankAccounts are
  // already scoped server-side to what this user can see).
  const pendingIncoming = useMemo(() => {
    const myAccountIds = new Set(bankAccounts.map((a) => a.account_id));
    return bankTransfers.filter(
      (t) =>
        t.status === "pending_confirmation" && myAccountIds.has(t.to_account_id),
    );
  }, [bankAccounts, bankTransfers]);

  const [leaderOpen, setLeaderOpen] = useState(false);
  const [companyOpen, setCompanyOpen] = useState(false);
  const [leaderQuery, setLeaderQuery] = useState("");
  const [companyQuery, setCompanyQuery] = useState("");
  const leaderSearchRef = useRef<HTMLInputElement>(null);
  const companySearchRef = useRef<HTMLInputElement>(null);
  const shownLeaders = useMemo(
    () => leaders.filter((l) => matches(leaderQuery, l.name)),
    [leaders, leaderQuery],
  );
  const shownCompanies = useMemo(
    () =>
      visibleCompanies.filter((c) =>
        matches(companyQuery, c.company_name, c.leader_name),
      ),
    [visibleCompanies, companyQuery],
  );

  const companyValue =
    selectedCompanyId === null ? "all" : String(selectedCompanyId);
  const companyLabel =
    selectedCompanyId === null
      ? selectedLeaderId === null
        ? "All Casinos"
        : "All (this company)"
      : companies.find((c) => c.company_id === selectedCompanyId)
          ?.company_name ?? "All Casinos";

  const badgeCount = pendingIncoming.length;

  return (
    <header className="relative z-50 shrink-0 border-b border-border lg:h-14 bg-card/60 backdrop-blur-sm">
      {/* One row from lg. Below it two: menu, name and buttons on the first, the
          scope pickers and search on the second (`order-last`). */}
      <div className="flex h-full items-center max-lg:flex-wrap">
        {/* Brand cell — same column as the sidebar (and shrinks with it), so
            everything after it lines up with the content area. */}
        <div
          className={cn(
            "flex h-full shrink-0 items-center gap-2 transition-[width] duration-200 max-lg:h-12 max-lg:min-w-0 max-lg:flex-1 lg:border-r lg:border-sidebar-border",
            sidebarCollapsed
              ? "px-2 lg:w-16 lg:justify-center lg:px-0"
              : "pl-4 pr-2 lg:w-60",
          )}
        >
          {/* Below lg the sidebar is not docked: this opens it as a drawer. */}
          <button
            type="button"
            onClick={() => setMobileMenuOpen(true)}
            aria-label="Open menu"
            aria-haspopup="dialog"
            aria-expanded={mobileMenuOpen}
            title="Menu"
            className="-ml-2 inline-flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground lg:hidden"
          >
            <Menu className="h-4 w-4" />
          </button>
          {/* Hidden only on lg+, where the collapse actually applies. */}
          <div
            className={cn(
              "flex min-w-0 flex-1 flex-col leading-tight",
              sidebarCollapsed && "lg:hidden",
            )}
          >
            <span className="truncate text-sm font-semibold">
              Players Console
            </span>
            <span
              className="truncate text-[10px] text-muted-foreground"
              title={mainEntity?.name ?? undefined}
            >
              {scopeEntity?.name ?? mainEntity?.name ?? "—"}
            </span>
          </div>
          <button
            type="button"
            onClick={toggleSidebar}
            aria-label={sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar"}
            aria-expanded={!sidebarCollapsed}
            title={sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar"}
            className="hidden h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground lg:inline-flex"
          >
            <Menu className="h-4 w-4" />
          </button>
        </div>

        {/* px-6 matches <main>'s inner padding, so the search box lines up
            with the page heading below it. */}
        <div className="flex h-full min-w-0 flex-1 items-center gap-3 px-6 max-lg:contents">
          <div className="order-last flex h-10 w-full min-w-0 items-center gap-3 px-4 pb-1 max-sm:gap-2 lg:contents">
            {showLeaderSelect && (
              <>
                <Select
                  value={
                    selectedLeaderId === null ? "all" : String(selectedLeaderId)
                  }
                  onValueChange={(v) =>
                    setSelectedLeaderId(!v || v === "all" ? null : Number(v))
                  }
                  open={leaderOpen}
                  onOpenChange={(open) => {
                    setLeaderOpen(open);
                    setLeaderQuery("");
                    if (open) focusSoon(leaderSearchRef);
                  }}
                  items={[
                    { value: "all", label: "All Companies" },
                    ...leaders.map((l) => ({
                      value: String(l.entity_id),
                      label: l.name,
                    })),
                  ]}
                >
                  <SelectTrigger className={cn(SCOPE_TRIGGER, "font-semibold")}>
                    <SelectValue placeholder="All Companies" />
                  </SelectTrigger>
                  <SelectContent {...SCOPE_CONTENT_PROPS}>
                    <ScopeSearch
                      value={leaderQuery}
                      onChange={setLeaderQuery}
                      inputRef={leaderSearchRef}
                      onPickFirst={() => {
                        if (shownLeaders[0]) setSelectedLeaderId(shownLeaders[0].entity_id);
                        else if (!leaderQuery.trim()) setSelectedLeaderId(null);
                        setLeaderOpen(false);
                      }}
                    />
                    {matches(leaderQuery, "All Companies") && (
                      <SelectItem value="all">All Companies</SelectItem>
                    )}
                    {shownLeaders.map((l) => (
                      <SelectItem key={l.entity_id} value={String(l.entity_id)}>
                        {l.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <ScopeDivider />
              </>
            )}

            {(companies.length > 1 || selectedLeaderId !== null || !!ownCompany) && (
              <>
                <Select
                  value={companyValue}
                  onValueChange={(v) =>
                    setSelectedCompanyId(!v || v === "all" ? null : Number(v))
                  }
                  open={companyOpen}
                  onOpenChange={(open) => {
                    setCompanyOpen(open);
                    setCompanyQuery("");
                    if (open) focusSoon(companySearchRef);
                  }}
                >
                  <SelectTrigger className={SCOPE_TRIGGER}>
                    <SelectValue placeholder="All Casinos">
                      {companyLabel}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent {...SCOPE_CONTENT_PROPS}>
                    <ScopeSearch
                      value={companyQuery}
                      onChange={setCompanyQuery}
                      inputRef={companySearchRef}
                      onPickFirst={() => {
                        if (shownCompanies[0]) setSelectedCompanyId(shownCompanies[0].company_id);
                        else if (!companyQuery.trim()) setSelectedCompanyId(null);
                        setCompanyOpen(false);
                      }}
                    />
                    {!companyQuery.trim() && (
                      <SelectItem value="all">
                        {selectedLeaderId === null ? "All Casinos" : "All (this company)"}
                      </SelectItem>
                    )}
                    {shownCompanies.length === 0 && (
                      <p className="px-1.5 py-1 text-sm text-muted-foreground">No casino matches</p>
                    )}
                    {shownCompanies.map((c) => (
                      <SelectItem key={c.company_id} value={String(c.company_id)}>
                        {c.company_name}
                        {/* Whose company it is. Earns its place most in the
                            all-leaders view, where the list spans several leaders
                            and the names alone don't say who owns what. The
                            trigger is unaffected — it renders `companyLabel`, so
                            the collapsed chip stays just the company name. */}
                        {c.leader_name && (
                          <span className="-ml-1 self-center text-[11px] text-muted-foreground/70">
                            ({c.leader_name})
                          </span>
                        )}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <ScopeDivider />
              </>
            )}

            <PlayerSearch />
          </div>

          <div className="ml-auto flex items-center gap-2 max-lg:shrink-0 max-lg:pr-2 max-sm:gap-0.5">
            <ShortcutsButton />
            <KillSwitchHeaderButton />
            <ThemeToggle />
            <DropdownMenu>
              <DropdownMenuTrigger
                render={(props) => (
                  <button
                    {...props}
                    className="relative inline-flex h-9 w-9 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
                    aria-label="Notifications"
                  >
                    <Bell className="h-4 w-4" />
                    {badgeCount > 0 ? (
                      <span className="absolute -top-0.5 -right-0.5 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-amber-500 px-1 text-[9px] font-semibold text-white ring-2 ring-card">
                        {badgeCount}
                      </span>
                    ) : (
                      notifications.length > 0 && (
                        <span className="absolute top-1.5 right-1.5 h-2 w-2 rounded-full bg-primary ring-2 ring-card" />
                      )
                    )}
                  </button>
                )}
              />
              <DropdownMenuContent align="end" className="w-80">
                <div className="flex items-center justify-between px-1.5 py-1 text-xs font-medium text-muted-foreground">
                  <span>Notifications</span>
                  {notifications.length > 0 && (
                    <button
                      onClick={clearNotifications}
                      className="cursor-pointer text-[11px] font-normal text-muted-foreground hover:text-foreground"
                    >
                      Clear all
                    </button>
                  )}
                </div>
                <DropdownMenuSeparator />
                {pendingIncoming.length > 0 && (
                  <>
                    <div className="px-1.5 py-1 text-[11px] font-medium text-amber-600 dark:text-amber-400">
                      Transfers awaiting confirmation
                    </div>
                    {pendingIncoming.map((t) => (
                      <DropdownMenuItem
                        key={t.transfer_id}
                        onClick={() => router.push("/bank-accounts")}
                        className="cursor-pointer"
                      >
                        <ArrowLeftRight className="h-4 w-4 text-amber-600 dark:text-amber-400" />
                        <div className="flex min-w-0 flex-1 flex-col">
                          <span className="text-xs leading-snug">
                            Incoming transfer of {formatRM(t.amount)} — confirm to
                            credit funds
                          </span>
                          <span className="mt-0.5 text-[10px] text-muted-foreground">
                            {formatRelative(t.created_at)}
                          </span>
                        </div>
                      </DropdownMenuItem>
                    ))}
                    <DropdownMenuSeparator />
                  </>
                )}
                {notifications.length === 0 && pendingIncoming.length === 0 ? (
                  <div className="px-3 py-4 text-center text-xs text-muted-foreground">
                    No new notifications
                  </div>
                ) : (
                  notifications.length > 0 && (
                    <div className="max-h-80 overflow-y-auto">
                      {notifications.slice(0, 8).map((n) => (
                        <div
                          key={n.id}
                          className="flex items-start gap-2 px-3 py-2 hover:bg-muted/50"
                        >
                          <div className="h-1.5 w-1.5 mt-1.5 rounded-full bg-primary shrink-0" />
                          <div className="flex-1 min-w-0">
                            <p className="text-xs leading-snug">{n.message}</p>
                            <p className="text-[10px] text-muted-foreground mt-0.5">
                              {formatRelative(new Date(n.createdAt).toISOString())}
                            </p>
                          </div>
                        </div>
                      ))}
                    </div>
                  )
                )}
              </DropdownMenuContent>
            </DropdownMenu>

            {me === null ? (
              <div className="flex items-center gap-2 px-1.5 py-1">
                <Skeleton className="h-7 w-7 rounded-full" />
                <div className="flex flex-col gap-1 max-sm:hidden">
                  <Skeleton className="h-3 w-20" />
                  <Skeleton className="h-2.5 w-12" />
                </div>
              </div>
            ) : (
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={(props) => (
                    <button
                      {...props}
                      aria-label={`Account: ${me.full_name}`}
                      className="flex cursor-pointer items-center gap-2 rounded-md px-1.5 py-1 hover:bg-muted"
                    >
                      <Avatar className="h-7 w-7">
                        <AvatarFallback className="text-[11px]">
                          {initialsOf(me.full_name)}
                        </AvatarFallback>
                      </Avatar>
                      <div className="flex flex-col items-start leading-tight max-sm:hidden">
                        <span className="text-xs font-medium">{me.full_name}</span>
                        <span className="text-[10px] text-muted-foreground">
                          {ROLE_LABELS[me.role]}
                        </span>
                      </div>
                    </button>
                  )}
                />
                <DropdownMenuContent align="end" className="w-52">
                  <div className="px-1.5 py-1.5">
                    <div className="text-sm font-medium">{me.full_name}</div>
                    <div className="text-[11px] text-muted-foreground">
                      {me.email ?? `@${me.username}`}
                    </div>
                  </div>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    onClick={() => void logout()}
                    className="cursor-pointer"
                  >
                    <LogOut className="h-4 w-4" />
                    Logout
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            )}
            </div>
        </div>
      </div>
    </header>
  );
}
