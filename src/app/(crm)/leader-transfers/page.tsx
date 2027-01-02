"use client";

/**
 * Leader Transfers — settlements moving funds from one leader to another.
 *
 * Deliberately its own surface, separate from Expenses: a leader-to-leader
 * movement is not a cost leaving the business, so it gets its own ledger, its
 * own audit type (leader_transfer), and the net-flow summary below. Super-admin
 * only — leaders sit at the top of the tree.
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { ArrowRight, Loader2, Plus, Search } from "lucide-react";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useStore } from "@/lib/store";
import { formatRM, formatDateTime } from "@/lib/format";
import { cn } from "@/lib/utils";
import { LeaderCashDialog, useLeaderCash } from "@/components/leader-cash";
import { DateRangeControl, useDateRange } from "@/components/date-range-control";
import { byInstant, inRange, rangeLabel } from "@/lib/date-range";

type LeaderTransfer = {
  transfer_id: number;
  from_leader_user_id: number;
  to_leader_user_id: number;
  amount: number;
  from_account_id: number | null;
  to_account_id: number | null;
  from_cash: boolean;
  to_cash: boolean;
  from_bank_transfer?: boolean;
  to_bank_transfer?: boolean;
  note: string | null;
  created_by_user_id: number;
  created_at: string;
};

export default function LeaderTransfersPage() {
  const me = useStore((s) => s.me);
  const entities = useStore((s) => s.entities);
  const users = useStore((s) => s.users);
  const entityName = useStore((s) => s.entityName);
  const userName = useStore((s) => s.userName);
  const bankAccounts = useStore((s) => s.transferAccounts);

  const accountLabel = useCallback(
    (id: number | null, cash: boolean, bank?: boolean) => {
      if (cash) return "Cash";
      if (bank) return "Bank Transfer";
      if (id == null) return "—";
      const a = bankAccounts.find((x) => x.account_id === id);
      return a ? (a.label ?? `${a.bank_name} ${a.account_number}`) : `#${id}`;
    },
    [bankAccounts],
  );

  /**
   * The leaders themselves — people, not companies.
   *
   * A settlement is Tiong paying KC; the company is only where the money sits.
   */
  // A CS desk's users list stops at its own company; transferLeaders carries
  // the rest of the house, names only.
  const transferLeaders = useStore((s) => s.transferLeaders);
  const leaders = useMemo(() => {
    const own = users.filter((u) => u.role === "company_leader" && u.status === "active");
    const seen = new Set(own.map((u) => u.user_id));
    return [
      ...own.map((u) => ({ user_id: u.user_id, full_name: u.full_name })),
      ...transferLeaders
        .filter((l) => l.status === "active" && !seen.has(l.user_id))
        .map((l) => ({ user_id: l.user_id, full_name: l.full_name })),
    ];
  }, [users, transferLeaders]);

  const [rows, setRows] = useState<LeaderTransfer[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [search, setSearch] = useState("");
  const { preset, range, applyPreset, setRangeEdge } = useDateRange("this_month");
  /** One leader's side of the ledger: what they sent (red) and got (green). */
  const [leaderFilter, setLeaderFilter] = useState<string>("all");
  const [open, setOpen] = useState(false);
  const { cash, reload: reloadCash } = useLeaderCash();
  /** The leader whose cash breakdown is open. */
  const [cashFor, setCashFor] = useState<number | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/leader-transfers");
      if (!res.ok) return;
      const data = (await res.json()) as { leader_transfers?: LeaderTransfer[] };
      setRows(data.leader_transfers ?? []);
    } catch {
      // transient
    } finally {
      setLoaded(true);
    }
  }, []);
  useEffect(() => {
    // Fetch-on-mount; setState after the await.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);

  /** The transfers inside the date range, newest first. */
  const inRangeRows = useMemo(
    () =>
      rows
        .filter((r) => inRange(r.created_at, range))
        .sort((a, b) => byInstant(b.created_at, a.created_at)),
    [rows, range],
  );
  const pickedLeader = leaderFilter === "all" ? null : Number(leaderFilter);

  // Per-leader net flow over the date range: sent, received, and net.
  const summary = useMemo(() => {
    const m = new Map<number, { sent: number; received: number }>();
    for (const l of leaders) m.set(l.user_id, { sent: 0, received: 0 });
    for (const r of inRangeRows) {
      // A leader moving their own money between bank and cash is neither
      // sent nor received.
      if (r.from_leader_user_id === r.to_leader_user_id) continue;
      const f = m.get(r.from_leader_user_id) ?? { sent: 0, received: 0 };
      f.sent += r.amount;
      m.set(r.from_leader_user_id, f);
      const t = m.get(r.to_leader_user_id) ?? { sent: 0, received: 0 };
      t.received += r.amount;
      m.set(r.to_leader_user_id, t);
    }
    return [...m.entries()].map(([id, v]) => ({
      id,
      name: userName(id),
      sent: v.sent,
      received: v.received,
      net: v.received - v.sent,
    }));
  }, [inRangeRows, leaders, userName]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return inRangeRows
      .filter(
        (r) =>
          pickedLeader === null ||
          r.from_leader_user_id === pickedLeader ||
          r.to_leader_user_id === pickedLeader,
      )
      .filter(
        (r) =>
          !q ||
          userName(r.from_leader_user_id).toLowerCase().includes(q) ||
          userName(r.to_leader_user_id).toLowerCase().includes(q) ||
          (r.note ?? "").toLowerCase().includes(q),
      );
  }, [inRangeRows, pickedLeader, search, userName]);

  const total = useMemo(() => filtered.reduce((a, r) => a + r.amount, 0), [filtered]);
  /** With a leader picked: money in minus money out over what is listed. */
  const pickedNet = useMemo(() => {
    if (pickedLeader === null) return null;
    let net = 0;
    for (const r of filtered) {
      if (r.from_leader_user_id === r.to_leader_user_id) continue;
      if (r.to_leader_user_id === pickedLeader) net += r.amount;
      else if (r.from_leader_user_id === pickedLeader) net -= r.amount;
    }
    return net;
  }, [filtered, pickedLeader]);

  if (me && me.role !== "super_admin") {
    return (
      <div className="py-24 text-center text-sm text-muted-foreground">
        Leader transfers are visible to administrators only.
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">Leader Transfers</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Settlements between leaders, and a leader&apos;s own moves between bank
            and cash — kept separate from expenses.
          </p>
        </div>
        <Button
          onClick={() => setOpen(true)}
          disabled={leaders.length < 1}
          className="cursor-pointer gap-1.5"
        >
          <Plus className="h-4 w-4" />
          New transfer
        </Button>
      </div>

      {/* Report: per-leader net flow. */}
      <div>
        <h2 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
          Net flow per leader{" "}
          <span className="font-normal normal-case">· {rangeLabel(range)}</span>
        </h2>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {summary.map((s) => (
            <Card key={s.id} size="sm" className="gap-1.5 px-4 py-3">
              <div className="flex items-center justify-between">
                <span className="text-sm font-medium">{s.name}</span>
                <span
                  className={cn(
                    "text-sm font-semibold tabular-nums",
                    s.net > 0 && "text-emerald-600 dark:text-emerald-400",
                    s.net < 0 && "text-red-600 dark:text-red-400",
                  )}
                >
                  {s.net > 0 ? "+" : ""}
                  {formatRM(s.net)}
                </span>
              </div>
              <div className="flex justify-between text-[11px] text-muted-foreground tabular-nums">
                <span>Received {formatRM(s.received)}</span>
                <span>Sent {formatRM(s.sent)}</span>
              </div>
              {/* Cash in hand now, from the opening and the cash transfers since. */}
              <button
                type="button"
                onClick={() => setCashFor(s.id)}
                className="flex cursor-pointer justify-between border-t border-border/60 pt-1.5 text-[11px] tabular-nums hover:underline"
              >
                <span className="text-muted-foreground">Cash now</span>
                {cash.get(s.id)?.cash_now != null ? (
                  <span className="font-medium">{formatRM(cash.get(s.id)!.cash_now!)}</span>
                ) : (
                  <span className="font-medium text-amber-700 dark:text-amber-400">
                    Opening not set
                  </span>
                )}
              </button>
            </Card>
          ))}
          {summary.length === 0 && (
            <p className="text-sm text-muted-foreground">No leaders yet.</p>
          )}
        </div>
      </div>

      {/* Ledger. */}
      <Card className="overflow-hidden p-0">
        <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-3">
          <span className="text-sm font-semibold">
            History{" "}
            <span className="font-normal text-muted-foreground">
              · {filtered.length} transfer{filtered.length === 1 ? "" : "s"} · {formatRM(total)} total
              {pickedNet !== null && (
                <>
                  {" · net "}
                  <span
                    className={cn(
                      "font-medium tabular-nums",
                      pickedNet > 0 && "text-emerald-600 dark:text-emerald-400",
                      pickedNet < 0 && "text-red-600 dark:text-red-400",
                    )}
                  >
                    {pickedNet > 0 ? "+" : ""}
                    {formatRM(pickedNet)}
                  </span>
                </>
              )}
            </span>
          </span>
          <div className="flex flex-wrap items-center gap-2">
          <DateRangeControl preset={preset} range={range} onPreset={applyPreset} onEdge={setRangeEdge} />
          <Select
            value={leaderFilter}
            onValueChange={(v) => v && setLeaderFilter(v)}
            items={[
              { value: "all", label: "All leaders" },
              ...leaders.map((l) => ({ value: String(l.user_id), label: l.full_name })),
            ]}
          >
            <SelectTrigger className="h-8 w-40 cursor-pointer text-[13px]">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all" className="cursor-pointer">
                All leaders
              </SelectItem>
              {leaders.map((l) => (
                <SelectItem key={l.user_id} value={String(l.user_id)} className="cursor-pointer">
                  {l.full_name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <div className="relative">
            <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              data-page-search
              title="Press ⌘F / Ctrl+F (or /) to jump here"
              placeholder="Search leader or note…"
              className="h-8 w-56 pl-7 text-[13px]"
            />
          </div>
          </div>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-border text-left text-[11px] uppercase tracking-wide text-muted-foreground">
                <th className="px-4 py-2 font-medium">Date</th>
                <th className="px-4 py-2 font-medium">From</th>
                <th className="px-4 py-2 font-medium">Out of</th>
                <th className="px-4 py-2 font-medium">To</th>
                <th className="px-4 py-2 font-medium">Into</th>
                <th className="px-4 py-2 text-right font-medium">Amount</th>
                <th className="px-4 py-2 font-medium">Note</th>
                <th className="px-4 py-2 font-medium">By</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((r) => {
                // Money out is red, money in green. A leader's own bank-to-cash
                // move is neither, so it stays plain.
                const own = r.from_leader_user_id === r.to_leader_user_id;
                const outCls = own ? "" : "text-red-600 dark:text-red-400";
                const inCls = own ? "" : "text-emerald-600 dark:text-emerald-400";
                const amountSide =
                  own || pickedLeader === null
                    ? null
                    : r.to_leader_user_id === pickedLeader
                      ? "in"
                      : "out";
                return (
                <tr key={r.transfer_id} className="border-b border-border/60 last:border-0">
                  <td className="whitespace-nowrap px-4 py-2 text-muted-foreground">
                    {formatDateTime(r.created_at)}
                  </td>
                  <td className={cn("whitespace-nowrap px-4 py-2 font-medium", outCls)}>
                    {userName(r.from_leader_user_id)}
                  </td>
                  <td className={cn("whitespace-nowrap px-4 py-2", outCls || "text-muted-foreground")}>
                    {accountLabel(r.from_account_id, r.from_cash, r.from_bank_transfer)}
                  </td>
                  <td className={cn("whitespace-nowrap px-4 py-2 font-medium", inCls)}>
                    <span className="inline-flex items-center gap-1.5">
                      <ArrowRight className="h-3 w-3 text-muted-foreground" />
                      {userName(r.to_leader_user_id)}
                    </span>
                  </td>
                  <td className={cn("whitespace-nowrap px-4 py-2", inCls || "text-muted-foreground")}>
                    {accountLabel(r.to_account_id, r.to_cash, r.to_bank_transfer)}
                  </td>
                  <td
                    className={cn(
                      "whitespace-nowrap px-4 py-2 text-right font-medium tabular-nums",
                      amountSide === "in" && "text-emerald-600 dark:text-emerald-400",
                      amountSide === "out" && "text-red-600 dark:text-red-400",
                    )}
                  >
                    {amountSide === "in" ? "+" : amountSide === "out" ? "−" : ""}
                    {formatRM(r.amount)}
                  </td>
                  <td className="max-w-[280px] truncate px-4 py-2 text-muted-foreground">
                    {r.note ?? "—"}
                  </td>
                  <td className="whitespace-nowrap px-4 py-2 text-muted-foreground">
                    {userName(r.created_by_user_id)}
                  </td>
                </tr>
                );
              })}
              {loaded && filtered.length === 0 && (
                <tr>
                  <td colSpan={8} className="px-4 py-10 text-center text-sm text-muted-foreground">
                    {rows.length === 0
                      ? "No leader transfers yet."
                      : "No transfers match the dates, leader or search."}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </Card>

      {open && (
        <NewTransferDialog
          leaders={leaders.map((l) => ({ id: l.user_id, name: l.full_name }))}
          onClose={() => setOpen(false)}
          onDone={() => {
            setOpen(false);
            void load();
            void reloadCash();
          }}
        />
      )}

      {cashFor !== null && (
        <LeaderCashDialog
          leader={{
            user_id: cashFor,
            full_name: userName(cashFor),
            username: users.find((u) => u.user_id === cashFor)?.username ?? "",
            opening_cash: users.find((u) => u.user_id === cashFor)?.opening_cash ?? null,
          }}
          cash={cash.get(cashFor)}
          canEdit={me?.role === "super_admin"}
          onClose={() => setCashFor(null)}
          onSaved={() => void reloadCash()}
        />
      )}
    </div>
  );
}

/** The value an "out of" / "into" picker carries: "cash", "" or an account id. */
const CASH_END = "cash";
/** Paid by bank, but not from/into one of our accounts — moves no balance. */
const BANK_END = "bank_transfer";

function NewTransferDialog({
  leaders,
  onClose,
  onDone,
}: {
  leaders: { id: number; name: string }[];
  onClose: () => void;
  onDone: () => void;
}) {
  const bankAccounts = useStore((s) => s.transferAccounts);
  const entities = useStore((s) => s.entities);
  const users = useStore((s) => s.users);
  const leaderMemberships = useStore((s) => s.leaderMemberships);
  const transferLeaders = useStore((s) => s.transferLeaders);
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  // "" = not recorded, "cash" = physical cash, otherwise a bank account id.
  const [fromEnd, setFromEnd] = useState("");
  const [toEnd, setToEnd] = useState("");
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);

  /**
   * Accounts belonging to a leader, or to one of its companies — the same rule
   * the server enforces, so the dropdown can't offer something the POST will
   * refuse.
   */
  const accountsFor = useCallback(
    (leaderUserId: string) => {
      // The pick is a person; the accounts hang off the companies they hold —
      // the one they sit on plus any granted since.
      const id = Number(leaderUserId);
      const leader = users.find((u) => u.user_id === id);
      const far = transferLeaders.find((l) => l.user_id === id);
      if (!leader && !far) return [];
      const held = new Set<number>(
        leader
          ? [
              leader.entity_id,
              ...leaderMemberships
                .filter((m) => m.user_id === leader.user_id)
                .map((m) => m.leader_entity_id),
            ]
          : far!.held_entity_ids,
      );
      const parentOf = (a: (typeof bankAccounts)[number]) =>
        a.entity_parent_id ??
        entities.find((e) => e.entity_id === a.entity_id)?.parent_entity_id ??
        null;
      return bankAccounts.filter((a) => {
        if (a.status !== "active") return false;
        const parent = parentOf(a);
        return held.has(a.entity_id) || (parent !== null && held.has(parent));
      });
    },
    [bankAccounts, entities, users, leaderMemberships, transferLeaders],
  );

  /** The end, as the API wants it. */
  const endFields = (value: string, side: "from" | "to") => {
    if (value === CASH_END) return { [`${side}_cash`]: true };
    if (value === BANK_END) return { [`${side}_bank_transfer`]: true };
    if (value) return { [`${side}_account_id`]: Number(value) };
    return {};
  };

  const amt = Number(amount.replace(/[,\s]/g, ""));
  /**
   * A leader can move money to themselves — between two of their own accounts,
   * or between an account and cash. Only a row whose two ends are the same
   * place moves nothing, and that is what's refused.
   */
  const sameEnd = from === to && (fromEnd === toEnd || (!fromEnd && !toEnd));
  const valid = !!from && !!to && !sameEnd && Number.isFinite(amt) && amt > 0;

  async function submit() {
    if (!valid || busy) return;
    setBusy(true);
    try {
      const res = await fetch("/api/leader-transfers", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          from_leader_user_id: Number(from),
          to_leader_user_id: Number(to),
          amount: amt,
          ...endFields(fromEnd, "from"),
          ...endFields(toEnd, "to"),
          note: note.trim() || undefined,
        }),
      });
      if (!res.ok) {
        const d = (await res.json().catch(() => null)) as { error?: string } | null;
        toast.error(d?.error ?? "Failed to record transfer");
        return;
      }
      toast.success("Leader transfer recorded");
      useStore.getState().refreshSoon();
      onDone();
    } catch {
      toast.error("Network error");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-md">
        <DialogTitle>New leader transfer</DialogTitle>
        <div className="mt-3 space-y-3">
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label>From leader</Label>
              <Select
                value={from || null}
                onValueChange={(v) => {
                  setFrom(v ?? "");
                  // The chosen account belonged to the old leader.
                  if (fromEnd !== CASH_END && fromEnd !== BANK_END) setFromEnd("");
                }}
              >
                <SelectTrigger className="h-9 w-full cursor-pointer">
                  <SelectValue placeholder="Sender" />
                </SelectTrigger>
                <SelectContent>
                  {leaders.map((l) => (
                    <SelectItem key={l.id} value={String(l.id)}>
                      {l.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label>To leader</Label>
              <Select
                value={to || null}
                onValueChange={(v) => {
                  setTo(v ?? "");
                  if (toEnd !== CASH_END && toEnd !== BANK_END) setToEnd("");
                }}
              >
                <SelectTrigger className="h-9 w-full cursor-pointer">
                  <SelectValue placeholder="Recipient" />
                </SelectTrigger>
                <SelectContent>
                  {leaders.map((l) => (
                    <SelectItem key={l.id} value={String(l.id)}>
                      {l.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            {/* Where the money physically moved. Optional: an older settlement
                nobody can place is better left blank than guessed at. */}
            <div className="space-y-1.5">
              <Label>Out of</Label>
              <Select
                value={fromEnd || null}
                onValueChange={(v) => setFromEnd(v ?? "")}
              >
                <SelectTrigger className="h-9 w-full cursor-pointer">
                  <SelectValue placeholder="Account / Cash / Bank Transfer" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={CASH_END}>Cash</SelectItem>
                  <SelectItem value={BANK_END}>Bank Transfer</SelectItem>
                  {accountsFor(from).map((a) => (
                    <SelectItem key={a.account_id} value={String(a.account_id)}>
                      {a.label ?? `${a.bank_name} ${a.account_number}`}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label>Into</Label>
              <Select value={toEnd || null} onValueChange={(v) => setToEnd(v ?? "")}>
                <SelectTrigger className="h-9 w-full cursor-pointer">
                  <SelectValue placeholder="Account / Cash / Bank Transfer" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={CASH_END}>Cash</SelectItem>
                  <SelectItem value={BANK_END}>Bank Transfer</SelectItem>
                  {accountsFor(to).map((a) => (
                    <SelectItem key={a.account_id} value={String(a.account_id)}>
                      {a.label ?? `${a.bank_name} ${a.account_number}`}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
          <div className="space-y-1.5">
            <Label>Amount (RM)</Label>
            <Input
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              placeholder="0.00"
              inputMode="decimal"
              className="h-9"
            />
          </div>
          <div className="space-y-1.5">
            <Label>Note (optional)</Label>
            <Input
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="What the settlement is for"
              className="h-9"
            />
          </div>
          <div className="flex justify-end gap-2 pt-1">
            <Button variant="ghost" onClick={onClose} className="cursor-pointer">
              Cancel
            </Button>
            <Button onClick={submit} disabled={!valid || busy} className="cursor-pointer gap-1.5">
              {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              Record transfer
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
