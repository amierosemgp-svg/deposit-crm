"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useStore } from "@/lib/store";
import type { BotCommand } from "@/lib/types";
import { formatRM } from "@/lib/format";
import { SearchableSelect } from "@/components/searchable-select";
import { Button } from "@/components/ui/button";
import { Bot, Check, Copy, Loader2, RefreshCw } from "lucide-react";
import { toast } from "sonner";

const OPEN = new Set(["pending", "running"]);

async function fetchCommands(playerId: number): Promise<BotCommand[] | null> {
  const res = await fetch(`/api/players/${playerId}/bot-commands`, { cache: "no-store" });
  if (!res.ok) return null;
  const data = (await res.json()) as { commands: BotCommand[] };
  return data.commands;
}

function timeOf(iso: string | null | undefined): string {
  if (!iso) return "";
  return new Date(iso).toLocaleTimeString("en-MY", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone: "Asia/Kuala_Lumpur",
  });
}

/** What CS reads for a command that did not work. */
function failureText(c: BotCommand): string {
  if (c.status === "expired") return c.error ?? "No bot picked this up in time.";
  return c.error ?? "The bot reported a failure.";
}

/**
 * Ask the bot to work in a game back office for this player:
 *   - open a new account in a game (create_player), and
 *   - read a linked account's balance (check_balance).
 *
 * Both are queued; the PC holding that game's kiosk does them between money
 * jobs, usually within seconds. While one is open this polls every 3s.
 */
