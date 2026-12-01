"use client";

/**
 * Monthly Sheet: the boss's close sheet, filled from the CRM.
 *
 * Same rows, same order as his Excel tab (lib/monthly-sheet.ts), one column
 * per casino under the leader. Held next to his sheet, a cell that differs is
 * a game at a casino where the CRM and the kiosk don't tally. Super admin only.
 */

import { useEffect, useMemo, useState } from "react";
import { Loader2 } from "lucide-react";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useStore } from "@/lib/store";
import { cn } from "@/lib/utils";
import { buildSheet, round2, sum, type MonthlySheetData } from "@/lib/monthly-sheet";

function currentMonth() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

function Num({ value }: { value: number | null }) {
  if (value === null) return <span className="text-muted-foreground">—</span>;
  if (value === 0) return <span className="text-muted-foreground/60">0.00</span>;
  return (
    <span className={cn(value < 0 && "text-red-600 dark:text-red-400")}>
      {value.toLocaleString("en-MY", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
    </span>
  );
}

export default function MonthlySheetPage() {
  const me = useStore((s) => s.me);
  const entities = useStore((s) => s.entities);

  const leaders = useMemo(
    () =>
      entities
        .filter((e) => e.entity_type === "leader")
        .sort((a, b) => a.entity_id - b.entity_id),
    [entities],
  );

  const [leaderId, setLeaderId] = useState<string>("");
  const [month, setMonth] = useState(currentMonth);
  /**
   * The last answer, tagged with what was asked. Loading is "the answer isn't
   * for what's selected now", so no state is set synchronously in the effect.
   */
  const [result, setResult] = useState<{
    key: string;
    data?: MonthlySheetData;
    error?: string;
  } | null>(null);

  const leader = leaderId || (leaders[0] ? String(leaders[0].entity_id) : "");
  const key = leader && month ? `leader=${leader}&month=${month}` : "";
  const loading = !!key && result?.key !== key;
  const data = result?.data ?? null;
  const error = result?.key === key ? (result.error ?? null) : null;

  useEffect(() => {
    if (!key || me?.role !== "super_admin") return;
    let cancelled = false;
    fetch(`/api/reports/monthly-sheet?${key}`)
      .then(async (res) => {
        const body = await res.json();
        if (!res.ok) throw new Error(body?.error ?? "Could not load the sheet");
        return body as MonthlySheetData;
      })
      .then((d) => !cancelled && setResult({ key, data: d }))
      .catch((e: Error) => !cancelled && setResult({ key, error: e.message }));
    return () => {
      cancelled = true;
    };
  }, [key, me?.role]);

  const sections = useMemo(() => (data ? buildSheet(data) : []), [data]);

  if (me && me.role !== "super_admin") {
    return (
      <div className="py-24 text-center text-sm text-muted-foreground">
        The monthly sheet is for the super admin only.
      </div>
    );
  }

  const casinos = data?.casinos ?? [];

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-xl font-semibold">Monthly Sheet</h1>
        <p className="text-sm text-muted-foreground">
          The close sheet, filled from the CRM in the same rows and order. Where a cell differs
          from the kiosk sheet, that game at that casino doesn&apos;t tally. Credit = deposits +
          bonus + free credit − withdrawals; the bonus rows take the bonus back out. A dash is a
          row the CRM keeps nothing for.
        </p>
      </div>

      <Card className="flex flex-wrap items-end gap-4 p-4">
        <div className="space-y-1.5">
          <Label>Leader</Label>
          <Select value={leader} onValueChange={(v) => v && setLeaderId(v)}>
            <SelectTrigger className="w-64 cursor-pointer">
              <SelectValue placeholder="Pick a leader" />
            </SelectTrigger>
            <SelectContent>
              {leaders.map((l) => (
                <SelectItem key={l.entity_id} value={String(l.entity_id)} className="cursor-pointer">
                  {l.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="sheet-month">Month</Label>
          <Input
            id="sheet-month"
            type="month"
            value={month}
            onChange={(e) => e.target.value && setMonth(e.target.value)}
            className="w-44 cursor-pointer"
          />
        </div>
        {loading && <Loader2 className="mb-2 size-4 animate-spin text-muted-foreground" />}
      </Card>

      {error && <Card className="p-4 text-sm text-red-600">{error}</Card>}

      {data && !casinos.length && !loading && (
        <Card className="p-6 text-center text-sm text-muted-foreground">
          {data.leader.name} has no casinos yet.
        </Card>
      )}

      {data && casinos.length > 0 && (
        <Card className="overflow-x-auto p-0">
          <table className="w-full border-collapse text-sm tabular-nums">
            <thead>
              <tr className="border-b bg-muted/50 text-xs text-muted-foreground">
                <th className="sticky left-0 z-10 bg-muted px-3 py-2 text-left font-medium">
                  {data.leader.name} · {data.month}
                </th>
                {casinos.map((c) => (
                  <th key={c.entity_id} className="px-3 py-2 text-right font-medium">
                    {c.name}
                  </th>
                ))}
                <th className="px-3 py-2 text-right font-medium">Total credit</th>
                <th className="px-3 py-2 text-right font-medium">Cut</th>
                <th className="px-3 py-2 text-right font-medium">Net</th>
              </tr>
            </thead>
            {sections.map((s) => (
              <tbody key={s.title}>
                <tr className="border-b bg-muted/30">
                  <td
                    colSpan={casinos.length + 4}
                    className="sticky left-0 px-3 py-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground"
                  >
                    {s.title}
                  </td>
                </tr>
                {s.lines.map((l) => {
                  const total = l.cells ? round2(sum(l.cells)) : null;
                  const strong = l.kind === "total" || l.kind === "grand";
                  return (
                    <tr
                      key={`${s.title}-${l.label}`}
                      className={cn(
                        "border-b last:border-b-0 hover:bg-muted/20",
                        strong && "bg-muted/40 font-semibold",
                        l.kind === "grand" && "text-base",
                      )}
                    >
                      <td
                        className={cn(
                          "sticky left-0 z-10 whitespace-nowrap bg-card px-3 py-1.5",
                          strong && "bg-muted",
                          l.kind === "extra" && "italic text-amber-700 dark:text-amber-400",
                        )}
                        title={l.kind === "extra" ? "Not a row on the sheet — a CRM game it has no line for" : undefined}
                      >
                        {l.label}
                      </td>
                      {casinos.map((c, i) => (
                        <td key={c.entity_id} className="px-3 py-1.5 text-right">
                          <Num value={l.cells ? l.cells[i] : null} />
                        </td>
                      ))}
                      <td className="px-3 py-1.5 text-right">
                        {l.cut !== undefined ? <Num value={total} /> : null}
                      </td>
                      <td className="px-3 py-1.5 text-right text-muted-foreground">
                        {l.cut !== undefined ? (
                          <>
                            <span className="mr-2 text-xs">{+(l.cut * 100).toFixed(1)}%</span>
                            <Num value={total === null ? null : round2(total * l.cut)} />
                          </>
                        ) : null}
                      </td>
                      <td className="px-3 py-1.5 text-right">
                        <Num value={l.net} />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            ))}
          </table>
        </Card>
      )}
    </div>
  );
}
