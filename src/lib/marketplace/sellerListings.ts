/**
 * COPE node crystallized. Node ID: v15-32-05-seller-listings.
 * Provenance: m/44'/144'/100'/principles/cope/v1#marketplace
 *
 * A seller's own listings, and the one way to change them — shared by the web
 * app's "My listings" page and `cappz-market listings | update | withdraw`, so
 * a person and their agent see and do exactly the same thing.
 *
 * Views are replayed (orders come from contracts whose source is the listing,
 * never from labels). A change is planned as two governed writes: content
 * (price, text, lead time, endpoint, criteria) is an amendment of the listing
 * (ContentAmended through buildListing, verb marketplace.listing.publish), and
 * what is available is an inventory journal entry (InventoryAdjusted through
 * buildInventoryAdjust, verb marketplace.inventory.adjust) — so pausing at 0
 * and restocking never rewrite the listing. Both apply to orders placed after
 * them; contracts already formed keep their terms.
 */
import type { MarketState, ListingView } from './replay';
import type { ListingContent, ListingPlan, Money } from './types';
import { checkListingPlans } from './rules';
import { milestonePlanPresets } from './rules';
import { acceptanceProblems, type AcceptanceSpec } from './acceptance';

export interface SellerListing {
  listing: ListingView;
  state: 'open' | 'sold-out' | 'closed';
  /** Who closed it and why, when closed. */
  closed: ListingView['closed'] | null;
  orders: { total: number; inProgress: number; completed: number; disputed: number };
  /** Contracts formed from this listing, newest first. */
  contractIds: string[];
  acceptance: AcceptanceSpec | null;
}

/** The seller's listings, open ones first, each with the orders formed from it. */
export function sellerListings(state: MarketState, partyId: string): SellerListing[] {
  return state.listings.filter((l) => l.sellerId === partyId).map((l) => {
    const cs = state.contracts.filter((c) => c.source.kind === 'listing' && c.source.listingId === l.listingId);
    const delivery = l.milestones?.find((m) => m.delivery) ?? l.milestones?.at(-1);
    return {
      listing: l,
      state: !l.open ? 'closed' as const : l.remaining <= 0 ? 'sold-out' as const : 'open' as const,
      closed: l.closed ?? null,
      orders: { total: cs.length, inProgress: cs.filter((c) => c.state === 'in-progress' || c.state === 'awaiting-funding').length, completed: cs.filter((c) => c.state === 'completed').length, disputed: cs.filter((c) => c.state === 'disputed').length },
      contractIds: cs.map((c) => c.contractId).reverse(),
      acceptance: delivery?.acceptance ?? null,
    };
  }).sort((a, b) => (a.state === 'closed' ? 1 : 0) - (b.state === 'closed' ? 1 : 0) || b.listing.publishedAt.localeCompare(a.listing.publishedAt));
}

/** What a seller may change. `available` is what is left to sell now (quantity is adjusted to reach it). */
export interface ListingChanges {
  title?: string;
  description?: string;
  price?: number;
  available?: number;
  leadDays?: number;
  endpoint?: string | null;
  /** New acceptance criteria for future orders (null removes them). */
  acceptance?: AcceptanceSpec | null;
  /** 16.8.0: the default unit (e.g. year). */
  unit?: string;
  /** 16.8.0: days of service per default unit (null removes it). */
  periodDays?: number | null;
  /** 16.8.0: other plans (null removes them all). */
  plans?: ListingPlan[] | null;
}

/**
 * 16.8.0: plans from text. JSON (an array of ListingPlan without the currency, which is the listing's) or the short
 * form `id:label:unit:price[:periodDays[:maxQuantity]]`, several joined by `;` — e.g.
 * `month:Monthly:month:0.25:30:12`. Labels may not contain `:` or `;` in the short form. Pure; throws on bad input.
 */
export function parseListingPlans(text: string, currency: Money['currency']): ListingPlan[] {
  const t = text.trim();
  const raw: Array<Record<string, unknown>> = t.startsWith('[')
    ? JSON.parse(t)
    : t.split(';').map((x) => x.trim()).filter(Boolean).map((x) => {
      const f = x.split(':').map((y) => y.trim());
      if (f.length < 4 || f.length > 6) throw new Error(`"${x}": a plan is id:label:unit:price[:periodDays[:maxQuantity]].`);
      return { id: f[0], label: f[1], unit: f[2], price: Number(f[3]), ...(f[4] ? { periodDays: Number(f[4]) } : {}), ...(f[5] ? { maxQuantity: Number(f[5]) } : {}) };
    });
  if (!Array.isArray(raw)) throw new Error('Plans must be a list.');
  return raw.map((r) => {
    const amount = Number((r.pricePerUnit as Money | undefined)?.amount ?? r.price);
    if (!(amount > 0)) throw new Error(`Plan "${String(r.id)}": price must be more than zero.`);
    return { id: String(r.id ?? ''), label: String(r.label ?? ''), unit: String(r.unit ?? ''), pricePerUnit: { amount, currency },
      ...(r.periodDays !== undefined ? { periodDays: Number(r.periodDays) } : {}), ...(r.maxQuantity !== undefined ? { maxQuantity: Number(r.maxQuantity) } : {}) };
  });
}

