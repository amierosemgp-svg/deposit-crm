"use client";

/**
 * Monthly Sheet: the boss's close sheet, filled from the CRM.
 *
 * Same rows, same order as his Excel tab (lib/monthly-sheet.ts), one column
 * per casino under the leader. Held next to his sheet, a cell that differs is
 * a game at a casino where the CRM and the kiosk don't tally. Super admin only.
 */

import { useEffect, useMemo, useState } from "react";
import { ChevronLeft, ChevronRight, Loader2, Settings2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useStore } from "@/lib/store";
import { cn } from "@/lib/utils";
import {
  buildSheet,
  round2,
  sum,
  type Line,
  type MonthlySheetData,
} from "@/lib/monthly-sheet";

function currentMonth() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

/** "2026-09" shifted by n months. */
function shiftMonth(month: string, n: number) {
  const [y, m] = month.split("-").map(Number);
  const d = new Date(y, m - 1 + n, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

function monthLabel(month: string) {
  const [y, m] = month.split("-").map(Number);
  return new Date(y, m - 1, 1).toLocaleDateString("en-MY", { month: "long", year: "numeric" });
}

function Num({ value, format = "money" }: { value: number | null; format?: Line["format"] }) {
  if (value === null) return <span className="text-muted-foreground">—</span>;
  if (format === "pct") return <span>{+value.toFixed(2)}%</span>;
  if (format === "count") return <span>{value}</span>;
  if (value === 0) return <span className="text-muted-foreground/60">0.00</span>;
  return (
    <span className={cn(value < 0 && "text-red-600 dark:text-red-400")}>
      {value.toLocaleString("en-MY", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
    </span>
  );
}

/**
 * Costing % and upline for the leader's casinos. The only inputs this page
 * has; everything else is computed. Saves each changed casino through
 * PATCH /api/entities/:id, which checks the line for loops.
 */
function CompanySettings({
  data,
  open,
  onClose,
  onSaved,
}: {
  data: MonthlySheetData;
  open: boolean;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [draft, setDraft] = useState(() =>
    data.casinos.map((c) => ({
      id: c.entity_id,
      name: c.name,
      costing: String(c.costing_pct),
      upline: c.upline_entity_id === null ? "none" : String(c.upline_entity_id),
    })),
  );
  const [saving, setSaving] = useState(false);
  const companies = [...data.line].sort((a, b) => a.name.localeCompare(b.name));
  const nameOf = (v: string) =>
    v === "none" ? "No upline" : (companies.find((c) => String(c.entity_id) === v)?.name ?? v);

  async function save() {
    setSaving(true);
    try {
      for (const d of draft) {
        const was = data.casinos.find((c) => c.entity_id === d.id)!;
        const costing = Number(d.costing);
        const upline = d.upline === "none" ? null : Number(d.upline);
        const patch: Record<string, unknown> = {};
        if (!Number.isFinite(costing) || costing < 0 || costing > 100) {
          throw new Error(`${d.name}: costing must be 0–100`);
        }
        if (costing !== was.costing_pct) patch.costing_pct = costing;
        if (upline !== was.upline_entity_id) patch.upline_entity_id = upline;
        if (!Object.keys(patch).length) continue;
        const res = await fetch(`/api/entities/${d.id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(patch),
        });
        if (!res.ok) {
          const body = await res.json().catch(() => null);
          throw new Error(`${d.name}: ${body?.error ?? "could not save"}`);
        }
      }
      toast.success("Company settings saved");
      onSaved();
      onClose();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-xl">
        <DialogTitle>Company settings · {data.leader.name}</DialogTitle>
        <p className="text-sm text-muted-foreground">
          Costing % comes off each company&apos;s total credit (default 16). The upline is the
          company this one branched out of; every company above it takes 0.8% of its NETT.
        </p>
        <div className="space-y-3">
          {draft.map((d, i) => (
            <div key={d.id} className="grid grid-cols-[1fr_6rem_14rem] items-center gap-3">
              <span className="truncate text-sm font-medium">{d.name}</span>
              <Input
                type="number"
                step="0.5"
                min={0}
                max={100}
                value={d.costing}
                aria-label={`${d.name} costing %`}
                onChange={(e) =>
                  setDraft((xs) => xs.map((x, j) => (j === i ? { ...x, costing: e.target.value } : x)))
                }
              />
              <Select
                value={d.upline}
                onValueChange={(v) =>
                  v && setDraft((xs) => xs.map((x, j) => (j === i ? { ...x, upline: v } : x)))
                }
              >
                <SelectTrigger className="cursor-pointer">
                  <SelectValue>{nameOf(d.upline)}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="none" className="cursor-pointer">
                    No upline
                  </SelectItem>
                  {companies
                    .filter((c) => c.entity_id !== d.id)
                    .map((c) => (
                      <SelectItem key={c.entity_id} value={String(c.entity_id)} className="cursor-pointer">
                        {c.name}
                      </SelectItem>
                    ))}
                </SelectContent>
              </Select>
            </div>
          ))}
        </div>
        <div className="flex justify-end gap-2 pt-2">
          <Button variant="outline" className="cursor-pointer" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button className="cursor-pointer" onClick={save} disabled={saving}>
            {saving && <Loader2 className="mr-2 size-4 animate-spin" />}
            Save
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export default function MonthlySheetPage() {
  const me = useStore((s) => s.me);
  const entities = useStore((s) => s.entities);

  const leaders = useMemo(
    () =>
      entities
        .filter(
          (e) =>
            e.entity_type === "leader" &&
            entities.some((c) => c.entity_type === "company" && c.parent_entity_id === e.entity_id),
        )
        .sort((a, b) => a.name.localeCompare(b.name)),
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

  const [settingsOpen, setSettingsOpen] = useState(false);
  // Bumped after a settings save so the same leader and month load again.
  const [reload, setReload] = useState(0);

  const leader = leaderId || (leaders[0] ? String(leaders[0].entity_id) : "");
  const leaderIdx = leaders.findIndex((l) => String(l.entity_id) === leader);
  const key = leader && month ? `leader=${leader}&month=${month}&r=${reload}` : "";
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
          row the CRM keeps nothing for. Leader bonus at the bottom: incentive, upline 0.8%, and
          the profit share. Hover a row name for how it is worked out.
        </p>
      </div>

      <Card className="flex flex-row flex-wrap items-center gap-x-6 gap-y-3 p-3">
        <div className="flex items-center gap-1">
          <Button
            variant="ghost"
            size="icon"
            className="cursor-pointer"
            aria-label="Previous leader"
            disabled={leaderIdx <= 0}
            onClick={() => setLeaderId(String(leaders[leaderIdx - 1].entity_id))}
          >
            <ChevronLeft className="size-4" />
          </Button>
          <Select value={leader} onValueChange={(v) => v && setLeaderId(v)}>
            <SelectTrigger className="w-60 cursor-pointer" aria-label="Leader">
              <SelectValue placeholder="Pick a leader">{leaders[leaderIdx]?.name}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              {leaders.map((l) => (
                <SelectItem key={l.entity_id} value={String(l.entity_id)} className="cursor-pointer">
                  {l.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button
            variant="ghost"
            size="icon"
            className="cursor-pointer"
            aria-label="Next leader"
            disabled={leaderIdx < 0 || leaderIdx >= leaders.length - 1}
            onClick={() => setLeaderId(String(leaders[leaderIdx + 1].entity_id))}
          >
            <ChevronRight className="size-4" />
          </Button>
        </div>

        <div className="flex items-center gap-1">
          <Button
            variant="ghost"
            size="icon"
            className="cursor-pointer"
            aria-label="Previous month"
            onClick={() => setMonth(shiftMonth(month, -1))}
          >
            <ChevronLeft className="size-4" />
          </Button>
          <label className="relative cursor-pointer">
            <span className="inline-flex h-9 min-w-40 items-center justify-center rounded-md border px-3 text-sm font-medium">
              {monthLabel(month)}
            </span>
            <Input
              type="month"
              aria-label="Month"
              value={month}
              onChange={(e) => e.target.value && setMonth(e.target.value)}
              onClick={(e) => e.currentTarget.showPicker?.()}
              className="absolute inset-0 h-full cursor-pointer opacity-0"
            />
          </label>
          <Button
            variant="ghost"
            size="icon"
            className="cursor-pointer"
            aria-label="Next month"
            disabled={month >= currentMonth()}
            onClick={() => setMonth(shiftMonth(month, 1))}
          >
            <ChevronRight className="size-4" />
          </Button>
          {month !== currentMonth() && (
            <Button variant="link" size="sm" className="cursor-pointer" onClick={() => setMonth(currentMonth())}>
              This month
            </Button>
          )}
        </div>

        {loading && <Loader2 className="size-4 animate-spin text-muted-foreground" />}
        {data && casinos.length > 0 && (
          <Button
            variant="outline"
            className="ml-auto cursor-pointer"
            onClick={() => setSettingsOpen(true)}
          >
            <Settings2 className="mr-2 size-4" />
            Company settings
          </Button>
        )}
      </Card>

      {data && settingsOpen && (
        <CompanySettings
          data={data}
          open={settingsOpen}
          onClose={() => setSettingsOpen(false)}
          onSaved={() => setReload((n) => n + 1)}
        />
      )}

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
                <th className="px-3 py-2 text-right font-medium">Total</th>
              </tr>
            </thead>
            {sections.map((s) => (
              <tbody key={s.title}>
                <tr className="border-b bg-muted/30">
                  <td
                    colSpan={casinos.length + 2}
                    className="sticky left-0 px-3 py-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground"
                  >
                    {s.title}
                  </td>
                </tr>
                {s.lines.map((l) => {
                  const total =
                    l.total !== undefined ? l.total : l.cells ? round2(sum(l.cells)) : null;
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
                        title={l.note}
                      >
                        {l.label}
                      </td>
                      {casinos.map((c, i) => (
                        <td key={c.entity_id} className="px-3 py-1.5 text-right">
                          <Num value={l.cells ? l.cells[i] : null} format={l.format} />
                        </td>
                      ))}
                      <td className="px-3 py-1.5 text-right font-medium">
                        {l.cells === null || total !== null ? <Num value={total} format={l.format} /> : null}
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
