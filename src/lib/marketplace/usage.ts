/**
 * v16-09-00 (SDK 16.9.0) — marketplace use over time, for operators and anyone reading the public market.
 *
 * Two public sources, both already readable by anyone:
 *  1. the shared market log of a network (publicLog.ts): profiles, listings, orders, escrow, reviews, bids…
 *  2. paid agent jobs on the XRP Ledger: payments into a seller's account carrying a `cappz-job` memo
 *     (agentKit/paidAgent.ts). Edge-node and check-service jobs are paid directly and never touch the log.
 *
 * Pure: entries and ledger transactions in, a report out. "Ours" (the operator's own and test parties) is kept
 * apart from outside use, so a market that only its operator uses does not look busy.
 */
import type { MarketTxLike } from './ledger';
import type { PublicEntry } from './publicLog';
import { MARKETPLACE_POW_ROOT } from './MarketplacePaths';
import type { LedgerTx } from '../xrpl/ledgerCheck';

export type UsagePeriod = 'day' | 'week' | 'month';
export const USAGE_PERIODS: readonly UsagePeriod[] = ['day', 'week', 'month'];

/** The period an ISO time falls in: YYYY-MM-DD (day), the Monday starting its week (week), or YYYY-MM (month). UTC. */
export function periodOf(at: string, period: UsagePeriod): string {
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) throw new Error(`Not a time: ${at}`);
  if (period === 'month') return d.toISOString().slice(0, 7);
  if (period === 'week') d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
}

/** Every period from `from` to `to`, inclusive, so quiet periods show as zero instead of disappearing. */
export function periodsBetween(from: string, to: string, period: UsagePeriod): string[] {
  const out: string[] = [];
  const last = periodOf(to, period);
  const d = new Date(`${periodOf(from, period)}${period === 'month' ? '-01' : ''}T00:00:00Z`);
  for (let i = 0; i < 5000; i++) {
    const p = periodOf(d.toISOString(), period);
    out.push(p);
    if (p >= last) break;
    if (period === 'month') d.setUTCMonth(d.getUTCMonth() + 1); else d.setUTCDate(d.getUTCDate() + (period === 'week' ? 7 : 1));
  }
  return out;
}

const OPERATOR_PREFIX = `${MARKETPLACE_POW_ROOT}/operators/`;

export interface UsageParty {
  partyId: string; name: string; author: string; xrplAccount: string | null;
  firstSeen: string; lastSeen: string; entries: number;
  listings: number; ordersPlaced: number; ordersReceived: number;
  internal: boolean;
}

export interface UsageListing {
  listingId: string; title: string; sellerId: string; price: { amount: number; currency: string } | null;
  endpoint: string | null; createdAt: string; withdrawn: boolean; internal: boolean;
  orders: number; externalOrders: number; released: Record<string, number>;
}

export interface UsageRow {
  period: string;
  /** Log entries (all, and those written by outside parties). */
  entries: number; externalEntries: number;
  newParties: number; newExternalParties: number;
  /** Outside parties that wrote anything this period. */
  activeExternalParties: number;
  listings: number; orders: number; externalOrders: number;
  released: Record<string, number>; externalReleased: Record<string, number>;
  /** Paid agent jobs on the ledger (see paidJobsOf). */
  jobs: number; externalJobs: number; jobRevenue: Record<string, number>; externalJobRevenue: Record<string, number>;
}

export interface PaidJob {
  at: string; hash: string; from: string; to: string; amount: number; currency: string;
  jobId: string; stage: number; internal: boolean;
}

export interface MarketUsage {
  period: UsagePeriod; from: string | null; to: string | null;
  totals: {
    entries: number; externalEntries: number; parties: number; externalParties: number;
    listings: number; liveListings: number; orders: number; externalOrders: number;
    funded: number; released: number; disputes: number; reviews: number; requests: number; offers: number;
    jobs: number; externalJobs: number;
  };
  /** Outside parties only: how far they got. */
  funnel: { profiles: number; sellers: number; buyers: number; funded: number; released: number; paidJobs: number };
  volume: { released: Record<string, number>; externalReleased: Record<string, number>; jobRevenue: Record<string, number>; externalJobRevenue: Record<string, number> };
  eventTypes: Record<string, number>;
  series: UsageRow[];
  parties: UsageParty[];
  listings: UsageListing[];
  jobs: PaidJob[];
  /** When an outside party last did anything, or null if none ever has. */
  lastExternalAt: string | null;
}

