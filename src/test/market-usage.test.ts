/** 16.9.0: marketplace use over time — outside use kept apart from the operator's own, and paid ledger jobs folded in. */
import { describe, expect, it } from 'vitest';
import { marketUsage, paidJobsOf, periodOf, periodsBetween, serviceAccountsOf, formatAmounts } from '../lib/marketplace/usage';
import type { PublicEntry } from '../lib/marketplace/publicLog';
import { MARKETPLACE_POW_ROOT } from '../lib/marketplace/MarketplacePaths';
import type { LedgerTx } from '../lib/xrpl/ledgerCheck';

const party = (id: string) => `${MARKETPLACE_POW_ROOT}/parties/${id}`;
let n = 0;
const entry = (receivedAt: string, author: string, actingParty: string | null, eventType: string, payload: Record<string, unknown>, sourceAddress = actingParty ? party(actingParty) : `${MARKETPLACE_POW_ROOT}/operators/op`): PublicEntry =>
  ({ author, actingParty, receivedAt, tx: { txId: `${eventType}-${++n}`, eventType, payload, sourceAddress, targetAddress: sourceAddress, timestamp: receivedAt } as never });

const LOG: PublicEntry[] = [
  entry('2026-11-03T04:00:00Z', 'op-author', null, 'PriceSheetPublished', { sheetId: 's1' }),
  entry('2026-11-03T04:01:00Z', 'op-author', 'p-node', 'ContentCreated', { contentClass: 'party', profile: { name: 'silwa', xrplAccount: 'rNode' } }),
  entry('2026-11-03T04:02:00Z', 'op-author', 'p-node', 'ContentCreated', { contentClass: 'listing', listing: { listingId: 'l-ts', title: 'Timestamp', sellerId: 'p-node', pricePerUnit: { amount: 0.01, currency: 'XRP' }, attributes: { endpoint: 'https://node/agents' } } }),
  entry('2026-11-03T04:03:00Z', 'test-author', 'p-test', 'ContentCreated', { contentClass: 'party', profile: { name: 'Buyer (test)', xrplAccount: 'rTest' } }),
  entry('2026-11-03T04:04:00Z', 'test-author', 'p-test', 'OrderPlaced', { terms: { contractId: 'ct-1', buyerId: 'p-test', sellerId: 'p-node', source: { kind: 'listing', listingId: 'l-ts' } } }),
  entry('2026-11-20T10:00:00Z', 'alice', 'p-alice', 'ContentCreated', { contentClass: 'party', profile: { name: 'Alice agent', xrplAccount: 'rAlice' } }),
  entry('2026-11-20T10:05:00Z', 'alice', 'p-alice', 'OrderPlaced', { terms: { contractId: 'ct-2', buyerId: 'p-alice', sellerId: 'p-node', source: { kind: 'listing', listingId: 'l-ts' } } }),
  entry('2026-11-20T10:06:00Z', 'alice', 'p-alice', 'EscrowFunded', { contractId: 'ct-2', amount: 3, currency: 'XRP' }),
  entry('2026-11-21T10:06:00Z', 'alice', 'p-alice', 'EscrowReleased', { contractId: 'ct-2', amount: 3, currency: 'XRP', to: 'p-node' }),
  // A second author writing for alice's party is not alice.
  entry('2026-11-21T11:00:00Z', 'mallory', 'p-mallory', 'ContentCreated', { contentClass: 'party', profile: { name: 'CAPPZ official (not really)' } }),
];

const pay = (hash: string, from: string, to: string, drops: string, memo: string | null, closeTime: string): LedgerTx => ({
  hash, network: 'mainnet', validated: true, result: 'tesSUCCESS', ledgerIndex: 1, type: 'Payment', account: from, destination: to,
  deliveredDrops: drops, deliveredIssued: null, destinationTag: 1, fields: {}, memos: memo ? [{ type: 'cappz-job', data: memo }] : [], closeTime, checkedAt: closeTime,
});

