/**
 * COPE node crystallized.
 * Node ID: v16-07-00-market-watch
 * Provenance: m/44'/144'/100'/principles/cope/v1#marketplace
 *
 * What waits on a party right now, replayed from the public log, and which of
 * those items are new since the last look. `cappz-market watch` runs this on
 * the party's own computer or edge node (no hosted timer, no hosted alert
 * service): a seller who misses an order loses it, so the watcher prints new
 * items, optionally POSTs them to the party's own webhook, and exits 1 when
 * anything waits (for cron or a node timer).
 *
 * An item's key includes the step it waits on, so the same contract alerts
 * again when it moves to a new step that is again the party's turn.
 */

import type { MarketState } from './replay.ts';

export interface WatchItem { key: string; kind: 'deal' | 'bid'; id: string; title: string; role: string; action: string }

export function waitingItems(state: MarketState, partyId: string): WatchItem[] {
  const out: WatchItem[] = [];
  for (const c of state.contracts) {
    const role = c.buyerId === partyId ? 'buyer' : c.sellerId === partyId ? 'seller' : c.evaluatorId && c.evaluatorId === partyId ? 'evaluator' : null;
    if (!role || c.state === 'completed' || c.state === 'cancelled') continue;
    if (String(c.nextAction.by) !== role) continue;
    const step = `${c.state}|${c.nextAction.action}|${c.milestoneStates.map((m) => m.state).join(',')}`;
    out.push({ key: `deal:${c.contractId}:${step}`, kind: 'deal', id: c.contractId, title: c.title, role, action: c.nextAction.action });
  }
  for (const r of state.requests) {
    if (r.buyerId !== partyId || !r.open) continue;
    for (const o of r.offers) {
      if (o.withdrawn || o.awardedQuantity >= o.quantity) continue;
      out.push({ key: `bid:${o.offerId}`, kind: 'bid', id: o.offerId, title: r.title, role: 'buyer', action: `Bid from ${o.sellerId} on your request ${r.requestId}: ${o.quantity} at ${o.pricePerUnit.amount} ${o.pricePerUnit.currency} — award or let it lapse (cappz-market show ${r.requestId})` });
    }
  }
  return out;
}

/** Items not in `seen`, and the new seen set (only keys still waiting are kept, so it stays small). */
export function newSince(items: readonly WatchItem[], seen: readonly string[]): { fresh: WatchItem[]; seen: string[] } {
  const was = new Set(seen);
  return { fresh: items.filter((i) => !was.has(i.key)), seen: items.map((i) => i.key) };
}