export interface UsageOptions {
  period?: UsagePeriod;
  /** Author hashes or party ids the operator marks as theirs (added to the defaults). */
  ours?: Iterable<string>;
  /** Author hashes or party ids the operator marks as outside (overrides the defaults). */
  notOurs?: Iterable<string>;
  /** Paid jobs (paidJobsOf) to fold into the series. */
  jobs?: readonly PaidJob[];
  /** Extend the series to this time (default: the newest entry or job). */
  now?: string;
}

const add = (m: Record<string, number>, k: string, n: number) => { m[k] = Math.round(((m[k] ?? 0) + n) * 1e6) / 1e6; };
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : 0);
const rec = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? v as Record<string, unknown> : {});
const at = (e: PublicEntry) => e.receivedAt || e.tx.timestamp;

/**
 * Default "ours": authors who wrote an operator entry (fee sheets, settlement), every party they act for, and parties
 * whose public name marks them as the operator's or a test (starts with "CAPPZ", or contains "(test)").
 */
export function defaultInternal(entries: readonly PublicEntry[]): { authors: Set<string>; parties: Set<string> } {
  const authors = new Set<string>(); const parties = new Set<string>();
  for (const e of entries) {
    if (e.tx.sourceAddress.startsWith(OPERATOR_PREFIX)) authors.add(e.author);
    const name = String(rec(rec(e.tx.payload).profile).name ?? '');
    if (e.actingParty && (/^CAPPZ\b/.test(name) || /\(test\)/i.test(name))) parties.add(e.actingParty);
  }
  for (const e of entries) if (e.actingParty && authors.has(e.author)) parties.add(e.actingParty);
  return { authors, parties };
}

/** Paid agent jobs: validated, successful payments INTO one of `accounts` carrying a `cappz-job` memo (`<jobId>:<stage>`). */
export function paidJobsOf(txs: readonly LedgerTx[], accounts: Iterable<string>, ours: Iterable<string> = []): PaidJob[] {
  const to = new Set(accounts); const mine = new Set(ours);
  const out = new Map<string, PaidJob>();
  for (const t of txs) {
    if (t.type !== 'Payment' || !t.destination || !to.has(t.destination) || (t.result && t.result !== 'tesSUCCESS')) continue;
    const memo = t.memos.find((m) => m.type === 'cappz-job');
    if (!memo) continue;
    const [jobId, stage] = memo.data.split(':');
    const amount = t.deliveredDrops !== null ? Number(t.deliveredDrops) / 1e6 : num(t.deliveredIssued?.value);
    const currency = t.deliveredDrops !== null ? 'XRP' : t.deliveredIssued?.currency ?? '?';
    if (!jobId || !t.closeTime) continue;
    out.set(t.hash, { at: t.closeTime, hash: t.hash, from: t.account, to: t.destination, amount, currency, jobId, stage: Number(stage) || 0, internal: mine.has(t.account) });
  }
  return [...out.values()].sort((a, b) => a.at.localeCompare(b.at));
}

/** Seller accounts that take direct payment: the XRPL account of every party with a listing that has an endpoint. */
export function serviceAccountsOf(usage: Pick<MarketUsage, 'parties' | 'listings'>): string[] {
  const sellers = new Set(usage.listings.filter((l) => l.endpoint).map((l) => l.sellerId));
  return [...new Set(usage.parties.filter((p) => sellers.has(p.partyId) && p.xrplAccount).map((p) => p.xrplAccount as string))];
}

