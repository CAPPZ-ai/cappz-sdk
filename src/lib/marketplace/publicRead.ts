/**
 * COPE node crystallized. Node ID: v16-11-00-public-read.
 * Provenance: m/44'/144'/100'/principles/cope/v1#local-first
 * governingPrinciple: m/44'/144'/100'/principles/cope/v1
 *
 * The marketplace as a chat window can read it: listings and requests from
 * the replayed public log, as plain cards, each with the handoff link that
 * lets the person act on it (chatHandoff.ts). One shape for every reader —
 * the cappz-market tool's find/show, the check service's public read routes
 * (GET /<network>/market?q=…, GET /<network>/market/<id>) — so a chat, an
 * agent and the web page see the same market. Everything here is already
 * public in the log; nothing private is read and nothing is written.
 */
import { rootCategoryOf } from './catalog';
import { handoffUrl, type HandoffIntent } from './chatHandoff';
import type { MarketNetwork } from './publicLog';
import type { ListingView, MarketState, RequestView } from './replay';
import { searchMarket } from './search';

const price = (m: { amount: number; currency: string }, unit: string) => `${m.amount} ${m.currency}/${unit}`;

export const listingCard = (s: MarketState, l: ListingView) => ({ id: l.listingId, title: l.title, kind: l.kind, category: l.categoryId, price: price(l.pricePerUnit, l.unit), ...(l.plans?.length ? { otherPlans: l.plans.map((p) => `${p.id}: ${price(p.pricePerUnit, p.unit)}`) } : {}), available: l.remaining, unit: l.unit, region: l.region, readyInDays: l.leadDays, seller: l.sellerId, sellerName: s.parties.get(l.sellerId)?.name ?? null, ...(l.attributes?.endpoint ? { endpoint: l.attributes.endpoint, hire: `cappz-market hire ${l.attributes.endpoint} --input "…" --max ${l.pricePerUnit.amount}` } : {}) });
export const requestCard = (s: MarketState, r: RequestView) => ({ id: r.requestId, title: r.title, category: r.categoryId, quantity: r.quantity, unit: r.unit, maxPrice: r.maxPricePerUnit ? price(r.maxPricePerUnit, r.unit) : 'open', neededBy: r.neededBy, region: r.region, open: r.open, bids: r.offers.filter((o) => !o.withdrawn).length, buyer: r.buyerId, buyerName: s.parties.get(r.buyerId)?.name ?? null });

export interface PublicFindQuery { text?: string; wanted?: boolean; category?: string; region?: string; limit?: number }

const link = (intent: HandoffIntent, network: MarketNetwork, base?: string) => handoffUrl(intent, { network, base });

/** Open listings (or open requests with `wanted`), ranked by the same search the page and the tool use. */
export function publicFind(s: MarketState, q: PublicFindQuery, network: MarketNetwork, base?: string) {
  const lim = Math.max(1, Math.min(50, Math.floor(q.limit ?? 20)));
  const text = (q.text ?? '').trim().slice(0, 200);
  const root = q.category ? rootCategoryOf(q.category) ?? q.category : null;
  const region = q.region ? q.region.toUpperCase() : null;
  const inCat = (id: string) => !root || id === root || id.startsWith(`${root}/`) || rootCategoryOf(id) === root;
  if (q.wanted) {
    const order = text ? searchMarket(s, text, { kinds: ['request'] }).map((h) => h.id) : null;
    const rs = s.requests.filter((r) => r.open && inCat(r.categoryId) && (!region || r.region === region) && (!order || order.includes(r.requestId)))
      .sort((x, y) => (order ? order.indexOf(x.requestId) - order.indexOf(y.requestId) : 0));
    return { network, wanted: rs.slice(0, lim).map((r) => ({ ...requestCard(s, r), open: link({ kind: 'show', id: r.requestId }, network, base) })), total: rs.length };
  }
  const order = text ? searchMarket(s, text, { kinds: ['listing'] }).map((h) => h.id) : null;
  const ls = s.listings.filter((l) => l.open && l.remaining > 0 && inCat(l.categoryId) && (!region || l.region === region) && (!order || order.includes(l.listingId)))
    .sort((x, y) => (order ? order.indexOf(x.listingId) - order.indexOf(y.listingId) : 0));
  return { network, forSale: ls.slice(0, lim).map((l) => ({ ...listingCard(s, l), buy: link({ kind: 'buy', listingId: l.listingId }, network, base) })), total: ls.length };
}

/** One listing, request or party by id, as public as the log already is; null when nothing has that id. */
export function publicShow(s: MarketState, id: string, network: MarketNetwork, base?: string) {
  const l = s.listings.find((x) => x.listingId === id);
  if (l) return { network, listing: { ...listingCard(s, l), description: l.description, delivery: l.delivery, paymentSchedule: l.milestones ?? 'category default', open: l.open }, buy: l.open && l.remaining > 0 ? link({ kind: 'buy', listingId: l.listingId }, network, base) : null };
  const r = s.requests.find((x) => x.requestId === id);
  if (r) return { network, request: { ...requestCard(s, r), description: r.description }, open: link({ kind: 'show', id: r.requestId }, network, base) };
  const p = s.parties.get(id);
  if (p) return { network, party: { id: p.partyId, name: p.name, kind: p.kind, roles: p.roles, region: p.region, about: p.about ?? null, reputation: s.reputation.get(id) ?? null, listings: s.listings.filter((x) => x.sellerId === id && x.open).map((x) => x.listingId) } };
  return null;
}

/** The same result as plain text, for chat windows whose page reader handles prose better than JSON. */
export function publicReadText(result: Record<string, unknown> | null): string {
  if (!result) return 'Nothing on this market has that id.\n';
  const lines: string[] = [`CAPPZ Marketplace (${String(result.network)}). Acting needs the person: open a link, review, then confirm with their own sign-in and wallet.`];
  const card = (c: Record<string, unknown>) => `- ${c.id}: ${c.title} — ${c.price ?? c.maxPrice ?? ''} ${c.available !== undefined ? `(${c.available} ${c.unit} available)` : c.quantity !== undefined ? `(${c.quantity} ${c.unit} wanted by ${c.neededBy})` : ''}${c.sellerName ? ` · seller ${c.sellerName}` : c.buyerName ? ` · buyer ${c.buyerName}` : ''}${c.buy ? `\n  buy: ${c.buy}` : c.open && typeof c.open === 'string' ? `\n  open: ${c.open}` : ''}`;
  if (Array.isArray(result.forSale)) lines.push(`For sale (${result.total} match):`, ...(result.forSale as Array<Record<string, unknown>>).map(card));
  if (Array.isArray(result.wanted)) lines.push(`Wanted (${result.total} open):`, ...(result.wanted as Array<Record<string, unknown>>).map(card));
  if (result.listing) lines.push(card(result.listing as Record<string, unknown>), `  ${String((result.listing as Record<string, unknown>).description ?? '')}`, result.buy ? `  buy: ${result.buy}` : '  not open for orders');
  if (result.request) lines.push(card(result.request as Record<string, unknown>), `  ${String((result.request as Record<string, unknown>).description ?? '')}`, `  open: ${result.open}`);
  if (result.party) { const p = result.party as Record<string, unknown>; lines.push(`- party ${p.id}: ${p.name} (${p.kind}, ${p.region}) — ${p.about ?? ''}`, `  open listings: ${(p.listings as string[]).join(', ') || 'none'}`); }
  return lines.join('\n') + '\n';
}
