"use client";

import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { DateRange } from "@/lib/date-range";

/**
 * The Transactions sheets' saved rows: the newest page of the period, then
 * further back as someone scrolls, searches or copies.
 *
 * A month is 22,000 deposits here — 19 MB — and it used to be read whole on
 * opening the sheet, after every save, and every five minutes.
 */

/** Stamp on a range row edited in place — see patchRangeRow. */
const EDITED_AT = "__edited_at";
/** Rows in one step of a sheet: what it opens with, and each step further back. */
const PAGE_ROWS = 1000;
/** Rows per request when the rest of a range is wanted at once. */
const BULK_ROWS = 2000;
/**
 * The most rows a search will bring into the browser. Past it the sheet says
 * so — the count and the sums still cover the whole range.
 */
export const MAX_SEARCH_ROWS = 60_000;
/** The newest rows each heartbeat re-reads. */
const HEAD_ROWS = 300;
/** Every 5th beat (5 minutes) re-reads every row loaded so far instead. */
export const FULL_EVERY_BEATS = 5;
/**
 * The sheets big enough to load as they are scrolled. The server knows these
 * two's sums the way the sheet counts them; the others hold a few hundred rows
 * a month and load whole.
 */
const isLazySheet = (which: string) => which === "deposit" || which === "withdrawal";

type SheetTotals = { rows: number; excluded?: number; amount: number; bonus?: number; total?: number };
type SheetPage = { rows?: unknown[]; totals?: SheetTotals };
type RangeSheet = {
  rows: unknown[];
  /** For the whole range, whatever part of it is loaded. */
  totals: SheetTotals;
  /** Which range, casino and leader these rows are for. */
  range: string;
  /** The oldest row fetched, `date|id`; null once the range is all here. */
  cursor: string | null;
};

/** A range row's id, whichever sheet it is from. */
function sheetRowKey(r: unknown): unknown {
  const o = r as Record<string, unknown>;
  return (
    o.deposit_id ?? o.withdrawal_id ?? o.transfer_id ?? o.transaction_id ?? o.cash_out_id ?? o.expense_id ?? r
  );
}

/** The column each sheet is ordered by, newest first (see /api/worksheet/rows). */
const SHEET_ORDER_COLUMN: Record<string, string> = {
  deposit: "deposit_date",
  leaderwithdrawal: "occurred_at",
  expense: "expense_date",
};
/** Where a row sits in its sheet's order, as /api/worksheet/rows reads it. */
function sheetCursor(which: string, r: unknown): string {
  return `${(r as Record<string, unknown>)[SHEET_ORDER_COLUMN[which] ?? "created_at"]}|${sheetRowKey(r)}`;
}
/** Whether a row belongs above the cursor — in the part of the range fetched. */
function isAboveCursor(which: string, r: unknown, cursor: string | null): boolean {
  if (cursor === null) return true;
  const [at, id] = sheetCursor(which, r).split("|");
  const [floorAt, floorId] = cursor.split("|");
  const gap = Date.parse(at) - Date.parse(floorAt);
  return gap > 0 || (gap === 0 && Number(id) >= Number(floorId));
}