/** The usage report for one network's shared log (and, optionally, its paid jobs). */
export function marketUsage(entries: readonly PublicEntry[], opts: UsageOptions = {}): MarketUsage {
  const period = opts.period ?? 'week';
  const ordered = [...new Map(entries.map((e) => [e.tx.txId, e])).values()].sort((a, b) => at(a).localeCompare(at(b)));
  const def = defaultInternal(ordered);
  const ours = new Set(opts.ours ?? []); const notOurs = new Set(opts.notOurs ?? []);
  const parties = new Map<string, UsageParty>();
  const isInternalParty = (id: string, author: string) =>
    !notOurs.has(id) && !notOurs.has(author) && (ours.has(id) || ours.has(author) || def.parties.has(id) || def.authors.has(author));
  const entryInternal = (e: PublicEntry) => (e.actingParty ? parties.get(e.actingParty)?.internal ?? isInternalParty(e.actingParty, e.author) : !notOurs.has(e.author) && (ours.has(e.author) || def.authors.has(e.author) || e.tx.sourceAddress.startsWith(OPERATOR_PREFIX)));

  const listings = new Map<string, UsageListing>();
  const contracts = new Map<string, { listingId: string | null; buyerId: string; sellerId: string; internal: boolean }>();
  const rows = new Map<string, UsageRow>();
  const row = (t: string): UsageRow => {
    const p = periodOf(t, period);
    let r = rows.get(p);
    if (!r) rows.set(p, r = { period: p, entries: 0, externalEntries: 0, newParties: 0, newExternalParties: 0, activeExternalParties: 0, listings: 0, orders: 0, externalOrders: 0, released: {}, externalReleased: {}, jobs: 0, externalJobs: 0, jobRevenue: {}, externalJobRevenue: {} });
    return r;
  };
  const activeExternal = new Map<string, Set<string>>();
  const eventTypes: Record<string, number> = {};
  const totals = { entries: 0, externalEntries: 0, parties: 0, externalParties: 0, listings: 0, liveListings: 0, orders: 0, externalOrders: 0, funded: 0, released: 0, disputes: 0, reviews: 0, requests: 0, offers: 0, jobs: 0, externalJobs: 0 };
  const volume: MarketUsage['volume'] = { released: {}, externalReleased: {}, jobRevenue: {}, externalJobRevenue: {} };
  const fundedBy = new Set<string>(); const releasedTo = new Set<string>();
  let lastExternalAt: string | null = null;

  for (const e of ordered) {
    const t = at(e); const tx: MarketTxLike = e.tx; const p = rec(tx.payload);
    const r = row(t);
    eventTypes[tx.eventType] = (eventTypes[tx.eventType] ?? 0) + 1;
    if (e.actingParty) {
      let party = parties.get(e.actingParty);
      if (!party) {
        party = { partyId: e.actingParty, name: e.actingParty, author: e.author, xrplAccount: null, firstSeen: t, lastSeen: t, entries: 0, listings: 0, ordersPlaced: 0, ordersReceived: 0, internal: isInternalParty(e.actingParty, e.author) };
        parties.set(e.actingParty, party);
        r.newParties++; if (!party.internal) r.newExternalParties++;
      }
      party.lastSeen = t; party.entries++;
      const profile = rec(p.profile);
      if (typeof profile.name === 'string') party.name = profile.name;
      if (typeof profile.xrplAccount === 'string') party.xrplAccount = profile.xrplAccount;
    }
    const internal = entryInternal(e);
    r.entries++; totals.entries++;
    if (!internal) {
      r.externalEntries++; totals.externalEntries++; lastExternalAt = t;
      if (e.actingParty) { let s = activeExternal.get(r.period); if (!s) activeExternal.set(r.period, s = new Set()); s.add(e.actingParty); }
    }
    const l = rec(p.listing);
    if ((tx.eventType === 'ContentCreated' || tx.eventType === 'ContentAmended') && typeof l.listingId === 'string') {
      const price = rec(l.pricePerUnit);
      const prev = listings.get(l.listingId);
      const next: UsageListing = {
        listingId: l.listingId, title: String(l.title ?? l.listingId), sellerId: String(l.sellerId ?? e.actingParty ?? ''),
        price: typeof price.amount === 'number' ? { amount: price.amount, currency: String(price.currency ?? '?') } : null,
        endpoint: typeof rec(l.attributes).endpoint === 'string' ? rec(l.attributes).endpoint as string : typeof l.endpoint === 'string' ? l.endpoint : null,
        createdAt: prev?.createdAt ?? t, withdrawn: prev?.withdrawn ?? false, internal,
        orders: prev?.orders ?? 0, externalOrders: prev?.externalOrders ?? 0, released: prev?.released ?? {},
      };
      listings.set(l.listingId, next);
      if (!prev) { r.listings++; totals.listings++; const s = parties.get(next.sellerId); if (s) s.listings++; }
    }
    if (tx.eventType === 'ListingWithdrawn' && typeof p.listingId === 'string') { const x = listings.get(p.listingId); if (x) x.withdrawn = true; }
    if (tx.eventType === 'OrderPlaced' || tx.eventType === 'SupplyAwarded') {
      const terms = rec(p.terms); const contractId = String(terms.contractId ?? p.contractId ?? '');
      const listingId = typeof rec(terms.source).listingId === 'string' ? rec(terms.source).listingId as string : null;
      const buyerId = String(terms.buyerId ?? e.actingParty ?? ''); const sellerId = String(terms.sellerId ?? '');
      if (contractId && !contracts.has(contractId)) {
        contracts.set(contractId, { listingId, buyerId, sellerId, internal });
        r.orders++; totals.orders++;
        if (!internal) { r.externalOrders++; totals.externalOrders++; }
        const b = parties.get(buyerId); if (b) b.ordersPlaced++;
        const s = parties.get(sellerId); if (s) s.ordersReceived++;
        const x = listingId ? listings.get(listingId) : undefined;
        if (x) { x.orders++; if (!internal) x.externalOrders++; }
      }
    }
    const c = typeof p.contractId === 'string' ? contracts.get(p.contractId) : undefined;
    const outside = c ? !c.internal || !internal : !internal;
    if (tx.eventType === 'EscrowFunded') { totals.funded++; if (outside && c) fundedBy.add(c.buyerId); }
    if (tx.eventType === 'EscrowReleased') {
      totals.released++;
      const cur = String(p.currency ?? 'XRP'); const amt = num(p.amount);
      add(r.released, cur, amt); add(volume.released, cur, amt);
      if (outside) { add(r.externalReleased, cur, amt); add(volume.externalReleased, cur, amt); if (c) releasedTo.add(c.sellerId); }
      const x = c?.listingId ? listings.get(c.listingId) : undefined;
      if (x) add(x.released, cur, amt);
    }
    if (tx.eventType === 'DisputeRaised') totals.disputes++;
    if (tx.eventType === 'ReviewPosted') totals.reviews++;
    if (tx.eventType === 'SupplyRequested') totals.requests++;
    if (tx.eventType === 'SupplyOffered') totals.offers++;
  }

  const jobs = (opts.jobs ?? []).map((j) => ({ ...j, internal: j.internal || [...parties.values()].some((p) => p.internal && p.xrplAccount === j.from) }));
  for (const j of jobs) {
    const r = row(j.at);
    r.jobs++; totals.jobs++; add(r.jobRevenue, j.currency, j.amount); add(volume.jobRevenue, j.currency, j.amount);
    if (!j.internal) { r.externalJobs++; totals.externalJobs++; add(r.externalJobRevenue, j.currency, j.amount); add(volume.externalJobRevenue, j.currency, j.amount); if (!lastExternalAt || j.at > lastExternalAt) lastExternalAt = j.at; }
  }
  for (const [p, s] of activeExternal) { const r = rows.get(p); if (r) r.activeExternalParties = s.size; }

  const times = [...ordered.map(at), ...jobs.map((j) => j.at)].sort();
  const from = times[0] ?? null; const to = opts.now ?? times[times.length - 1] ?? null;
  const series = from && to ? periodsBetween(from, to, period).map((p) => rows.get(p) ?? row(`${p}${period === 'month' ? '-01' : ''}T00:00:00Z`)) : [];
  const partyList = [...parties.values()].sort((a, b) => a.firstSeen.localeCompare(b.firstSeen));
  const outsiders = partyList.filter((x) => !x.internal);
  totals.parties = partyList.length; totals.externalParties = outsiders.length;
  totals.liveListings = [...listings.values()].filter((x) => !x.withdrawn).length;
  return {
    period, from, to, totals, volume, eventTypes, series, parties: partyList,
    listings: [...listings.values()].sort((a, b) => b.orders - a.orders || a.createdAt.localeCompare(b.createdAt)),
    jobs,
    funnel: {
      profiles: outsiders.length,
      sellers: outsiders.filter((x) => x.listings > 0).length,
      buyers: outsiders.filter((x) => x.ordersPlaced > 0).length,
      funded: outsiders.filter((x) => fundedBy.has(x.partyId)).length,
      released: outsiders.filter((x) => releasedTo.has(x.partyId)).length,
      paidJobs: new Set(jobs.filter((j) => !j.internal).map((j) => j.from)).size,
    },
    lastExternalAt,
  };
}

/** Amounts by asset, for one line of text: "2 XRP, 5 CAPPZ" (or "none"). */
export const formatAmounts = (m: Record<string, number>): string => Object.entries(m).filter(([, v]) => v).map(([k, v]) => `${v} ${k}`).join(', ') || 'none';
