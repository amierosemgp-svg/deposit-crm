/**
 * How far back a casino's CS desk may look, and how far back it may still
 * change what it sees — one pair per casino, set by that casino's leader.
 *
 * Two numbers because they answer different questions. Seeing the month helps
 * CS answer a member ("did my deposit on Monday go in?"); changing a row days
 * old moves banks and kiosks the desk has already reconciled. So a leader can
 * open the view wider than the edit.
 *
 * Editing can never reach further back than seeing — a CS cannot correct a row
 * they cannot open — so the edit cutoff is never earlier than the view cutoff.
 *
 * Pure: the Settings page and the server read the same rules.
 */

export const CS_LIMITS_KEY = "cs_limits_by_company";

/**
 * Hours back from now; CS_THIS_MONTH for "since the 1st of this month"
 * (Malaysia time); or null for no limit.
 */
export type CsLimit = { view_hours: number | null; edit_hours: number | null };
export type CsLimitMap = Record<string, Partial<CsLimit>>;

/** "This month": from 00:00 on the 1st, Malaysia time — in December, all of December. */
export const CS_THIS_MONTH = 0;

/** A casino nobody has configured: CS see this month, edit the last day. */
export const CS_LIMIT_DEFAULT: CsLimit = { view_hours: CS_THIS_MONTH, edit_hours: 24 };

/** The choices the Settings page offers. */
export const CS_LIMIT_CHOICES: { hours: number | null; label: string }[] = [
  { hours: 24, label: "24 hours" },
  { hours: 48, label: "48 hours" },
  { hours: 72, label: "3 days" },
  { hours: 168, label: "7 days" },
  { hours: CS_THIS_MONTH, label: "This month" },
  { hours: 720, label: "30 days" },
  { hours: null, label: "No limit" },
];

export function csLimitLabel(hours: number | null): string {
  return CS_LIMIT_CHOICES.find((c) => c.hours === hours)?.label ?? `${hours} hours`;
}

const MYT_MS = 8 * 3_600_000; // Malaysia has no daylight saving

/** The earliest instant (ms) a limit reaches back to; -Infinity for no limit. */
export function csCutoffMs(hours: number | null, now: number = Date.now()): number {
  if (hours === null) return -Infinity;
  if (hours === CS_THIS_MONTH) {
    const kl = new Date(now + MYT_MS);
    return Date.UTC(kl.getUTCFullYear(), kl.getUTCMonth(), 1) - MYT_MS;
  }
  return now - hours * 3_600_000;
}

/**
 * Whether an edit choice fits inside a view choice. "This month" and the hour
 * choices up to 7 days fit together either way; the stricter cutoff wins at
 * run time (see csEditCutoffMs), so on the 1st an edit of 48 hours still stops
 * at midnight.
 */
export function csEditFits(view: number | null, edit: number | null): boolean {
  if (view === null) return true;
  if (edit === null) return false;
  if (view === CS_THIS_MONTH) return edit === CS_THIS_MONTH || edit <= 168;
  if (edit === CS_THIS_MONTH) return false;
  return edit <= view;
}

/** One casino's pair, defaults filled in and the edit kept inside the view. */
export function resolveCsLimit(map: CsLimitMap | null | undefined, companyId: number | null): CsLimit {
  const raw = companyId === null ? undefined : map?.[String(companyId)];
  const view = raw && "view_hours" in raw ? (raw.view_hours ?? null) : CS_LIMIT_DEFAULT.view_hours;
  let edit = raw && "edit_hours" in raw ? (raw.edit_hours ?? null) : CS_LIMIT_DEFAULT.edit_hours;
  if (!csEditFits(view, edit)) edit = view;
  return { view_hours: view, edit_hours: edit };
}

/** The edit cutoff, never earlier than the view cutoff. */
export function csEditCutoffMs(limit: CsLimit, now: number = Date.now()): number {
  return Math.max(csCutoffMs(limit.edit_hours, now), csCutoffMs(limit.view_hours, now));
}