export function BotGameActions({ playerId }: { playerId: number }) {
  const playerById = useStore((s) => s.playerById);
  const gamesFn = useStore((s) => s.games);
  const refresh = useStore((s) => s.refresh);
  const player = playerById(playerId);

  const [commands, setCommands] = useState<BotCommand[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  // The password of the account just requested — shown once, kept only here.
  const [newPassword, setNewPassword] = useState<{ game: string; password: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const seenOpen = useRef<Set<number>>(new Set());

  const load = useCallback(async () => {
    const rows = await fetchCommands(playerId);
    if (rows) setCommands(rows);
  }, [playerId]);

  useEffect(() => {
    let live = true;
    fetchCommands(playerId).then((rows) => {
      if (live && rows) setCommands(rows);
    });
    return () => {
      live = false;
    };
  }, [playerId]);

  const anyOpen = commands.some((c) => OPEN.has(c.status));
  useEffect(() => {
    if (!anyOpen) return;
    const t = setInterval(() => {
      fetchCommands(playerId).then((rows) => {
        if (rows) setCommands(rows);
      });
    }, 3000);
    return () => clearInterval(t);
  }, [anyOpen, playerId]);

  // A new account the bot opened shows up in the player's linked list only
  // after the store reloads the player — so reload when a request we saw open
  // comes back completed.
  useEffect(() => {
    let finished = false;
    for (const c of commands) {
      if (c.command !== "create_player") continue;
      if (OPEN.has(c.status)) seenOpen.current.add(c.command_id);
      else if (c.status === "completed" && seenOpen.current.delete(c.command_id)) finished = true;
    }
    if (finished) void refresh();
  }, [commands, refresh]);

  async function post(body: Record<string, unknown>) {
    const res = await fetch(`/api/players/${playerId}/bot-commands`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = (await res.json().catch(() => ({}))) as {
      command?: BotCommand;
      deduped?: boolean;
      password?: string;
      error?: string;
    };
    if (!res.ok) throw new Error(data.error ?? "Request failed");
    await load();
    return data;
  }

  async function openAccount(game: string) {
    if (busy) return;
    setBusy(`create:${game}`);
    try {
      const data = await post({ command: "create_player", game });
      if (data.password) {
        setNewPassword({ game, password: data.password });
        setCopied(false);
      }
      toast.success(
        data.deduped
          ? `A ${game} account is already being opened for this player`
          : `Asked the bot to open a ${game} account`,
      );
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  async function checkBalance(game: string, login: string) {
    if (busy) return;
    setBusy(`check:${game}:${login}`);
    try {
      await post({ command: "check_balance", game, game_username: login });
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  const accounts = player?.game_accounts ?? [];

  // Newest check per (game, login), newest account request per game.
  const latestCheck = useMemo(() => {
    const m = new Map<string, BotCommand>();
    for (const c of commands) {
      if (c.command !== "check_balance") continue;
      const key = `${String(c.params?.game ?? "").toLowerCase()}::${String(c.params?.game_username ?? "").toLowerCase()}`;
      if (!m.has(key)) m.set(key, c);
    }
    return m;
  }, [commands]);
  const recentCreates = commands.filter((c) => c.command === "create_player").slice(0, 3);

  return (
    <div className="mb-3 space-y-2 rounded-md border bg-muted/10 p-2.5">
      <div className="flex flex-wrap items-center gap-2">
        <span className="flex items-center gap-1 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
          <Bot className="h-3 w-3" /> Bot
        </span>
        <SearchableSelect
          value={null}
          onValueChange={(g) => void openAccount(g)}
          options={gamesFn()}
          placeholder={busy?.startsWith("create:") ? "Asking the bot…" : "Open account with bot"}
          searchPlaceholder="Search game…"
          disabled={!!busy}
          className="h-8 w-[200px] text-[12px]"
        />
      </div>

      {newPassword && (
        <div className="flex items-center gap-2 rounded border border-amber-300 bg-amber-50 px-2 py-1.5 text-[12px] dark:border-amber-700 dark:bg-amber-950/40">
          <span>
            New {newPassword.game} password, shown once — give it to the player:{" "}
            <span className="font-mono font-semibold">{newPassword.password}</span>
          </span>
          <Button
            variant="ghost"
            size="icon-sm"
            className="h-6 w-6 cursor-pointer"
            aria-label="Copy password"
            onClick={() => {
              void navigator.clipboard.writeText(newPassword.password);
              setCopied(true);
            }}
          >
            {copied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
          </Button>
        </div>
      )}

      {recentCreates.length > 0 && (
        <ul className="space-y-0.5 text-[12px]">
          {recentCreates.map((c) => (
            <li key={c.command_id} className="flex items-center gap-1.5">
              {OPEN.has(c.status) ? (
                <Loader2 className="h-3 w-3 animate-spin text-muted-foreground" />
              ) : null}
              <span className="text-muted-foreground">{timeOf(c.created_at)}</span>
              <span className="font-medium">{String(c.params?.game ?? "")}</span>
              {c.status === "pending" && <span className="text-muted-foreground">waiting for the bot…</span>}
              {c.status === "running" && <span className="text-muted-foreground">bot is opening it…</span>}
              {c.status === "completed" && (
                <span className="text-emerald-700 dark:text-emerald-400">
                  opened <span className="font-mono">{String(c.result?.game_username ?? "")}</span>
                  {c.result?.confirmed_by_search === false && " — not yet found by search, look once in the back office"}
                </span>
              )}
              {(c.status === "failed" || c.status === "expired") && (
                <span className="text-rose-700 dark:text-rose-400">{failureText(c)}</span>
              )}
            </li>
          ))}
        </ul>
      )}

      {accounts.length > 0 && (
        <ul className="space-y-1 text-[12px]">
          {accounts.map((a) => {
            const key = `${a.game_name.toLowerCase()}::${a.game_username.toLowerCase()}`;
            const c = latestCheck.get(key);
            const checking = (c && OPEN.has(c.status)) || busy === `check:${a.game_name}:${a.game_username}`;
            return (
              <li key={key} className="flex flex-wrap items-center gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  className="h-6 cursor-pointer px-2 text-[11px]"
                  disabled={!!checking}
                  onClick={() => void checkBalance(a.game_name, a.game_username)}
                >
                  {checking ? <Loader2 className="h-3 w-3 animate-spin" /> : <RefreshCw className="h-3 w-3" />}
                  Check balance
                </Button>
                <span className="font-medium">{a.game_name}</span>
                <span className="font-mono text-muted-foreground">{a.game_username}</span>
                {c && c.status === "completed" && typeof c.result?.balance === "number" && (
                  <span>
                    <span className="font-semibold">{formatRM(c.result.balance as number)}</span>{" "}
                    <span className="text-muted-foreground">
                      read {timeOf(String(c.result?.checked_at ?? c.completed_at ?? ""))}
                    </span>
                  </span>
                )}
                {c && (c.status === "failed" || c.status === "expired") && (
                  <span className="text-rose-700 dark:text-rose-400">{failureText(c)}</span>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
