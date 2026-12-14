/**
 * 16.16.0 — when something that expires must be renewed (KeyZ key declarations, mandates).
 *
 * One rule everywhere: renew within RENEW_WINDOW_DAYS of expiry. A KeyZ declaration lasts at most
 * 90 days, so 21 days leaves three weeks to sign again in the wallet. States, never a boolean:
 * 'ok' (outside the window), 'renew-soon' (inside it), 'expired', 'unknown' (no expiry to read).
 */
export const RENEW_WINDOW_DAYS = 21;
const DAY = 86_400_000;

export type RenewalState = 'ok' | 'renew-soon' | 'expired' | 'unknown';
export interface Renewal {
  state: RenewalState;
  expiresAt: string | null;
  /** The day to renew by: the start of the window. */
  renewBy: string | null;
  /** Whole days until expiry (negative once expired). */
  daysLeft: number | null;
}

export function renewalOf(expiresAt: string | null | undefined, now = Date.now(), windowDays = RENEW_WINDOW_DAYS): Renewal {
  const t = expiresAt ? Date.parse(expiresAt) : NaN;
  if (!Number.isFinite(t)) return { state: 'unknown', expiresAt: expiresAt ?? null, renewBy: null, daysLeft: null };
  const daysLeft = Math.floor((t - now) / DAY);
  const renewBy = new Date(t - windowDays * DAY).toISOString().slice(0, 10);
  return { state: t <= now ? 'expired' : t - now <= windowDays * DAY ? 'renew-soon' : 'ok', expiresAt: new Date(t).toISOString(), renewBy, daysLeft };
}

/** At most once per key per day: for log warnings that someone might read, not every minute. */
export function oncePerDay(): (key: string, now?: number) => boolean {
  const last = new Map<string, number>();
  return (key, now = Date.now()) => { const l = last.get(key); if (l !== undefined && now - l < DAY) return false; last.set(key, now); return true; };
}
