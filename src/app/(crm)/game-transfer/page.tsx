"use client";

import { useEffect, useMemo, useState } from "react";
import { useStore } from "@/lib/store";
import { useGameCredits, useHydratePlayers } from "@/lib/use-players";
import type { Player } from "@/lib/types";
import {
  formatRM,
  formatDateTime,
  formatDuration,
} from "@/lib/format";
import {
  IN_FLIGHT_TRANSFER_STATUSES,
  MAX_TRANSFER_ATTEMPTS,
  type GameTransfer,
} from "@/lib/types";
import { AssigneeCell } from "@/components/assignee-cell";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PlayerNameLink } from "@/components/player-name-link";
import { StatusBadge } from "@/components/status-badge";
import { ListLoading } from "@/components/list-loading";
import { ArrowLeftRight, Loader2, RotateCw, Search, UserCheck, X } from "lucide-react";
import { cn } from "@/lib/utils";

/** Transfers the agent still has in hand — the only ones worth claiming. */
const IN_FLIGHT = new Set<string>(IN_FLIGHT_TRANSFER_STATUSES);
import { toast } from "sonner";

/**
 * When a transfer last moved. Finished ones show the completed/failed time and
 * how long the move took; one still in flight shows how long it has been
 * running, which is the number CS actually watches — a transfer sitting in
 * "processing" is the agent failing to report back.
 */
function TransferTiming({ transfer }: { transfer: GameTransfer }) {
  // Stays null until mount, so SSR and the first client render agree.
  const [now, setNow] = useState<string | null>(null);
  useEffect(() => {
    const tick = () => setNow(new Date().toISOString());
    tick();
    const id = setInterval(tick, 30_000);
    return () => clearInterval(id);
  }, []);

  const started = transfer.started_at ?? transfer.created_at;
  const ended = transfer.completed_at;
  const inFlight = (
    IN_FLIGHT_TRANSFER_STATUSES as string[]
  ).includes(transfer.status);

  if (ended) {
    return (
      <div className="leading-snug">
        <div>{formatDateTime(ended)}</div>
        <div className="text-[11px] text-muted-foreground">
          took {formatDuration(started, ended)}
        </div>
      </div>
    );
  }

  if (inFlight) {
    return (
      <div className="leading-snug">
        <div className="text-muted-foreground">—</div>
        <div className="text-[11px] text-muted-foreground">
          {now ? `running ${formatDuration(started, now)}` : " "}
        </div>
      </div>
    );
  }

  // Finished before end times were being recorded.
  return <span className="text-muted-foreground italic">not recorded</span>;
}

