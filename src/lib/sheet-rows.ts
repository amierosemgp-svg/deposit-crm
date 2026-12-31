/**
 * Keeping the sheet's selection on its row when rows come and go.
 *
 * SheetGrid addresses every row by one number: saved rows first, entry rows
 * after them. A deposit landing in the saved list therefore renumbers every
 * entry row — and a selection left on its old number is suddenly sitting on a
 * saved deposit, where the next amount typed overwrites it.
 */

type RowId = string | number;
export type RowRange = { r1: number; r2: number; c1: number; c2: number };
/** Old row number → where that row is now, or null if it is gone. */
export type RowMap = (r: number) => number | null;

/** How row numbers moved between two saved lists; null when none did. */
export function rowMapBetween(
  prev: readonly { id: RowId }[],
  next: readonly { id: RowId }[],
): RowMap | null {
  if (prev === next) return null;
  if (prev.length === next.length && prev.every((row, i) => row.id === next[i].id)) return null;
  let at: Map<RowId, number> | null = null;
  return (r) => {
    // An entry row: still the same entry row, below a longer or shorter list.
    if (r >= prev.length) return r - prev.length + next.length;
    at ??= new Map(next.map((row, i) => [row.id, i]));
    return at.get(prev[r]?.id) ?? null;
  };
}

/**
 * A range after the rows moved. Rows that came to sit between its own split
 * it: an approve or a delete must never take in a row nobody selected.
 */
export function moveRange(range: RowRange, map: RowMap): RowRange[] {
  const at: number[] = [];
  for (let r = range.r1; r <= range.r2; r++) {
    const to = map(r);
    if (to !== null) at.push(to);
  }
  at.sort((a, b) => a - b);
  const out: RowRange[] = [];
  for (const r of at) {
    const last = out.at(-1);
    if (last && r === last.r2 + 1) last.r2 = r;
    else out.push({ ...range, r1: r, r2: r });
  }
  return out;
}

/**
 * Put rejected entry rows back where they were sent from.
 *
 * A row whose place has been typed in since the save began, or has the editor
 * open on it, goes below everything in use instead, so nothing anyone is on
 * moves or is written over.
 */
export function restoreDrafts(
  drafts: string[][],
  rejected: readonly { at: number; draft: string[] }[],
  isBlank: (d: string[]) => boolean,
  selected: readonly number[],
  editing: number | null,
): string[][] {
  const out = [...drafts];
  const displaced: string[][] = [];
  for (const { at, draft } of rejected) {
    if (at < out.length && at !== editing && isBlank(out[at])) out[at] = draft;
    else displaced.push(draft);
  }
  if (!displaced.length) return out;
  let at = Math.min(out.length, Math.max(-1, editing ?? -1, ...selected) + 1);
  for (let i = at; i < out.length; i++) if (!isBlank(out[i])) at = i + 1;
  return [...out.slice(0, at), ...displaced, ...out.slice(at)];
}
