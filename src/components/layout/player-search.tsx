"use client";

import { useEffect, useRef, useState } from "react";
import { useStore } from "@/lib/store";
import type { Player } from "@/lib/types";
import { usePlayerProfile } from "@/components/player-name-link";
import { ClientOnly } from "@/components/client-only";
import { initialsOf, formatRM } from "@/lib/format";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { cn } from "@/lib/utils";
import { actionLabel, inSheetGrid, matchesAction } from "@/lib/shortcut-keys";
import { Search, X } from "lucide-react";

const MAX_RESULTS = 8;

/**
 * Global player lookup in the header — the thing CS reaches for when a player
 * messages them, from whatever page they happen to be on. Picking a result
 * opens the same profile modal the rest of the CRM uses, so nobody loses their
 * place navigating to the Players page and back.
 *
 * Searches the already-hydrated store rather than the API: every player in
 * scope is in memory, so results are instant — which matters when a production
 * round trip is about a second.
 */
export function PlayerSearch() {
  const [query, setQuery] = useState("");
  const [highlight, setHighlight] = useState(0);
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const searchPlayers = useStore((s) => s.searchPlayers);
  const entityName = useStore((s) => s.entityName);
  const companyInScope = useStore((s) => s.companyInScope);
  const selectedCompanyId = useStore((s) => s.selectedCompanyId);
  const selectedLeaderId = useStore((s) => s.selectedLeaderId);
  const { openPlayer } = usePlayerProfile();

  /**
   * Asked of the server, not filtered locally.
   *
   * The roster is far too large to hold in the browser, and this box is the
   * one thing CS uses constantly — so it debounces the typing and shows what
   * comes back, matching on member code, name, phone, Telegram and game login.
   */
  const [fetched, setFetched] = useState<Player[]>([]);
  // Derived, so clearing the box empties the list without a round trip or a
  // write-back from an effect.
  const results = query.trim() ? fetched : [];
  useEffect(() => {
    const q = query.trim();
    if (!q) return;
    let live = true;
    const timer = setTimeout(() => {
      void searchPlayers(q, { companyId: selectedCompanyId, limit: MAX_RESULTS }).then(
        (found) => {
          if (live) setFetched(found.filter((p) => companyInScope(p.company_entity_id)));
        },
      );
    }, 200);
    return () => {
      live = false;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, searchPlayers, selectedCompanyId, selectedLeaderId]);

  // Close on outside click or Escape.
  useEffect(() => {
    if (!open) return;
    function onPointerDown(e: MouseEvent) {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        setOpen(false);
        inputRef.current?.blur();
      }
    }
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  // ⌘E / Ctrl-E from anywhere — CS looks players up constantly. ⌘K was the
  // key first and still works, except in the spreadsheet grid: that takes
  // Google Sheets' keys, and there ⌘K is "insert link".
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      const oldKey =
        (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k" && !inSheetGrid(e.target);
      if (matchesAction(e, "searchPlayers") || oldKey) {
        e.preventDefault();
        inputRef.current?.focus();
        inputRef.current?.select();
      }
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  function pick(playerId: number) {
    openPlayer(playerId);
    setQuery("");
    setOpen(false);
    inputRef.current?.blur();
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (!results.length) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setHighlight((h) => (h + 1) % results.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setHighlight((h) => (h - 1 + results.length) % results.length);
    } else if (e.key === "Enter") {
      e.preventDefault();
      pick(results[Math.min(highlight, results.length - 1)].player_id);
    }
  }

  const showPanel = open && query.trim().length > 0;

  return (
    // On a phone the box shares its row with the pickers: it takes most of the
    // row while in use, and its results hang off the header at full width.
    <div
      ref={rootRef}
      className="w-[260px] max-sm:w-auto max-sm:min-w-20 max-sm:flex-1 max-sm:focus-within:min-w-3/5 sm:relative"
    >
      <div className="relative">
        <Search className="absolute left-0 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
        <input
          ref={inputRef}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setHighlight(0);
            setOpen(true);
          }}
          onFocus={() => setOpen(true)}
          onKeyDown={onKeyDown}
          placeholder="Search players…"
          aria-label="Search players"
          // Borderless to match the scope pickers beside it — the caret is the
          // focus cue, and the header's divider lines do the separating.
          className="h-9 w-full border-none bg-transparent pl-6 pr-14 text-sm outline-none max-sm:pr-8 max-sm:placeholder-shown:pr-0"
        />
        {query ? (
          <button
            onClick={() => {
              setQuery("");
              inputRef.current?.focus();
            }}
            aria-label="Clear search"
            // Same chip treatment as the shortcut badge it replaces, so the right end
            // of the borderless field doesn't change shape as you type.
            className="absolute right-2 top-1/2 inline-flex -translate-y-1/2 cursor-pointer items-center rounded border bg-muted p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        ) : (
          // Browser only: the server cannot know a Mac shows ⌘E, not Ctrl+E.
          <ClientOnly>
            <kbd className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 rounded border bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground max-sm:hidden">
              {actionLabel("searchPlayers")}
            </kbd>
          </ClientOnly>
        )}
      </div>

      {showPanel && (
        <div className="absolute left-0 right-0 top-full z-50 mt-1 overflow-hidden rounded-md border bg-popover shadow-lg max-sm:inset-x-2">
          {results.length === 0 ? (
            <p className="px-3 py-3 text-[12px] text-muted-foreground">
              No player matches “{query.trim()}”.
            </p>
          ) : (
            <ul className="max-h-[340px] overflow-y-auto py-1">
              {results.map((p, i) => (
                <li key={p.player_id}>
                  <button
                    onClick={() => pick(p.player_id)}
                    onMouseEnter={() => setHighlight(i)}
                    className={cn(
                      "flex w-full cursor-pointer items-center gap-2.5 px-2.5 py-2 text-left",
                      i === highlight && "bg-muted",
                    )}
                  >
                    <Avatar className="h-7 w-7 shrink-0">
                      <AvatarFallback className="text-[10px] font-semibold">
                        {initialsOf(p.full_name)}
                      </AvatarFallback>
                    </Avatar>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[13px] font-medium">
                        {p.full_name}
                      </span>
                      <span className="block truncate text-[11px] text-muted-foreground">
                        @{p.username} · {entityName(p.company_entity_id)}
                      </span>
                    </span>
                    <span className="shrink-0 text-right text-[11px]">
                      <span className="block text-muted-foreground">
                        Deposits
                      </span>
                      <span className="block font-medium tabular-nums">
                        {formatRM(p.total_deposits)}
                      </span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