export default function GameTransferPage() {
  const [playerQuery, setPlayerQuery] = useState("");
  const [playerId, setPlayerId] = useState<number | null>(null);
  const [fromGameSel, setFromGameSel] = useState("");
  const [toGameSel, setToGameSel] = useState("");
  const [amount, setAmount] = useState("");
  const [transferAll, setTransferAll] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set());
  const [bulkAssigning, setBulkAssigning] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [reprocessingId, setReprocessingId] = useState<number | null>(null);

  const transfers = useStore((s) => s.gameTransfers);
  const hydrated = useStore((s) => s.hydrated);
  const searchPlayers = useStore((s) => s.searchPlayers);
  const getBalance = useStore((s) => s.getCreditBalance);
  const createTransfer = useStore((s) => s.createGameTransfer);
  const reprocessTransfer = useStore((s) => s.reprocessGameTransfer);
  const playerById = useStore((s) => s.playerById);
  useHydratePlayers(useMemo(() => transfers.map((t) => t.player_id), [transfers]));
  const userName = useStore((s) => s.userName);
  const gamesFn = useStore((s) => s.games);
  const me = useStore((s) => s.me);
  const selectedCompanyId = useStore((s) => s.selectedCompanyId);
  const selectedLeaderId = useStore((s) => s.selectedLeaderId);
  const companyInScope = useStore((s) => s.companyInScope);

  const isViewer = me?.role === "viewer";
  const setAssignment = useStore((s) => s.setAssignment);
  const games = gamesFn();
  const fromGame = fromGameSel || games[0] || "";
  const toGame =
    toGameSel && toGameSel !== fromGame
      ? toGameSel
      : (games.find((g) => g !== fromGame) ?? "");

  /** Matched by the server — the roster is not held in the browser. */
  const [matched, setMatched] = useState<Player[]>([]);
  const playerMatches = playerQuery ? matched : [];
  useEffect(() => {
    if (!playerQuery) return;
    let live = true;
    const timer = setTimeout(() => {
      void searchPlayers(playerQuery, { companyId: selectedCompanyId, limit: 5 }).then(
        (rows) => {
          if (live) setMatched(rows.filter((p) => companyInScope(p.company_entity_id)));
        },
      );
    }, 200);
    return () => {
      live = false;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playerQuery, searchPlayers, selectedCompanyId, selectedLeaderId]);

  const scopedTransfers = useMemo(
    () =>
      transfers.filter((t) =>
        companyInScope(playerById(t.player_id)?.company_entity_id),
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [transfers, selectedCompanyId, selectedLeaderId, playerById],
  );

  // Only in-flight transfers are worth claiming — a completed or failed one has
  // nobody left to handle it. The agent does the work, so claiming is all CS can
  // do in bulk here.
  const selectableIds = useMemo(
    () =>
      isViewer
        ? []
        : scopedTransfers
            .filter((t) => IN_FLIGHT.has(t.status))
            .map((t) => t.transfer_id),
    [scopedTransfers, isViewer],
  );
  const selected = useMemo(
    () => selectableIds.filter((id) => selectedIds.has(id)),
    [selectableIds, selectedIds],
  );

  function toggleRow(transferId: number) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(transferId)) next.delete(transferId);
      else next.add(transferId);
      return next;
    });
  }

  function toggleAll() {
    setSelectedIds((prev) =>
      selected.length === selectableIds.length && selectableIds.length > 0
        ? new Set()
        : new Set([...prev, ...selectableIds]),
    );
  }

  /** Claim every selected transfer that isn't already someone else's. */
  async function handleBulkAssign() {
    if (selected.length === 0 || bulkAssigning) return;
    setBulkAssigning(true);
    const res = await setAssignment({ kind: "game_transfer", ids: selected });
    setBulkAssigning(false);
    if (!res.ok) {
      toast.error(res.error ?? "Could not assign");
      return;
    }
    toast.success(
      `${res.changed} transfer${res.changed === 1 ? "" : "s"} assigned to you`,
    );
    if (res.skipped) {
      toast.warning(`${res.skipped} skipped — already assigned to someone else`);
    }
    setSelectedIds(new Set());
  }

  const player = playerId ? playerById(playerId) : undefined;
  const balanceKnown = useGameCredits(useMemo(() => [playerId], [playerId]))(
    player?.player_id,
  );
  const fromBal = player ? getBalance(player.player_id, fromGame) : 0;
  // Derived, not stamped into the field — switching the source game or a
  // refreshed balance keeps "transfer all" meaning the whole current balance.
  const amt = transferAll ? fromBal : Number(amount) || 0;
  // Under "transfer all" the cached balance is not a gate — the agent moves
  // whatever is really there, and an empty wallet comes back as a failure with
  // a reason rather than a button that silently won't press.
  const canTransfer =
    !!player &&
    (transferAll || (amt > 0 && amt <= fromBal)) &&
    !!fromGame &&
    !!toGame &&
    fromGame !== toGame;

  async function handleTransfer() {
    if (!player || !canTransfer || submitting) return;
    setSubmitting(true);
    const res = await createTransfer({
      playerId: player.player_id,
      fromGame,
      toGame,
      // Under "transfer all" the amount is deliberately not sent: the agent
      // reads the real wallet, which our cached balance only approximates.
      amount: transferAll ? undefined : amt,
      transferAll,
    });
    setSubmitting(false);
    if (!res.ok) {
      toast.error(res.error ?? "Transfer failed");
      return;
    }
    toast.success(
      transferAll
        ? `Transfer queued — all ${fromGame} credits to ${toGame}, waiting for the agent`
        : `Transfer queued — ${formatRM(amt)} from ${fromGame} to ${toGame}, waiting for the agent`,
    );
    setAmount("");
    setTransferAll(false);
  }

  /**
   * Re-queue a failed transfer. Nothing moved when it failed, so this is the
   * same request again rather than a correction — the server re-checks the
   * balance, which may have changed since.
   */
  async function handleReprocess(t: GameTransfer) {
    if (reprocessingId !== null) return;
    setReprocessingId(t.transfer_id);
    const res = await reprocessTransfer(t.transfer_id);
    setReprocessingId(null);
    if (!res.ok) {
      toast.error(res.error ?? "Could not reprocess");
      return;
    }
    toast.success(
      t.transfer_all
        ? `Transfer re-queued — all ${t.from_game} credits to ${t.to_game}, waiting for the agent`
        : `Transfer re-queued — ${formatRM(t.transfer_amount)} from ${t.from_game} to ${t.to_game}, waiting for the agent`,
    );
  }

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-2xl font-semibold">Game Credit Transfer</h1>
        <p className="text-sm text-muted-foreground mt-1">
          Move credits between games for a single player
        </p>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
        {!isViewer && (
          <Card className="lg:col-span-1">
            <CardHeader>
              <CardTitle className="text-base flex items-center gap-2">
                <ArrowLeftRight className="h-4 w-4 text-primary" />
                New Transfer
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="space-y-2">
                <Label>Player</Label>
                <div className="relative">
                  <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                  <input
                    value={player ? `${player.full_name} (@${player.username})` : playerQuery}
                    onChange={(e) => {
                      setPlayerQuery(e.target.value);
                      setPlayerId(null);
                    }}
                    data-page-search
                    title="Press ⌘F / Ctrl+F (or /) to jump here"
                    placeholder="Search player…"
                    className="h-9 w-full rounded-md border border-input bg-background pl-9 pr-3 text-sm outline-none focus:border-ring focus:ring-2 focus:ring-ring/30"
                  />
                  {!player && playerMatches.length > 0 && (
                    <div className="absolute left-0 right-0 top-full mt-1 z-10 rounded-md border bg-popover shadow-md">
                      {playerMatches.map((p) => (
                        <button
                          key={p.player_id}
                          onClick={() => {
                            setPlayerId(p.player_id);
                            setPlayerQuery("");
                          }}
                          className="flex w-full items-center justify-between px-3 py-2 text-left text-sm hover:bg-muted cursor-pointer"
                        >
                          <div>
                            <div className="font-medium">{p.full_name}</div>
                            <div className="text-[10px] text-muted-foreground">
                              @{p.username}
                            </div>
                          </div>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              <div className="space-y-2">
                <Label>From Game</Label>
                <Select value={fromGame} onValueChange={(v) => setFromGameSel(v ?? "")}>
                  <SelectTrigger className="h-9 w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {games.map((g) => (
                      <SelectItem key={g} value={g}>
                        {g}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {player && (
                  <p className="text-[11px] text-muted-foreground">
                    Current balance: <span className="font-medium">{balanceKnown ? formatRM(fromBal) : "…"}</span>
                  </p>
                )}
              </div>

              <div className="space-y-2">
                <Label>To Game</Label>
                <Select value={toGame} onValueChange={(v) => setToGameSel(v ?? "")}>
                  <SelectTrigger className="h-9 w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {games
                      .filter((g) => g !== fromGame)
                      .map((g) => (
                        <SelectItem key={g} value={g}>
                          {g}
                        </SelectItem>
                      ))}
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-2">
                <div className="flex items-center justify-between gap-3">
                  {/* "Transfer all" means the whole current balance, which is
                      already shown under From Game — so the field it would
                      duplicate is dropped rather than filled in and disabled. */}
                  {!transferAll && <Label>Amount (RM)</Label>}
                  <label
                    className={cn(
                      "flex cursor-pointer items-center gap-1.5 text-[11px] text-muted-foreground select-none",
                      transferAll && "ml-auto",
                    )}
                  >
                    <input
                      type="checkbox"
                      className="cursor-pointer"
                      checked={transferAll}
                      disabled={!player || fromBal <= 0}
                      onChange={(e) => setTransferAll(e.target.checked)}
                    />
                    Transfer all
                  </label>
                </div>
                {!transferAll && (
                  <>
                    <Input
                      type="number"
                      value={amount}
                      onChange={(e) => setAmount(e.target.value)}
                      placeholder="0.00"
                      min={0}
                      max={fromBal}
                    />
                    {player && balanceKnown && amt > fromBal && (
                      <p className="text-[11px] text-red-600 dark:text-red-400">Exceeds current balance</p>
                    )}
                  </>
                )}
              </div>

              <Button
                onClick={handleTransfer}
                disabled={!canTransfer || submitting}
                className="w-full h-9 cursor-pointer"
              >
                {submitting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                Transfer Credits
              </Button>
            </CardContent>
          </Card>
        )}

        <Card
          className={
            isViewer
              ? "lg:col-span-3 p-0 gap-0 overflow-hidden"
              : "lg:col-span-2 p-0 gap-0 overflow-hidden"
          }
        >
          <CardHeader className="border-b">
            <div className="flex items-center gap-2">
              <CardTitle className="text-base">Recent Transfers</CardTitle>
              {selected.length > 0 && (
                <div className="ml-auto flex items-center gap-1.5">
                  <span className="mr-1 text-[11px] font-medium">
                    {selected.length} selected
                  </span>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => void handleBulkAssign()}
                    disabled={bulkAssigning}
                    title="Claim these so other agents can see you're on them"
                    className="cursor-pointer"
                  >
                    {bulkAssigning ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <UserCheck className="h-3.5 w-3.5" />
                    )}
                    Assign to me
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => setSelectedIds(new Set())}
                    disabled={bulkAssigning}
                    className="cursor-pointer"
                  >
                    <X className="h-3.5 w-3.5" />
                    Clear
                  </Button>
                </div>
              )}
            </div>
          </CardHeader>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-muted/50 text-muted-foreground">
                <tr>
                  {!isViewer && (
                    <th className="w-8 px-3 py-2.5">
                      <input
                        type="checkbox"
                        aria-label="Select all in-flight transfers"
                        checked={
                          selectableIds.length > 0 &&
                          selected.length === selectableIds.length
                        }
                        ref={(el) => {
                          if (el) {
                            el.indeterminate =
                              selected.length > 0 &&
                              selected.length < selectableIds.length;
                          }
                        }}
                        onChange={toggleAll}
                        disabled={selectableIds.length === 0 || bulkAssigning}
                        className="cursor-pointer disabled:cursor-not-allowed"
                      />
                    </th>
                  )}
                  <th className="px-3 py-2.5 text-left font-medium">Date</th>
                  <th className="px-3 py-2.5 text-left font-medium">Player</th>
                  <th className="px-3 py-2.5 text-left font-medium">From</th>
                  <th className="px-3 py-2.5 text-left font-medium">To</th>
                  <th className="px-3 py-2.5 text-right font-medium">Amount</th>
                  <th className="px-3 py-2.5 text-left font-medium">
                    Requested by
                  </th>
                  <th className="px-3 py-2.5 text-left font-medium">
                    Handled by
                  </th>
                  <th className="px-3 py-2.5 text-left font-medium">Status</th>
                  <th className="px-3 py-2.5 text-left font-medium">Updated</th>
                </tr>
              </thead>
              <tbody>
                {scopedTransfers.length === 0 && (
                  <tr className="border-t">
                    <td
                      colSpan={isViewer ? 9 : 10}
                      className="px-3 py-10 text-center text-sm text-muted-foreground"
                    >
                      {!hydrated ? (
                        <ListLoading className="py-0" label="Loading transfers…" />
                      ) : (
                        "No game transfers yet — they will show up here once credits are moved between games."
                      )}
                    </td>
                  </tr>
                )}
                {scopedTransfers.map((t) => {
                  const p = playerById(t.player_id);
                  const selectable = !isViewer && IN_FLIGHT.has(t.status);
                  return (
                    <tr
                      key={t.transfer_id}
                      className={cn(
                        "border-t",
                        selectedIds.has(t.transfer_id) && selectable
                          ? "bg-primary/5 hover:bg-primary/10"
                          : "hover:bg-muted/30",
                      )}
                    >
                      {!isViewer && (
                        <td className="px-3 py-2">
                          <input
                            type="checkbox"
                            aria-label={`Select transfer ${t.transfer_id}`}
                            checked={selectable && selectedIds.has(t.transfer_id)}
                            onChange={() => toggleRow(t.transfer_id)}
                            disabled={!selectable || bulkAssigning}
                            className="cursor-pointer disabled:cursor-not-allowed"
                          />
                        </td>
                      )}
                      <td className="px-3 py-2 whitespace-nowrap text-[12px]">
                        {formatDateTime(t.created_at)}
                      </td>
                      <td className="px-3 py-2">
                        <PlayerNameLink playerId={t.player_id}>
                          {p?.username ?? `P-${t.player_id}`}
                        </PlayerNameLink>
                      </td>
                      <td className="px-3 py-2 text-[12px]">{t.from_game}</td>
                      <td className="px-3 py-2 text-[12px]">{t.to_game}</td>
                      <td className="px-3 py-2 text-right font-medium whitespace-nowrap">
                        {/* 0 is a placeholder until the agent reports what it
                            actually moved — showing RM 0.00 would read as a
                            transfer of nothing. */}
                        {t.transfer_all && t.transfer_amount === 0 ? (
                          <span className="text-muted-foreground italic">All</span>
                        ) : (
                          <>
                            {formatRM(t.transfer_amount)}
                            {t.transfer_all && (
                              <span className="ml-1 text-[10px] text-muted-foreground">all</span>
                            )}
                          </>
                        )}
                      </td>
                      <td className="px-3 py-2 text-[12px] text-muted-foreground">
                        {userName(t.handled_by_user_id)}
                      </td>
                      <td className="px-3 py-2 align-top">
                        <AssigneeCell
                          kind="game_transfer"
                          id={t.transfer_id}
                          assignedToUserId={t.assigned_to_user_id}
                        />
                      </td>
                      <td className="px-3 py-2 align-top">
                        <StatusBadge
                          status={t.status}
                          // "pending" here means queued for the agent, not
                          // awaiting a person.
                          label={t.status === "pending" ? "Initializing" : undefined}
                        />
                        {t.status === "solving" && (
                          <p className="mt-1 text-[11px] text-violet-700 dark:text-violet-300">
                            recovering — attempt {t.attempt_count} of{" "}
                            {MAX_TRANSFER_ATTEMPTS}
                          </p>
                        )}
                        {t.status === "processing" && t.attempt_count > 1 && (
                          <p className="mt-1 text-[11px] text-amber-600 dark:text-amber-400">
                            retry {t.attempt_count} of {MAX_TRANSFER_ATTEMPTS}
                          </p>
                        )}
                        {t.note && (
                          <p
                            className={`mt-1 max-w-[220px] text-[11px] leading-snug ${
                              t.status === "failed"
                                ? "text-red-600 dark:text-red-400"
                                : "text-muted-foreground"
                            }`}
                            title={t.note}
                          >
                            {t.note}
                          </p>
                        )}
                        {t.status === "failed" && !t.note && (
                          <p className="mt-1 text-[11px] italic text-muted-foreground">
                            No reason given
                          </p>
                        )}
                        {/* Sits under the reason it answers. A failed transfer
                            moved nothing, so this re-queues the same move. */}
                        {t.status === "failed" && !isViewer && (
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => void handleReprocess(t)}
                            disabled={reprocessingId !== null}
                            title="Queue this transfer for the agent again — nothing was moved when it failed"
                            className="mt-1.5 h-7 cursor-pointer px-2 text-[11px]"
                          >
                            {reprocessingId === t.transfer_id ? (
                              <Loader2 className="h-3 w-3 animate-spin" />
                            ) : (
                              <RotateCw className="h-3 w-3" />
                            )}
                            Reprocess
                          </Button>
                        )}
                      </td>
                      <td className="px-3 py-2 align-top whitespace-nowrap text-[12px]">
                        <TransferTiming transfer={t} />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </Card>
      </div>
    </div>
  );
}
