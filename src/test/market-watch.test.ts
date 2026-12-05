import { describe, it, expect } from 'vitest';
import { waitingItems, newSince } from '../lib/marketplace/watchItems';
import type { MarketState } from '../lib/marketplace/replay';

const contract = (o: Record<string, unknown>) => ({ contractId: 'ct-1', title: 'Summaries', buyerId: 'p-b', sellerId: 'p-s', state: 'active', nextAction: { by: 'seller', action: 'Deliver stage 1 evidence' }, milestoneStates: [{ index: 0, state: 'funded' }], ...o });
const state = (contracts: unknown[], requests: unknown[] = []) => ({ contracts, requests }) as unknown as MarketState;

describe('16.7.0 cappz-market watch', () => {
  it('lists deal steps that are this party\'s turn and open bids on its requests', () => {
    const s = state([
      contract({}),
      contract({ contractId: 'ct-2', nextAction: { by: 'buyer', action: 'Fund stage 1' } }),
      contract({ contractId: 'ct-3', state: 'completed' }),
    ], [{ requestId: 'rq-1', buyerId: 'p-s', title: 'Need 5 summaries', open: true, offers: [
      { offerId: 'of-1', sellerId: 'p-x', quantity: 5, awardedQuantity: 0, withdrawn: false, pricePerUnit: { amount: 2, currency: 'XRP' } },
      { offerId: 'of-2', sellerId: 'p-y', quantity: 5, awardedQuantity: 0, withdrawn: true, pricePerUnit: { amount: 1, currency: 'XRP' } },
    ] }]);
    const items = waitingItems(s, 'p-s');
    expect(items.map((i) => i.id)).toEqual(['ct-1', 'of-1']);
    expect(waitingItems(s, 'p-b').map((i) => i.id)).toEqual(['ct-2']);
    expect(waitingItems(s, 'p-nobody')).toEqual([]);
  });

  it('alerts once per step: the same contract alerts again when its next step is again yours', () => {
    const first = waitingItems(state([contract({})]), 'p-s');
    const a = newSince(first, []);
    expect(a.fresh).toHaveLength(1);
    expect(newSince(first, a.seen).fresh).toHaveLength(0);
    const later = waitingItems(state([contract({ nextAction: { by: 'seller', action: 'Deliver stage 2 evidence' }, milestoneStates: [{ index: 0, state: 'released' }, { index: 1, state: 'funded' }] })]), 'p-s');
    expect(newSince(later, a.seen).fresh).toHaveLength(1);
    expect(newSince([], a.seen).seen).toEqual([]); // nothing waits: the seen set empties
  });
});