/** `leaderCasinoIds`: a picked leader's casinos, comma-joined; null for none. */
export function useSheetRows<Tab extends string>(
  range: DateRange,
  selectedCompanyId: number | null,
  leaderCasinoIds: string | null,
) {
  const [rangeRows, setRangeRows] = useState<Partial<Record<Tab, RangeSheet>>>({});
  // What a fetch reads when it sets off, without being rebuilt by every row.
  const rangeRowsRef = useRef(rangeRows);
  useLayoutEffect(() => {
    rangeRowsRef.current = rangeRows;
  }, [rangeRows]);
  const rangeKey = `${range.from}|${range.to}|${selectedCompanyId}|${leaderCasinoIds}`;
  /**
   * An in-place edit on a range row. The row is stamped with when, so a range
   * fetch that set off before the edit doesn't land the old row back over it —
   * the next poll brings the saved state.
   */
  const patchRangeRow = useCallback(
    <T,>(which: Tab, match: (row: T) => boolean, fn: (row: T) => T) => {
      const at = Date.now();
      setRangeRows((prev) => {
        const sheet = prev[which];
        if (!sheet) return prev;
        return {
          ...prev,
          [which]: {
            ...sheet,
            rows: sheet.rows.map((r) => (match(r as T) ? { ...fn(r as T), [EDITED_AT]: at } : r)),
          },
        };
      });
    },
    [],
  );
  /**
   * One request for the sheet's rows. `only` narrows the rows and never the
   * totals — see /api/worksheet/rows.
   */
  const fetchSheetRows = useCallback(
    async (
      which: Tab,
      only: { limit: number; offset?: number; before?: string; ids?: number[]; after_id?: number },
      totals: boolean,
      signal?: AbortSignal,
    ): Promise<SheetPage | null> => {
      // Claims come whole with /api/state; asking here only ever got a 400.
      if (which === "claim") return null;
      const qs = new URLSearchParams({ sheet: which });
      for (const [k, v] of Object.entries(only)) if (v !== undefined) qs.set(k, String(v));
      if (!totals) qs.set("totals", "0");
      if (range.from) qs.set("from", range.from);
      if (range.to) qs.set("to", range.to);
      if (selectedCompanyId != null) qs.set("company", String(selectedCompanyId));
      if (leaderCasinoIds !== null && isLazySheet(which)) qs.set("companies", leaderCasinoIds);
      const res = await fetch(`/api/worksheet/rows?${qs}`, { signal });
      return res.ok ? ((await res.json()) as SheetPage) : null;
    },
    [range.from, range.to, selectedCompanyId, leaderCasinoIds],
  );

  /**
   * The rows below `before`, several requests side by side. The cursor holds
   * still while new rows land at the top, so the offsets under it do too.
   * Asks for `want` rows; with `toEnd`, carries on until the range runs out.
   */
  const fetchBelow = useCallback(
    async (
      which: Tab,
      before: string,
      want: number,
      toEnd: boolean,
      signal?: AbortSignal,
    ): Promise<{ rows: unknown[]; cursor: string | null }> => {
      const pages: unknown[][] = [];
      let next = 0;
      let count = Math.max(1, Math.ceil(want / BULK_ROWS));
      let ended = false;
      const worker = async () => {
        while (next < count) {
          const i = next++;
          const page = await fetchSheetRows(
            which,
            { limit: BULK_ROWS, offset: i * BULK_ROWS, before },
            false,
            signal,
          );
          if (!page) throw new Error("page failed");
          pages[i] = page.rows ?? [];
          if (pages[i].length < BULK_ROWS) ended = true;
          else if (toEnd && i === count - 1) count++;
        }
      };
      await Promise.all(Array.from({ length: Math.min(4, count) }, worker));
      const rows = pages.flat();
      const last = rows.at(-1);
      return { rows, cursor: ended ? null : last ? sheetCursor(which, last) : before };
    },
    [fetchSheetRows],
  );

  /**
   * Put freshly read rows on the sheet. `merge` is given what is there now —
   * only ever rows of this same range — and says what should be. A row edited
   * here while the read was in flight keeps the edit.
   */
  const landRows = useCallback(
    (
      which: Tab,
      startedAt: number,
      merge: (sheet: RangeSheet | undefined) => Omit<RangeSheet, "range"> | null,
    ) =>
      setRangeRows((prev) => {
        const now = prev[which]?.range === rangeKey ? prev[which] : undefined;
        const next = merge(now);
        if (!next) return prev;
        const edited = new Map<unknown, unknown>();
        for (const r of now?.rows ?? []) {
          const at = (r as Record<string, unknown>)[EDITED_AT];
          if (typeof at === "number" && at >= startedAt) edited.set(sheetRowKey(r), r);
        }
        const rows = edited.size ? next.rows.map((r) => edited.get(sheetRowKey(r)) ?? r) : next.rows;
        return { ...prev, [which]: { ...next, rows, range: rangeKey } };
      }),
    [rangeKey],
  );

  const loadRangeRows = useCallback(
    /**
     * `full` opens the range, or re-reads every row of it loaded so far.
     * `head` is the heartbeat: only the newest rows, laid over the rest — what
     * a colleague just keyed is at the top, and a month here is 22,000
     * deposits. Resolves false when a full load could not fetch its range.
     */
    async (which: Tab, mode: "full" | "head" = "full", signal?: AbortSignal): Promise<boolean> => {
      const startedAt = Date.now();
      try {
        const limit = mode === "head" ? HEAD_ROWS : isLazySheet(which) ? PAGE_ROWS : BULK_ROWS;
        const first = await fetchSheetRows(which, { limit }, true, signal);
        if (!first) return mode === "head";
        const top = first.rows ?? [];
        const totals = first.totals ?? { rows: top.length, amount: 0 };
        const last = top.at(-1);
        let fresh = top;
        let cursor = top.length < limit || !last ? null : sheetCursor(which, last);

        const held = rangeRowsRef.current[which];
        const here = held?.range === rangeKey ? held : undefined;
        if (mode === "full" && cursor !== null) {
          const toEnd = !isLazySheet(which) || here?.cursor === null;
          const deeper = (toEnd ? totals.rows : (here?.rows.length ?? 0)) - top.length;
          if (toEnd || deeper > 0) {
            const rest = await fetchBelow(which, cursor, deeper, toEnd, signal);
            fresh = top.concat(rest.rows);
            cursor = rest.cursor;
          }
        }
        landRows(which, startedAt, (sheet) => {
          if (!sheet) return mode === "head" ? null : { rows: fresh, totals, cursor };
          if (cursor === null) return { rows: fresh, totals, cursor };
          // Below the oldest row just read, what is on screen stands.
          const seen = new Set(fresh.map(sheetRowKey));
          const older = sheet.rows.filter(
            (r) => !seen.has(sheetRowKey(r)) && !isAboveCursor(which, r, cursor),
          );
          const deeper = sheet.cursor === null || older.length > 0;
          return {
            rows: older.length ? fresh.concat(older) : fresh,
            totals,
            cursor: deeper ? sheet.cursor : cursor,
          };
        });
        return true;
      } catch {
        // Keep whatever is on screen; the next refresh or poll retries.
        return signal?.aborted ?? false;
      }
    },
    [fetchSheetRows, fetchBelow, landRows, rangeKey],
  );

  /**
   * Re-read just the rows something here changed: the ones named, and with
   * `after`, any made since that id. A named row that does not come back was
   * deleted, or moved out of the range, and leaves the sheet.
   *
   * Every save used to re-read the whole month for this.
   */
  const reloadRows = useCallback(
    async (which: Tab, changed: { ids?: number[]; after?: number }): Promise<void> => {
      const startedAt = Date.now();
      const ids = changed.ids?.filter((id) => Number.isInteger(id) && id > 0);
      if (changed.after === undefined && !ids?.length) return;
      // Nothing to lay a few rows over yet, or too many to name in one address.
      if (rangeRowsRef.current[which]?.range !== rangeKey || (ids?.length ?? 0) > PAGE_ROWS) {
        await loadRangeRows(which);
        return;
      }
      try {
        const page = await fetchSheetRows(
          which,
          { limit: PAGE_ROWS, ids: ids?.length ? ids : undefined, after_id: changed.after },
          true,
        );
        const fresh = page?.rows;
        if (!fresh || fresh.length >= PAGE_ROWS) {
          await loadRangeRows(which);
          return;
        }
        landRows(which, startedAt, (sheet) => {
          if (!sheet) return null;
          const replaced = new Set<unknown>([...(ids ?? []), ...fresh.map(sheetRowKey)]);
          return {
            // One dated below what has been scrolled to waits there with its
            // neighbours, rather than showing beside a gap.
            rows: fresh
              .filter((r) => isAboveCursor(which, r, sheet.cursor))
              .concat(sheet.rows.filter((r) => !replaced.has(sheetRowKey(r)))),
            totals: page.totals ?? sheet.totals,
            cursor: sheet.cursor,
          };
        });
      } catch {
        // The heartbeat brings them.
      }
    },
    [fetchSheetRows, landRows, loadRangeRows, rangeKey],
  );

  /** Which range older rows are being fetched for, if any. */
  const [olderFor, setOlderFor] = useState<string | null>(null);
  const olderRunning = useRef<{ key: string; all: boolean; done: Promise<void> } | null>(null);
  /**
   * Fetch further back: the next step, or everything left of the range (up to
   * MAX_SEARCH_ROWS). One at a time per sheet — a call for everything waits for
   * a step already on its way, then goes on from there.
   */
  const loadOlderRows = useCallback(
    async (which: Tab, everything: boolean): Promise<void> => {
      const key = `${which}|${rangeKey}`;
      const running = olderRunning.current;
      if (running?.key === key) {
        await running.done;
        if (!everything || running.all) return;
        if (olderRunning.current?.key === key) return olderRunning.current.done;
      }
      const run = async () => {
        const startedAt = Date.now();
        // The step just waited for may have landed without a paint yet.
        await new Promise((r) => setTimeout(r, 0));
        const sheet = rangeRowsRef.current[which];
        if (sheet?.range !== rangeKey || sheet.cursor === null) return;
        const from = sheet.cursor;
        const left = Math.max(1, sheet.totals.rows - sheet.rows.length);
        const room = MAX_SEARCH_ROWS - sheet.rows.length;
        if (everything && room <= 0) return;
        let got: { rows: unknown[]; cursor: string | null };
        if (everything) {
          got = await fetchBelow(which, from, Math.min(left, room), left <= room);
        } else {
          const page = await fetchSheetRows(which, { limit: PAGE_ROWS, before: from }, false);
          if (!page) return;
          const rows = page.rows ?? [];
          const last = rows.at(-1);
          got = { rows, cursor: rows.length < PAGE_ROWS || !last ? null : sheetCursor(which, last) };
        }
        landRows(which, startedAt, (now) => {
          // Something else moved the end of the sheet meanwhile; ask again.
          if (!now || now.cursor !== from) return null;
          const seen = new Set(now.rows.map(sheetRowKey));
          return {
            rows: now.rows.concat(got.rows.filter((r) => !seen.has(sheetRowKey(r)))),
            totals: now.totals,
            cursor: got.cursor,
          };
        });
      };
      setOlderFor(key);
      const done = run()
        .catch(() => {
          // What is on screen stands; scrolling or the next beat asks again.
        })
        .finally(() => {
          if (olderRunning.current?.done === done) olderRunning.current = null;
          setOlderFor((k) => (k === key ? null : k));
        });
      olderRunning.current = { key, all: everything, done };
      return done;
    },
    [fetchBelow, fetchSheetRows, landRows, rangeKey],
  );
  /** The highest row id held — what a save makes comes after it. */
  const newestRowId = useCallback(
    (which: Tab): number =>
      (rangeRowsRef.current[which]?.rows ?? []).reduce<number>(
        (max, r) => Math.max(max, Number(sheetRowKey(r)) || 0),
        0,
      ),
    [],
  );

  return {
    rangeKey,
    rangeRows,
    patchRangeRow,
    loadRangeRows,
    reloadRows,
    loadOlderRows,
    olderFor,
    newestRowId,
  };
}
