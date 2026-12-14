/**
 * COPE node crystallized. Node ID: v16-11-00-chat-handoff.
 * Provenance: m/44'/144'/100'/principles/cope/v1#local-first
 * governingPrinciple: m/44'/144'/100'/principles/cope/v1
 *
 * Handoff links: how an AI chat that can run no tool (a chat window that only
 * reads and writes text and links) still acts on the CAPPZ Marketplace. The
 * chat writes a link to the marketplace page carrying an *intent* — find,
 * show, buy, ask or sell, with the fields the person already agreed — and the
 * person opens it. The page re-derives everything from the public log, shows
 * the intent as "prepared by an AI chat, nothing done yet", and opens the
 * ordinary form already filled in. The person reviews, signs in and confirms
 * there, with their own wallet.
 *
 * A link authorizes nothing: it carries no keys, no amounts to sign and no
 * transaction bytes, only words a form can show. Decoding is strict (known
 * kinds, typed and bounded fields, a size cap) so a crafted link can only
 * prefill a form the person still reads.
 */

import type { MarketNetwork } from './publicLog';

export const HANDOFF_PARAM = 'handoff';
export const HANDOFF_VERSION = 1;
/** Encoded intents above this are refused: a link is a prefill, not a document. */
export const MAX_HANDOFF_CHARS = 2000;
const MAX_TEXT = 500;
const NETWORKS: readonly MarketNetwork[] = ['mainnet', 'testnet', 'devnet'];

export type HandoffIntent =
  | { kind: 'find'; text: string; wanted?: boolean; category?: string; region?: string }
  | { kind: 'show'; id: string }
  | { kind: 'buy'; listingId: string; quantity?: number }
  | { kind: 'ask'; title: string; category?: string; quantity?: number; unit?: string; maxPrice?: number; neededBy?: string; description?: string }
  | { kind: 'sell'; title: string; category?: string; price?: number; unit?: string; quantity?: number; description?: string };

export type HandoffKind = HandoffIntent['kind'];
export const HANDOFF_KINDS: readonly HandoffKind[] = ['find', 'show', 'buy', 'ask', 'sell'];

/** What travels in the link: the intent, the market it is meant for, and who wrote it (display only). */
export interface Handoff { v: typeof HANDOFF_VERSION; network: MarketNetwork; intent: HandoffIntent; from?: string }

export type HandoffDecode = { ok: true; handoff: Handoff } | { ok: false; error: string };

const b64url = (s: string) => btoa(String.fromCharCode(...new TextEncoder().encode(s))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64url = (s: string) => new TextDecoder().decode(Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)));

const ID = /^[A-Za-z0-9._:-]{1,96}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const CATEGORY = /^[a-z0-9][a-z0-9/_-]{0,63}$/;
const REGION = /^[A-Z]{2}$/;

class Bad extends Error {}
const text = (v: unknown, field: string, required = false): string | undefined => {
  if (v === undefined || v === null || v === '') { if (required) throw new Bad(`${field} is required`); return undefined; }
  if (typeof v !== 'string') throw new Bad(`${field} must be text`);
  const t = v.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim();
  if (!t && required) throw new Bad(`${field} is required`);
  if (t.length > MAX_TEXT) throw new Bad(`${field} is longer than ${MAX_TEXT} characters`);
  return t || undefined;
};
const pattern = (v: unknown, field: string, re: RegExp, required = false): string | undefined => {
  const t = text(v, field, required);
  if (t !== undefined && !re.test(t)) throw new Bad(`${field} is not a valid ${field}`);
  return t;
};
const positive = (v: unknown, field: string): number | undefined => {
  if (v === undefined || v === null || v === '') return undefined;
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n) || n <= 0 || n > 1e12) throw new Bad(`${field} must be a positive number`);
  return n;
};
const strip = <T extends Record<string, unknown>>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;

