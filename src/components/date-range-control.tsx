"use client";

import { useCallback, useState } from "react";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  RANGE_PRESETS,
  presetRange,
  rangeLabel,
  type DateRange,
  type RangePreset,
} from "@/lib/date-range";

/** A date range with its quick preset; typing an edge makes it custom. */
export function useDateRange(initial: RangePreset = "this_month") {
  const [preset, setPreset] = useState<RangePreset | "custom">(initial);
  const [range, setRange] = useState<DateRange>(() => presetRange(initial));
  const applyPreset = useCallback((key: RangePreset) => {
    setPreset(key);
    setRange(presetRange(key));
  }, []);
  const setRangeEdge = useCallback((edge: "from" | "to", value: string) => {
    setPreset("custom");
    setRange((r) => ({ ...r, [edge]: value || null }));
  }, []);
  return { preset, range, applyPreset, setRangeEdge };
}

/** The toolbar's date picker: a preset menu, then the from/to days. */
export function DateRangeControl({
  preset,
  range,
  onPreset,
  onEdge,
}: {
  preset: RangePreset | "custom";
  range: DateRange;
  onPreset: (key: RangePreset) => void;
  onEdge: (edge: "from" | "to", value: string) => void;
}) {
  return (
    <>
      <Select
        value={preset}
        onValueChange={(v) => v && v !== "custom" && onPreset(v as RangePreset)}
        items={[...RANGE_PRESETS.map((p) => ({ value: p.key, label: p.label })), { value: "custom", label: "Custom" }]}
      >
        <SelectTrigger className="h-8 w-32 cursor-pointer text-[13px]" title={rangeLabel(range)}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {RANGE_PRESETS.map((p) => (
            <SelectItem key={p.key} value={p.key} className="cursor-pointer">
              {p.label}
            </SelectItem>
          ))}
          <SelectItem value="custom" disabled>
            Custom
          </SelectItem>
        </SelectContent>
      </Select>
      <div className="flex items-center gap-1 text-[12px] text-muted-foreground">
        <Input
          type="date"
          value={range.from ?? ""}
          max={range.to ?? undefined}
          onChange={(e) => onEdge("from", e.target.value)}
          className="h-8 w-[138px] text-[12px]"
          title="From"
        />
        <span>–</span>
        <Input
          type="date"
          value={range.to ?? ""}
          min={range.from ?? undefined}
          onChange={(e) => onEdge("to", e.target.value)}
          className="h-8 w-[138px] text-[12px]"
          title="To"
        />
      </div>
    </>
  );
}
