/** 16.7.0 — the self-sent bid config is BaseSyncPriceBid; legacy BasePriceSyncRequested records still replay as bids. */
import { describe, expect, it } from 'vitest';
import { BASE_PRICE_EVENT, baseSyncPriceHistory, isBasePriceEvent, resolveBaseSyncPrice } from '../a2aSyncPricing';
import { A2A_SYNC_EVENT_TYPES, type A2ASyncEvent } from '../a2aSyncEvents';

const ev = (eventType: string, timestamp: string, data: Record<string, unknown>): A2ASyncEvent => ({ txId: `${eventType}-${timestamp}`, eventType: eventType as A2ASyncEvent['eventType'], address: 'w/admin/in-queue', correlationId: 'c', governingPrinciple: 'p', timestamp, data });

describe('base price event naming', () => {
  it('writes BaseSyncPriceBid for the bid; no …Requested name for a self-sent config', () => {
    expect(BASE_PRICE_EVENT).toEqual({ offer: 'BaseSyncPriceOffered', request: 'BaseSyncPriceBid' });
    expect(Object.values(BASE_PRICE_EVENT).some((n) => n.endsWith('Requested'))).toBe(false);
    expect(A2A_SYNC_EVENT_TYPES).toContain('BaseSyncPriceBid');
  });

  it('replays legacy and new bid records together, latest wins', () => {
    const events = [
      ev('BasePriceSyncRequested', '2026-01-01T00:00:00Z', { walletAddress: 'w', amount: 3 }),
      ev('BaseSyncPriceBid', '2026-01-02T00:00:00Z', { walletAddress: 'w', amount: 5, unit: 'per-MB' }),
      ev('BaseSyncPriceOffered', '2026-01-03T00:00:00Z', { walletAddress: 'w', amount: 9 }),
    ];
    expect(resolveBaseSyncPrice(events, 'w', 'request')).toMatchObject({ amount: 5, unit: 'per-MB' });
    expect(resolveBaseSyncPrice(events.slice(0, 1), 'w', 'request').amount).toBe(3);
    expect(baseSyncPriceHistory(events, 'w', 'request').map((h) => h.amount)).toEqual([5, 3]);
    expect(resolveBaseSyncPrice(events, 'w', 'offer').amount).toBe(9);
    expect(isBasePriceEvent('BasePriceSyncRequested', 'offer')).toBe(false);
  });
});