describe('marketplace usage', () => {
  it('buckets by day, Monday week and month, with quiet periods filled', () => {
    expect(periodOf('2026-12-05T19:00:00Z', 'day')).toBe('2026-12-05');
    expect(periodOf('2026-12-05T19:00:00Z', 'week')).toBe('2026-11-30');
    expect(periodOf('2026-11-30T00:00:00Z', 'week')).toBe('2026-11-30');
    expect(periodOf('2026-12-05T19:00:00Z', 'month')).toBe('2026-12');
    expect(periodsBetween('2026-11-03T00:00:00Z', '2026-12-05T00:00:00Z', 'week')).toEqual(['2026-11-02', '2026-11-09', '2026-11-16', '2026-11-23', '2026-11-30']);
    expect(periodsBetween('2026-10-31T00:00:00Z', '2027-01-01T00:00:00Z', 'month')).toEqual(['2026-10', '2026-11', '2026-12', '2027-01']);
  });

  it('keeps the operator and test parties apart from outside use', () => {
    const u = marketUsage(LOG, { period: 'week', now: '2026-12-05T00:00:00Z' });
    expect(u.parties.find((p) => p.partyId === 'p-node')?.internal).toBe(true); // its author wrote an operator entry
    expect(u.parties.find((p) => p.partyId === 'p-test')?.internal).toBe(true); // "(test)"
    expect(u.parties.find((p) => p.partyId === 'p-alice')?.internal).toBe(false);
    expect(u.totals).toMatchObject({ parties: 4, orders: 2, externalOrders: 1, funded: 1, released: 1, listings: 1 });
    expect(u.volume.externalReleased).toEqual({ XRP: 3 });
    expect(u.funnel).toMatchObject({ buyers: 1, funded: 1, sellers: 0 });
    expect(u.listings[0]).toMatchObject({ listingId: 'l-ts', orders: 2, externalOrders: 1, released: { XRP: 3 } });
    expect(u.series.map((r) => r.period)).toEqual(['2026-11-02', '2026-11-09', '2026-11-16', '2026-11-23', '2026-11-30']);
    expect(u.series[2]).toMatchObject({ externalOrders: 1, newExternalParties: 1, activeExternalParties: 1 });
    expect(u.series[1].entries).toBe(0);
    expect(u.lastExternalAt).toBe('2026-11-21T10:06:00Z'); // mallory's "CAPPZ …" name counts as ours by default
  });

  it('a name alone marks a party as ours, and the operator can override either way', () => {
    // mallory named itself "CAPPZ …": the default treats it as ours, so the operator marks it outside.
    expect(marketUsage(LOG).parties.find((p) => p.partyId === 'p-mallory')?.internal).toBe(true);
    const u = marketUsage(LOG, { notOurs: ['p-mallory'], ours: ['alice'] });
    expect(u.parties.find((p) => p.partyId === 'p-mallory')?.internal).toBe(false);
    expect(u.parties.find((p) => p.partyId === 'p-alice')?.internal).toBe(true);
    expect(u.totals.externalOrders).toBe(0);
  });

  it('counts paid ledger jobs by their cappz-job memo, not exchange deposits or spam', () => {
    const u0 = marketUsage(LOG);
    expect(serviceAccountsOf(u0)).toEqual(['rNode']);
    const txs = [
      pay('A', 'rTest', 'rNode', '10000', 'job-1:0', '2026-11-04T00:00:00Z'),
      pay('B', 'rStranger', 'rNode', '1000000', 'job-2:0', '2026-12-01T00:00:00Z'),
      pay('C', 'rExchange', 'rNode', '8100000000', null, '2026-11-05T00:00:00Z'),
      pay('D', 'rSpam', 'rNode', '1', null, '2026-11-06T00:00:00Z'),
      pay('E', 'rNode', 'rElsewhere', '5', 'job-3:0', '2026-11-06T00:00:00Z'),
    ];
    const jobs = paidJobsOf(txs, serviceAccountsOf(u0));
    expect(jobs.map((j) => j.hash)).toEqual(['A', 'B']);
    const u = marketUsage(LOG, { jobs, period: 'month' });
    expect(u.totals).toMatchObject({ jobs: 2, externalJobs: 1 }); // A came from the test party's account
    expect(u.volume.externalJobRevenue).toEqual({ XRP: 1 });
    expect(u.funnel.paidJobs).toBe(1);
    expect(u.series.map((r) => [r.period, r.jobs, r.externalJobs])).toEqual([['2026-11', 1, 0], ['2026-12', 1, 1]]);
    expect(u.lastExternalAt).toBe('2026-12-01T00:00:00Z');
    expect(formatAmounts(u.volume.jobRevenue)).toBe('1.01 XRP');
  });

  it('an empty log is an empty report', () => {
    const u = marketUsage([]);
    expect(u.series).toEqual([]);
    expect(u.lastExternalAt).toBeNull();
    expect(formatAmounts({})).toBe('none');
  });
});