/** One line per plan for people: "Monthly: 0.25 XRP per month (30 days)". */
export const describePlans = (l: Pick<ListingContent, 'plans'>) => (l.plans ?? []).map((p) => `${p.label}: ${p.pricePerUnit.amount} ${p.pricePerUnit.currency} per ${p.unit}${p.periodDays ? ` (${p.periodDays} days)` : ''}${p.maxQuantity ? `, up to ${p.maxQuantity} per order` : ''} — order with --plan ${p.id}`);

/** The plan for a change: the amended content (null when only availability changes) and the inventory delta. Throws a plain refusal for anything the market would refuse. Pure. */
export function planListingChange(l: ListingView, ch: ListingChanges): { amend: ListingContent | null; inventoryDelta: number } {
  if (!l.open) throw new Error('This listing is closed. List it again with sell (a closed listing is never reopened).');
  const { open: _o, remaining: _r, publishedAt: _p, closed: _c, ...content } = l;
  const next: ListingContent = { ...content, attributes: { ...content.attributes } };
  if (ch.title !== undefined) { if (!ch.title.trim()) throw new Error('A title cannot be empty.'); next.title = ch.title.trim(); }
  if (ch.description !== undefined) next.description = ch.description.trim() || next.title;
  if (ch.price !== undefined) { if (!(ch.price > 0)) throw new Error('Price must be more than zero.'); next.pricePerUnit = { ...next.pricePerUnit, amount: ch.price }; }
  let inventoryDelta = 0;
  if (ch.available !== undefined) {
    if (!(ch.available >= 0) || !Number.isFinite(ch.available)) throw new Error('Available must be zero or more.');
    inventoryDelta = ch.available - l.remaining;
  }
  if (ch.leadDays !== undefined) { if (!(ch.leadDays >= 0)) throw new Error('Lead days must be zero or more.'); next.leadDays = Math.round(ch.leadDays); }
  if (ch.endpoint !== undefined) {
    if (ch.endpoint === null || ch.endpoint === '') delete next.attributes.endpoint;
    else if (!/^https:\/\//.test(ch.endpoint)) throw new Error('The endpoint must be an https address buyers can reach.');
    else next.attributes.endpoint = ch.endpoint;
  }
  if (ch.acceptance !== undefined) {
    if (next.metered) throw new Error('A metered listing has no stages to accept.');
    if (ch.acceptance === null) next.milestones = next.milestones?.map(({ acceptance: _a, ...m }) => m);
    else {
      const p = acceptanceProblems(ch.acceptance);
      if (p.length) throw new Error(`Acceptance criteria rejected: ${p.join(' ')}`);
      const plan = next.milestones ?? milestonePlanPresets(next.leadDays)['on-delivery'].plan;
      next.milestones = plan.map((m, i) => (m.delivery || i === plan.length - 1 ? { ...m, acceptance: ch.acceptance! } : m));
    }
  }
  if (ch.unit !== undefined) { if (!ch.unit.trim()) throw new Error('A unit cannot be empty.'); next.unit = ch.unit.trim(); }
  if (ch.periodDays !== undefined) { if (ch.periodDays === null) delete next.periodDays; else next.periodDays = ch.periodDays; }
  if (ch.plans !== undefined) {
    if (ch.plans === null || !ch.plans.length) delete next.plans;
    else next.plans = ch.plans.map((p) => ({ ...p, pricePerUnit: { ...p.pricePerUnit, currency: next.pricePerUnit.currency } }));
  }
  try { checkListingPlans(next); } catch (e) { throw new Error((e as Error).message); }
  const contentChanged = Object.keys(ch).some((k) => k !== 'available' && ch[k as keyof ListingChanges] !== undefined);
  return { amend: contentChanged ? next : null, inventoryDelta };
}

/** Why the inventory moved, recorded with the journal entry. */
export const inventoryReason = (l: ListingView, available: number) => (available === 0 ? 'Seller paused orders' : l.remaining === 0 ? `Seller restocked to ${available}` : `Seller set available to ${available}`);