/** Checks and normalizes an intent; throws on anything a form could not show as written. */
export function normalizeIntent(raw: unknown): HandoffIntent {
  if (!raw || typeof raw !== 'object') throw new Bad('intent must be an object');
  const r = raw as Record<string, unknown>;
  switch (r.kind) {
    case 'find': return strip({ kind: 'find' as const, text: text(r.text, 'text', true)!, wanted: r.wanted === true ? true : undefined, category: pattern(r.category, 'category', CATEGORY), region: pattern(typeof r.region === 'string' ? r.region.toUpperCase() : r.region, 'region', REGION) });
    case 'show': return { kind: 'show', id: pattern(r.id, 'id', ID, true)! };
    case 'buy': return strip({ kind: 'buy' as const, listingId: pattern(r.listingId, 'listingId', ID, true)!, quantity: positive(r.quantity, 'quantity') });
    case 'ask': return strip({ kind: 'ask' as const, title: text(r.title, 'title', true)!, category: pattern(r.category, 'category', CATEGORY), quantity: positive(r.quantity, 'quantity'), unit: text(r.unit, 'unit'), maxPrice: positive(r.maxPrice, 'maxPrice'), neededBy: pattern(r.neededBy, 'neededBy', DATE), description: text(r.description, 'description') });
    case 'sell': return strip({ kind: 'sell' as const, title: text(r.title, 'title', true)!, category: pattern(r.category, 'category', CATEGORY), price: positive(r.price, 'price'), unit: text(r.unit, 'unit'), quantity: positive(r.quantity, 'quantity'), description: text(r.description, 'description') });
    default: throw new Bad(`kind must be one of ${HANDOFF_KINDS.join(', ')}`);
  }
}

export function encodeHandoff(intent: HandoffIntent, opts: { network?: MarketNetwork; from?: string } = {}): string {
  const network = opts.network ?? 'testnet';
  if (!NETWORKS.includes(network)) throw new Error(`network must be one of ${NETWORKS.join(', ')}`);
  let h: Handoff;
  try { h = strip({ v: HANDOFF_VERSION, network, intent: normalizeIntent(intent), from: text(opts.from, 'from') }) as Handoff; }
  catch (e) { throw new Error(e instanceof Bad ? e.message : String(e)); }
  const enc = b64url(JSON.stringify(h));
  if (enc.length > MAX_HANDOFF_CHARS) throw new Error(`the handoff is too long (${enc.length} > ${MAX_HANDOFF_CHARS} characters): shorten the description`);
  return enc;
}

export function decodeHandoff(param: string | null | undefined): HandoffDecode {
  if (!param) return { ok: false, error: 'no handoff' };
  if (param.length > MAX_HANDOFF_CHARS) return { ok: false, error: 'the handoff link is too long' };
  if (!/^[A-Za-z0-9_-]+$/.test(param)) return { ok: false, error: 'the handoff link is not valid' };
  let raw: Record<string, unknown>;
  try { raw = JSON.parse(unb64url(param)); } catch { return { ok: false, error: 'the handoff link is not readable' }; }
  if (!raw || typeof raw !== 'object' || raw.v !== HANDOFF_VERSION) return { ok: false, error: 'the handoff link is from an unknown version' };
  if (!NETWORKS.includes(raw.network as MarketNetwork)) return { ok: false, error: 'the handoff link names no known market' };
  try {
    return { ok: true, handoff: strip({ v: HANDOFF_VERSION, network: raw.network as MarketNetwork, intent: normalizeIntent(raw.intent), from: text(raw.from, 'from') }) as Handoff };
  } catch (e) { return { ok: false, error: e instanceof Bad ? e.message : 'the handoff link is not valid' }; }
}

/** The link a chat gives the person: the marketplace page with the intent attached. */
export function handoffUrl(intent: HandoffIntent, opts: { network?: MarketNetwork; from?: string; base?: string } = {}): string {
  const base = (opts.base ?? 'https://cappz.ai').replace(/\/$/, '');
  return `${base}/marketplace?${HANDOFF_PARAM}=${encodeHandoff(intent, opts)}`;
}

/** One line a person reads before anything is filled in: what the chat prepared, in words. */
export function describeHandoff(h: Handoff): string {
  const i = h.intent; const on = `on the ${h.network} market`;
  switch (i.kind) {
    case 'find': return `Search ${i.wanted ? 'what buyers want' : 'what is for sale'} for “${i.text}”${i.category ? ` in ${i.category}` : ''}${i.region ? ` (${i.region})` : ''} ${on}.`;
    case 'show': return `Open ${i.id} ${on}.`;
    case 'buy': return `Buy listing ${i.listingId}${i.quantity ? ` (quantity ${i.quantity})` : ''} ${on}: you review the price and stages, then fund the first stage from your own wallet.`;
    case 'ask': return `Post a request “${i.title}”${i.quantity ? ` for ${i.quantity}${i.unit ? ` ${i.unit}` : ''}` : ''}${i.maxPrice ? ` up to ${i.maxPrice} per unit` : ''}${i.neededBy ? ` by ${i.neededBy}` : ''} ${on}.`;
    case 'sell': return `List “${i.title}”${i.price ? ` at ${i.price}${i.unit ? `/${i.unit}` : ''}` : ''} ${on}.`;
  }
}
