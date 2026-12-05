/** 16.8.0: a listing offers other plans (own unit and price); a time-based plan order is funded in stages of under 30 days. */
import { describe, expect, it } from 'vitest';
import { DEMO_YOU, seedDemoMarket } from '../lib/marketplace/demo';
import * as M from '../lib/marketplace/model';
import { checkListingPlans } from '../lib/marketplace/rules';
import { NO_FEES, buildFeeSchedule } from '../lib/marketplace/fees';
import { describePlans, parseListingPlans, planListingChange } from '../lib/marketplace/sellerListings';
import { MAX_STAGE_DAYS } from '../lib/marketplace/stageMath';

const START = '2026-11-01T12:00:00.000Z';
const XRP = (amount: number) => ({ amount, currency: 'XRP' as const });

async function market() {
  const r = await seedDemoMarket(START);
  r.apply(await buildFeeSchedule('op', r.as('op', 1).at, { marketplace: NO_FEES, securities: NO_FEES, recipients: [], note: 'fees off' }));
  const content = { listingId: 'l-watch', sellerId: 'prairie-relay-coop', categoryId: 'relay', kind: 'service' as const, title: 'Watched for you', description: 'x', unit: 'month', pricePerUnit: XRP(0.25), quantity: 1000, region: 'IA', delivery: 'online' as const, leadDays: 0, attributes: {} };
  r.apply(await M.buildListing(r.state, r.as(content.sellerId), content));
  return { r, content };
}

describe('listing plans', () => {
  it('parses the short form and JSON, in the listing asset', () => {
    expect(parseListingPlans('month:Monthly:month:0.25:30:12; year:Yearly:year:1:365', 'XRP')).toEqual([
      { id: 'month', label: 'Monthly', unit: 'month', pricePerUnit: XRP(0.25), periodDays: 30, maxQuantity: 12 },
      { id: 'year', label: 'Yearly', unit: 'year', pricePerUnit: XRP(1), periodDays: 365 },
    ]);
    expect(parseListingPlans('[{"id":"pro","label":"Pro","unit":"seat","price":3}]', 'XRP')).toEqual([{ id: 'pro', label: 'Pro', unit: 'seat', pricePerUnit: XRP(3) }]);
    expect(() => parseListingPlans('month:Monthly:month', 'XRP')).toThrow(/id:label:unit:price/);
    expect(() => parseListingPlans('m:M:month:0', 'XRP')).toThrow(/more than zero/);
  });

  it('refuses bad plans: duplicate ids, another asset, metered listings', () => {
    const base = { pricePerUnit: XRP(1) };
    const p = { id: 'month', label: 'Monthly', unit: 'month', pricePerUnit: XRP(0.25), periodDays: 30 };
    expect(() => checkListingPlans({ ...base, plans: [p, p] })).toThrow(/Two plans/);
    expect(() => checkListingPlans({ ...base, plans: [{ ...p, pricePerUnit: { amount: 1, currency: 'CAPPZ' } }] })).toThrow(/listing's asset/);
    expect(() => checkListingPlans({ ...base, metered: true, plans: [p] })).toThrow(/metered/);
    expect(() => checkListingPlans({ ...base, plans: [{ ...p, id: 'Month!' }] })).toThrow(/plan id/);
  });

  it('a yearly default and a monthly plan: each order uses its plan, a year is funded month by month', async () => {
    const { r, content } = await market();
    const change = planListingChange({ ...r.state.listings.find((l) => l.listingId === 'l-watch')! }, {
      unit: 'year', price: 1, periodDays: 365, plans: parseListingPlans('month:Monthly:month:0.25:30:12', 'XRP'),
    });
    expect(change.amend).toMatchObject({ unit: 'year', pricePerUnit: XRP(1), periodDays: 365 });
    r.apply(await M.buildListing(r.state, r.as(content.sellerId), change.amend!));
    const l = r.state.listings.find((x) => x.listingId === 'l-watch')!;
    expect(describePlans(l)).toEqual(['Monthly: 0.25 XRP per month (30 days), up to 12 per order — order with --plan month']);

    const yearly = await M.buildOrder(r.state, r.as(DEMO_YOU), l.listingId, 1); r.apply(yearly.txs);
    const y = r.state.contracts.find((c) => c.contractId === yearly.contractId)!;
    expect([y.total, y.unit, y.planId]).toEqual([XRP(1), 'year', undefined]);
    expect(y.milestones.length).toBeGreaterThanOrEqual(13);
    expect(y.milestones.every((m) => m.share > 0)).toBe(true);
    let prev = y.formedAt.slice(0, 10);
    for (const m of y.milestones) { expect((Date.parse(m.dueBy) - Date.parse(prev)) / 86_400_000).toBeLessThanOrEqual(MAX_STAGE_DAYS); prev = m.dueBy; }

    const monthly = await M.buildOrder(r.state, r.as(DEMO_YOU), l.listingId, 3, undefined, undefined, 'month'); r.apply(monthly.txs);
    const mo = r.state.contracts.find((c) => c.contractId === monthly.contractId)!;
    expect([mo.total, mo.unit, mo.planId]).toEqual([XRP(0.75), 'month', 'month']);
    expect(mo.milestones.length).toBeGreaterThanOrEqual(3);

    await expect(M.buildOrder(r.state, r.as(DEMO_YOU), l.listingId, 13, undefined, undefined, 'month')).rejects.toThrow(/Up to 12 month per order/);
    await expect(M.buildOrder(r.state, r.as(DEMO_YOU), l.listingId, 2)).rejects.toThrow(/up to 366 days/);
    await expect(M.buildOrder(r.state, r.as(DEMO_YOU), l.listingId, 1, undefined, undefined, 'week')).rejects.toThrow(/no plan "week"/);
  });

  it('plans can be removed', async () => {
    const { r } = await market();
    const l = r.state.listings.find((x) => x.listingId === 'l-watch')!;
    const withPlans = planListingChange(l, { plans: parseListingPlans('month:Monthly:month:0.25:30', 'XRP') }).amend!;
    r.apply(await M.buildListing(r.state, r.as(l.sellerId), withPlans));
    expect(planListingChange(r.state.listings.find((x) => x.listingId === l.listingId)!, { plans: null }).amend!.plans).toBeUndefined();
  });
});
