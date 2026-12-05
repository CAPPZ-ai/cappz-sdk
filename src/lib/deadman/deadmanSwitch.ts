/**
 * COPE node crystallized.
 * Node ID: v16-07-00-deadman-switch
 * Provenance: m/44'/144'/100'/principles/cope/v1#identity
 * governingPrinciple: m/44'/144'/100'/principles/cope/v1
 *
 * A dead-man switch on the XRP Ledger and an edge node, with no hosted function and no custody.
 *
 *   Owner      arms the switch, checks in and cancels with AccountSet transactions from their own XRPL
 *              account (a memo, a few drops of fee). Their account's signature is the authentication; a tag
 *              derived from a PIN (PBKDF2, never stored) proves the person, so a stolen seed alone neither
 *              checks in nor cancels. A second, duress PIN makes a check-in or cancel that looks the same on
 *              the ledger and on the node's public status, but alerts the trustees (and can release).
 *   Content    encrypted on the owner's computer under a fresh data key. The key is split k-of-n (Shamir,
 *              GF(256)); each share is sealed to one trustee's encryption key (inner), then to the node's
 *              per-switch release key (outer). The node can open only the outer layer, so it never sees a
 *              share or the content; trustees cannot open anything before the node releases.
 *   Node       a paid agent (pay per 30 days) that reads the owner's account on the ledger, computes the
 *              state from ledger close times only, warns the owner by their own webhooks, and on trigger
 *              publishes the inner boxes and the content ciphertext with a signed trigger record citing a
 *              validated ledger closed after the deadline and the last check-in transaction. Anyone can
 *              re-check that record against the ledger.
 *   Escrow     optional: XRP the owner escrows to a beneficiary under a SHA-256 preimage condition. The
 *              preimage is sealed to the node; on trigger the node publishes it and anyone can finish the
 *              escrow (the destination is fixed on the ledger). Before CancelAfter only a trigger releases it;
 *              after, the owner can cancel it.
 *
 * Inheritance (16.7.0): control of an XRPL account passes on the ledger, not by handing over a seed. The owner
 * creates a Ticket and pre-signs SetRegularKey(heir) on it (no LastLedgerSequence, so it stays valid until the
 * Ticket is used); the signed blob is sealed to the node. On trigger the node submits it and the heir's account
 * signs for the owner's account from then on: XRP, tokens, NFTs, everything in it. The owner revokes by using the
 * Ticket (burnTicketTransaction). Seeds of other wallets travel in the sealed content. An heir with no wallet yet
 * gets an inheritance code (on paper, in the will): their share is sealed to a key derived from it.
 *
 * Quantum safety: every seal is hybrid P-256 + ML-KEM-768 (policyProblem refuses a key without the ML-KEM half);
 * content is AES-256-GCM; key splitting is information-theoretic; tags are HMAC-SHA256. XRPL and node signatures
 * (secp256k1 / Ed25519) authenticate but hide nothing.
 *
 * Trust that remains: the node operator plus `threshold` trustees together could open the content early;
 * the node going dark delays a release (the trustees are told when the switch lapses). Both are stated to the
 * owner. Pure rules; the node's I/O is packages/cappz-edge-node/agents/deadmanServer.ts.
 */

import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { canonicalJson, sha256HexOf } from '../identity/canonical.ts';
import { decryptBytes, encryptBytes, newContentKey, openBytesWith, sealBytesTo, type BoxJwk, type CompactSealedBox } from '../crypto/sealedBox.ts';
import { walletEncryptionKey } from '../crypto/walletEnvelope.ts';
import { combineShares, splitSecret } from './shamir.ts';
import { decode, deriveAddress } from 'xrpl';

export type DeadmanNetwork = 'mainnet' | 'testnet' | 'devnet';
export const DEADMAN_MEMO_TYPE = 'cappz/deadman';
export const SWITCH_ID = /^dms-[0-9a-f]{16}$/;
const HEX = /^[0-9a-f]+$/;
const R_ADDRESS = /^r[1-9A-HJ-NP-Za-km-z]{24,34}$/;
const DAY = 86_400_000;
/** After the paid time ends, check-ins still count and a due trigger still releases for this long; then the switch lapses. */
export const LAPSE_GRACE_DAYS = 30;
export const PERIOD_DAYS = 30;

/**
 * 16.8.0: how a switch is paid. `month`: 30 days per unit, 1–12 at a time (pay as you go). `year`: 365 days per unit,
 * 1–100 at a time, paid in advance; check-ins stay as often as the policy says (monthly by default). 100 years is
 * the lifetime plan. The node sets each plan's price (CAPPZ's node: 0.25 XRP a month, 1 XRP a year).
 */
export type DeadmanPlanId = 'month' | 'year';
export const DEADMAN_PLANS: Record<DeadmanPlanId, { days: number; max: number; label: string }> = {
  month: { days: PERIOD_DAYS, max: 12, label: 'Monthly' },
  year: { days: 365, max: 100, label: 'Yearly' },
};
/** The lifetime plan: 100 years paid at once. */
export const LIFETIME_YEARS = 100;
export interface DeadmanPayment { plan: DeadmanPlanId; count: number }
export type DeadmanPrices = Record<DeadmanPlanId, number>;
export const isDeadmanPlan = (x: unknown): x is DeadmanPlanId => x === 'month' || x === 'year';

/** The plan and count a node input asks for: `{plan, count}`, or the older `{periods}` (months). Default one month. */
export function deadmanPaymentOf(x: { plan?: unknown; count?: unknown; periods?: unknown }): DeadmanPayment {
  if (x.plan !== undefined) return { plan: x.plan as DeadmanPlanId, count: (x.count as number | undefined) ?? 1 };
  return { plan: 'month', count: (x.periods as number | undefined) ?? 1 };
}
/** Null when the plan and count are acceptable. */
export function deadmanPaymentProblem(x: { plan?: unknown; count?: unknown; periods?: unknown }): string | null {
  if (x.plan !== undefined && !isDeadmanPlan(x.plan)) return 'plan: "month" or "year".';
  if (x.plan !== undefined && x.periods !== undefined) return 'Send plan and count, or periods (months), not both.';
  const p = deadmanPaymentOf(x); const plan = DEADMAN_PLANS[p.plan];
  if (!(Number.isInteger(p.count) && p.count >= 1 && p.count <= plan.max)) return `${x.plan !== undefined ? 'count' : 'periods'}: 1 to ${plan.max} (${p.plan === 'month' ? `${plan.days} days` : 'a year'} each).`;
  return null;
}
export const paidDaysOf = (p: DeadmanPayment) => DEADMAN_PLANS[p.plan].days * p.count;
/** What the payment costs at a node's prices (XRP, six decimals). */
export const deadmanPriceOf = (prices: DeadmanPrices, p: DeadmanPayment) => Number((prices[p.plan] * p.count).toFixed(6));
const PIN_ITERATIONS = 310_000;
export const MAX_TRUSTEES = 10;

const te = new TextEncoder();
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const unhex = (h: string) => Uint8Array.from(h.match(/../g) ?? [], (x) => parseInt(x, 16));
const b64 = (u: Uint8Array) => { let s = ''; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000)); return btoa(s); };
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const buf = (u: Uint8Array) => u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength) as ArrayBuffer;

// ─── The policy (what the node watches) ──────────────────────────

export interface DeadmanTrustee {
  id: string;
  label?: string;
  /** The trustee's encryption key (hex: P-256 point, or point ‖ ML-KEM-768 key), e.g. from their wallet's key declaration. */
  encryptionKey: string;
  /** Their own https webhooks (or an ntfy topic URL) for duress, trigger and lapse alerts. */
  notify?: string[];
}

/** Hex length of a hybrid (P-256 point ‖ ML-KEM-768) encryption key: the only kind a switch accepts. */
export const HYBRID_KEY_HEX_LENGTH = 130 + 2368;
export const isHybridKeyHex = (k: string) => typeof k === 'string' && k.length === HYBRID_KEY_HEX_LENGTH && HEX.test(k) && k.startsWith('04');

export interface DeadmanHandover {
  /** The account whose control passes (the owner's, or another the owner signs for). */
  account: string;
  /** The heir's account: it becomes the account's regular key on trigger. */
  heir: string;
  ticketSequence: number;
  /** SHA-256 of the signed blob, so anyone can match what the node submits. */
  blobSha256: string;
  /** The signed SetRegularKey on that Ticket (hex blob), sealed to the node's release key. */
  blob: CompactSealedBox;
}

export interface DeadmanEscrow {
  /** EscrowCreate sequence on the owner's account (OfferSequence for EscrowFinish). */
  sequence: number;
  destination: string;
  amountDrops: string;
  /** PREIMAGE-SHA-256 crypto-condition, hex (what the ledger holds). */
  condition: string;
  /** The 32-byte preimage, sealed to the node's release key; published on trigger. */
  preimage: CompactSealedBox;
}

export interface DeadmanPolicy {
  v: 1; kind: 'cappz.deadman.switch';
  switchId: string;
  network: DeadmanNetwork;
  /** The owner's XRPL account: only transactions it signed arm, check in or cancel. */
  owner: string;
  /** The node watching, and its release key for this switch (GET <node>/deadman/release-key/<switchId>). */
  node: { base: string; releaseKey: string };
  checkInDays: number;
  graceDays: number;
  warnDays: number;
  threshold: number;
  trustees: DeadmanTrustee[];
  /** The owner's own webhooks: warnings, an unrecognised check-in, payment ending. Never told about duress. */
  ownerNotify: string[];
  duress: 'none' | 'alert' | 'alert-and-release';
  /** The PIN-derived keys the node checks tags with, sealed to the node's release key. */
  verifiers: CompactSealedBox;
  /** One inner box per trustee (sealed to that trustee), each sealed again to the node (outer). */
  shares: Array<{ trusteeId: string; x: number; outer: CompactSealedBox }>;
  /** The encrypted content stored on the node (uploaded after the job opens), or null for alerts only. */
  content: { sha256: string; bytes: number } | null;
  escrows: DeadmanEscrow[];
  /** Accounts whose control passes to an heir on trigger (pre-signed SetRegularKey on a Ticket). */
  handovers?: DeadmanHandover[];
  /** Email addresses for alerts, sealed to the node (opened only to send): {owner: [...], trustees: {id: [...]}}. */
  contacts?: CompactSealedBox;
  /** A note shown to trustees with the release (plain text, public on release). */
  message?: string;
  createdAt: string;
}

export const policyHashOf = (p: DeadmanPolicy) => sha256HexOf(canonicalJson(p));
export const switchTagOf = (switchId: string) => hex(sha256(te.encode(`cappz-deadman|${switchId}`))).slice(0, 16);
export const newSwitchId = () => `dms-${hex(crypto.getRandomValues(new Uint8Array(8)))}`;

const https = (u: string) => { try { const x = new URL(u); return x.protocol === 'https:' || ['localhost', '127.0.0.1'].includes(x.hostname); } catch { return false; } };
const sealedProblem = (b: unknown) => { const x = b as CompactSealedBox | null; return !x || typeof x !== 'object' || typeof x.epk !== 'string' || typeof x.ct !== 'string' || typeof x.iv !== 'string'; };

/** The node's check of a policy (also the CLI's, before anything is paid). Null when acceptable. */
export function policyProblem(p: unknown, o: { network: DeadmanNetwork; releaseKey?: string; periods?: number; paidDays?: number } ): string | null {
  const x = (p ?? {}) as DeadmanPolicy;
  if (x.v !== 1 || x.kind !== 'cappz.deadman.switch') return 'Not a cappz.deadman.switch policy (v 1).';
  if (!SWITCH_ID.test(String(x.switchId))) return 'switchId must be dms-<16 hex>.';
  if (x.network !== o.network) return `This node watches ${o.network}; the policy is for ${String(x.network)}.`;
  if (!R_ADDRESS.test(String(x.owner))) return 'owner must be an XRPL r-address.';
  if (!x.node || typeof x.node.base !== 'string' || !isHybridKeyHex(x.node.releaseKey)) return 'node must be {base, releaseKey (hybrid P-256 + ML-KEM-768)}.';
  if (o.releaseKey && x.node.releaseKey !== o.releaseKey) return 'The policy is sealed to another release key than this node gives for this switch: get it again (GET /deadman/release-key/<switchId>).';
  for (const [k, lo, hi] of [['checkInDays', 1, 365], ['graceDays', 0, 90], ['warnDays', 0, 90]] as const) if (!(Number.isInteger(x[k]) && x[k] >= lo && x[k] <= hi)) return `${k} must be a whole number of days, ${lo} to ${hi}.`;
  if (x.warnDays >= x.checkInDays) return 'warnDays must be shorter than checkInDays.';
  const paidDays = o.paidDays ?? (o.periods !== undefined ? o.periods * PERIOD_DAYS : undefined);
  if (paidDays !== undefined && x.checkInDays + x.graceDays > paidDays + LAPSE_GRACE_DAYS) return `checkInDays + graceDays (${x.checkInDays + x.graceDays}) must fit in the paid time plus the ${LAPSE_GRACE_DAYS}-day lapse grace (${paidDays + LAPSE_GRACE_DAYS} days): pay for longer, or shorten them, so the switch can trigger at least once.`;
  if (!Array.isArray(x.trustees) || x.trustees.length < 1 || x.trustees.length > MAX_TRUSTEES) return `1 to ${MAX_TRUSTEES} trustees.`;
  if (new Set(x.trustees.map((t) => t.id)).size !== x.trustees.length) return 'Trustee ids must differ.';
  for (const t of x.trustees) {
    if (typeof t.id !== 'string' || !/^[A-Za-z0-9._-]{1,40}$/.test(t.id)) return 'A trustee id is 1–40 letters, digits, . _ -.';
    if (!isHybridKeyHex(t.encryptionKey)) return `Trustee ${t.id}: encryptionKey must be a quantum-safe hybrid key (P-256 + ML-KEM-768, ${HYBRID_KEY_HEX_LENGTH} hex). A P-256-only key is refused: the trustee updates their wallet (or uses an inheritance code).`;
    if ((t.notify ?? []).some((u) => !https(u)) || (t.notify ?? []).length > 5) return `Trustee ${t.id}: up to 5 https webhooks.`;
  }
  if (!(Number.isInteger(x.threshold) && x.threshold >= 1 && x.threshold <= x.trustees.length)) return 'threshold must be 1 to the number of trustees.';
  if (!Array.isArray(x.ownerNotify) || x.ownerNotify.length > 5 || x.ownerNotify.some((u) => !https(u))) return 'ownerNotify: up to 5 https webhooks.';
  if (!['none', 'alert', 'alert-and-release'].includes(x.duress)) return 'duress must be none, alert or alert-and-release.';
  if (sealedProblem(x.verifiers)) return 'verifiers must be a sealed box.';
  if (!Array.isArray(x.shares) || x.shares.length !== x.trustees.length) return 'One share per trustee.';
  const xs = new Set<number>();
  for (const s of x.shares) {
    if (!x.trustees.some((t) => t.id === s.trusteeId) || !(Number.isInteger(s.x) && s.x >= 1 && s.x <= 255) || xs.has(s.x) || sealedProblem(s.outer)) return 'Each share is {trusteeId, x (distinct, 1–255), outer (sealed box)} for a listed trustee.';
    xs.add(s.x);
  }
  if (x.content !== null && (!x.content || !/^[0-9a-f]{64}$/.test(x.content.sha256) || !(Number.isInteger(x.content.bytes) && x.content.bytes > 0))) return 'content must be null or {sha256, bytes}.';
  if (!Array.isArray(x.escrows) || x.escrows.length > 10) return 'escrows: up to 10.';
  for (const e of x.escrows) if (!(Number.isInteger(e.sequence) && e.sequence > 0) || !R_ADDRESS.test(e.destination) || !/^\d+$/.test(e.amountDrops) || !/^A0258020[0-9A-F]{64}810120$/i.test(e.condition) || sealedProblem(e.preimage)) return 'Each escrow is {sequence, destination, amountDrops, condition (PREIMAGE-SHA-256, hex), preimage (sealed)}.';
  const hs = x.handovers ?? [];
  if (!Array.isArray(hs) || hs.length > 10) return 'handovers: up to 10.';
  for (const h of hs) if (!R_ADDRESS.test(h.account) || !R_ADDRESS.test(h.heir) || h.account === h.heir || !(Number.isInteger(h.ticketSequence) && h.ticketSequence > 0) || !/^[0-9a-f]{64}$/.test(h.blobSha256) || sealedProblem(h.blob)) return 'Each handover is {account, heir (another account), ticketSequence, blobSha256, blob (sealed)}.';
  if (new Set(hs.map((h) => h.account)).size !== hs.length) return 'One handover per account.';
  if (x.contacts !== undefined && sealedProblem(x.contacts)) return 'contacts must be a sealed box.';
  if (x.message !== undefined && (typeof x.message !== 'string' || x.message.length > 2000)) return 'message: up to 2000 characters.';
  if (typeof x.createdAt !== 'string' || !Number.isFinite(Date.parse(x.createdAt))) return 'createdAt must be an ISO time.';
  return null;
}

// ─── PIN tags (owner's computer; checked by the node) ────────────

/** The key a PIN gives for one switch. PBKDF2-SHA256, salted with the switch id; the PIN itself is never stored. */
export async function pinKey(pin: string, switchId: string): Promise<string> {
  if (pin.length < 4) throw new Error('Use a PIN of at least 4 characters.');
  const k = await crypto.subtle.importKey('raw', buf(te.encode(pin.normalize('NFKC'))), 'PBKDF2', false, ['deriveBits']);
  return hex(new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: buf(te.encode(`cappz-deadman/v1|${switchId}`)), iterations: PIN_ITERATIONS }, k, 256)));
}
const mac = (keyHex: string, text: string) => hex(hmac(sha256, unhex(keyHex), te.encode(text))).slice(0, 32);

export type MemoAction = 'arm' | 'ck' | 'off';
export interface ParsedMemo { action: MemoAction; tag: string; policyHash?: string; nonce?: string; mac?: string }

/** The memo text for an AccountSet: arm (policy hash), check-in or cancel (nonce + PIN tag). */
export async function memoFor(action: MemoAction, switchId: string, o: { policyHash?: string; pinKeyHex?: string }): Promise<string> {
  const tag = switchTagOf(switchId);
  if (action === 'arm') { if (!o.policyHash) throw new Error('arm needs the policy hash'); return `arm1 ${tag} ${o.policyHash}`; }
  if (!o.pinKeyHex) throw new Error('a check-in or cancel needs the PIN key');
  const nonce = hex(crypto.getRandomValues(new Uint8Array(8)));
  return `${action}1 ${tag} ${nonce} ${mac(o.pinKeyHex, `${action}1|${switchId}|${nonce}`)}`;
}

export function parseMemo(text: string): ParsedMemo | null {
  const p = text.trim().split(' ');
  if (p[0] === 'arm1' && p.length === 3 && /^[0-9a-f]{16}$/.test(p[1]) && /^[0-9a-f]{64}$/.test(p[2])) return { action: 'arm', tag: p[1], policyHash: p[2] };
  if ((p[0] === 'ck1' || p[0] === 'off1') && p.length === 4 && /^[0-9a-f]{16}$/.test(p[1]) && /^[0-9a-f]{16}$/.test(p[2]) && /^[0-9a-f]{32}$/.test(p[3])) return { action: p[0] === 'ck1' ? 'ck' : 'off', tag: p[1], nonce: p[2], mac: p[3] };
  return null;
}

/** Which PIN made a check-in or cancel tag: the normal one, the duress one, or neither. */
export function tagMatches(m: ParsedMemo, switchId: string, v: { checkIn: string; duress?: string }): 'normal' | 'duress' | 'unrecognised' {
  const text = `${m.action}1|${switchId}|${m.nonce}`;
  if (m.mac === mac(v.checkIn, text)) return 'normal';
  if (v.duress && m.mac === mac(v.duress, text)) return 'duress';
  return 'unrecognised';
}

/** AccountSet carrying one deadman memo (sign and submit with the owner's wallet). */
export function memoTransaction(owner: string, memo: string): Record<string, unknown> {
  const h = (s: string) => hex(te.encode(s)).toUpperCase();
  return { TransactionType: 'AccountSet', Account: owner, Memos: [{ Memo: { MemoType: h(DEADMAN_MEMO_TYPE), MemoData: h(memo) } }] };
}

/** The deadman memos of validated transactions from account_tx (api_version 2 rows), oldest first. */
export function memosFromAccountTx(rows: ReadonlyArray<{ hash?: string; tx_json?: Record<string, unknown>; meta?: { TransactionResult?: string } | string; close_time_iso?: string; ledger_index?: number; validated?: boolean }>, owner: string) {
  const type = hex(te.encode(DEADMAN_MEMO_TYPE)).toUpperCase();
  const out: Array<{ hash: string; at: number; ledgerIndex: number; memo: ParsedMemo }> = [];
  for (const r of rows) {
    const tx = r.tx_json; const meta = typeof r.meta === 'object' ? r.meta : undefined;
    if (!tx || r.validated === false || tx.Account !== owner || meta?.TransactionResult !== 'tesSUCCESS') continue;
    for (const m of (tx.Memos as Array<{ Memo?: { MemoType?: string; MemoData?: string } }> | undefined) ?? []) {
      if (String(m.Memo?.MemoType ?? '').toUpperCase() !== type || !m.Memo?.MemoData) continue;
      const parsed = parseMemo(new TextDecoder().decode(unhex(m.Memo.MemoData.toLowerCase())));
      const at = Date.parse(String(r.close_time_iso ?? ''));
      if (parsed && Number.isFinite(at)) out.push({ hash: String(r.hash), at, ledgerIndex: Number(r.ledger_index ?? 0), memo: parsed });
    }
  }
  return out.sort((a, b) => a.ledgerIndex - b.ledgerIndex || a.at - b.at);
}

// ─── State (node; also the owner's and trustees' view) ───────────

export type DeadmanEventKind = 'armed' | 'checked-in' | 'duress' | 'cancelled' | 'duress-cancel' | 'unrecognised';
export interface DeadmanEvent { kind: DeadmanEventKind; at: number; hash: string; ledgerIndex: number }

/** Classify the switch's memos: only the owner's validated transactions, only after the arm with this policy hash. */
export function eventsOf(memos: ReturnType<typeof memosFromAccountTx>, switchId: string, policyHash: string, v: { checkIn: string; duress?: string }): DeadmanEvent[] {
  const tag = switchTagOf(switchId); const out: DeadmanEvent[] = []; let armed = false;
  for (const m of memos) {
    if (m.memo.tag !== tag) continue;
    const base = { at: m.at, hash: m.hash, ledgerIndex: m.ledgerIndex };
    if (m.memo.action === 'arm') { if (!armed && m.memo.policyHash === policyHash) { armed = true; out.push({ kind: 'armed', ...base }); } continue; }
    if (!armed) continue;
    const who = tagMatches(m.memo, switchId, v);
    out.push({ kind: who === 'unrecognised' ? 'unrecognised' : m.memo.action === 'ck' ? (who === 'duress' ? 'duress' : 'checked-in') : (who === 'duress' ? 'duress-cancel' : 'cancelled'), ...base });
  }
  return out;
}

export type DeadmanState = 'pending' | 'armed' | 'warning' | 'grace' | 'triggered' | 'cancelled' | 'lapsed';
export interface DeadmanStatus {
  state: DeadmanState;
  /** What anyone may see: a duress cancel shows as cancelled, a duress check-in as a check-in. */
  publicState: DeadmanState;
  armedAt: number | null; lastCheckIn: DeadmanEvent | null;
  deadline: number | null; warnFrom: number | null; triggerAt: number | null;
  paidUntil: number | null; lapseAt: number | null;
  /** Whether a trigger due now (no more check-ins) would still fall inside paid time + lapse grace. */
  covered: boolean;
  triggeredBy: 'deadline' | 'duress' | null;
  duress: DeadmanEvent[]; unrecognised: DeadmanEvent[];
}

/**
 * The state at ledger time `now` (the close time of the latest validated ledger). Rules:
 *   deadline = last check-in (normal or duress) or the arm + checkInDays; trigger = deadline + graceDays;
 *   a normal cancel before the trigger ends it; a duress cancel is public 'cancelled' but the switch runs on;
 *   duress with 'alert-and-release' triggers at once; events after paidUntil + lapse grace are ignored and the
 *   switch lapses then unless a trigger fell due first.
 */
export function deadmanStatus(p: Pick<DeadmanPolicy, 'checkInDays' | 'graceDays' | 'warnDays' | 'duress'>, events: readonly DeadmanEvent[], o: { now: number; paidUntil: number | null }): DeadmanStatus {
  const lapseAt = o.paidUntil === null ? null : o.paidUntil + LAPSE_GRACE_DAYS * DAY;
  const s: DeadmanStatus = { state: 'pending', publicState: 'pending', armedAt: null, lastCheckIn: null, deadline: null, warnFrom: null, triggerAt: null, paidUntil: o.paidUntil, lapseAt, covered: false, triggeredBy: null, duress: [], unrecognised: [] };
  const armed = events.find((e) => e.kind === 'armed');
  if (!armed || o.paidUntil === null) return s;
  s.armedAt = armed.at; let base = armed.at; let publicCancelled = false;
  const times = (b: number) => { s.deadline = b + p.checkInDays * DAY; s.warnFrom = s.deadline - p.warnDays * DAY; s.triggerAt = s.deadline + p.graceDays * DAY; };
  times(base);
  for (const e of events) {
    if (e.kind === 'armed') continue;
    if (e.at >= s.triggerAt! || (lapseAt !== null && e.at > lapseAt)) break; // already due, or no longer watched
    if (e.kind === 'unrecognised') { s.unrecognised.push(e); continue; }
    if (e.kind === 'cancelled') { s.state = 'cancelled'; s.publicState = 'cancelled'; return finish(); }
    if (e.kind === 'duress' || e.kind === 'duress-cancel') {
      s.duress.push(e);
      if (e.kind === 'duress-cancel') publicCancelled = true;
      if (p.duress === 'alert-and-release') { s.state = 'triggered'; s.triggeredBy = 'duress'; s.triggerAt = e.at; s.publicState = publicCancelled ? 'cancelled' : 'triggered'; return finish(); }
    }
    if (e.kind === 'checked-in' || e.kind === 'duress') { base = e.at; s.lastCheckIn = e; times(base); }
  }
  const dueAt = s.triggerAt!;
  if (dueAt <= o.now && (lapseAt === null || dueAt <= lapseAt)) { s.state = 'triggered'; s.triggeredBy = 'deadline'; }
  else if (lapseAt !== null && o.now > lapseAt) s.state = 'lapsed';
  else if (o.now >= s.deadline!) s.state = 'grace';
  else if (o.now >= s.warnFrom!) s.state = 'warning';
  else s.state = 'armed';
  s.publicState = publicCancelled && s.state !== 'triggered' ? 'cancelled' : s.state;
  return finish();
  function finish() { s.covered = lapseAt !== null && s.triggerAt !== null && s.triggerAt <= lapseAt; return s; }
}

// ─── Node release key (derived, nothing per switch stored) ───────

/** The node's per-switch release key: P-256 + ML-KEM-768 derived from the node secret, so the same switch always gets the same key. */
export async function releaseKeyFor(secret: string, network: DeadmanNetwork, switchId: string): Promise<{ publicKey: string; privateKey: BoxJwk }> {
  if (!secret || secret.length < 32) throw new Error('CAPPZ_DEADMAN_SECRET must be at least 32 characters.');
  const seed = hmac(sha256, te.encode(secret), te.encode(`cappz-deadman/v1|${network}|${switchId}`));
  const pq = hmac(sha256, seed, te.encode('ml-kem-768'));
  const k = await walletEncryptionKey(seed, { pqSeed: pq });
  return { publicKey: k.publicKey, privateKey: k.privateKey };
}

// ─── Building a switch (owner's computer) ────────────────────────

export interface DeadmanContentInput { name: string; type?: string; bytes: Uint8Array }

/** Content packaging inside the ciphertext: 4-byte header length, header JSON, file bytes. */
function pack(c: DeadmanContentInput): Uint8Array {
  const h = te.encode(JSON.stringify({ name: c.name.slice(0, 200), type: c.type ?? 'application/octet-stream' }));
  const out = new Uint8Array(4 + h.length + c.bytes.length);
  new DataView(out.buffer).setUint32(0, h.length); out.set(h, 4); out.set(c.bytes, 4 + h.length);
  return out;
}
function unpack(b: Uint8Array): { name: string; type: string; bytes: Uint8Array } {
  const n = new DataView(b.buffer, b.byteOffset).getUint32(0);
  const h = JSON.parse(new TextDecoder().decode(b.subarray(4, 4 + n))) as { name: string; type: string };
  return { ...h, bytes: b.slice(4 + n) };
}

/** PREIMAGE-SHA-256 crypto-condition and fulfillment (RFC draft-thomas-crypto-conditions; what XRPL escrows use). */
export function preimageCondition(preimage: Uint8Array): { condition: string; fulfillment: string } {
  if (preimage.length !== 32) throw new Error('Use a 32-byte preimage.');
  return { condition: `A0258020${hex(sha256(preimage)).toUpperCase()}810120`, fulfillment: `A0228020${hex(preimage).toUpperCase()}` };
}

export interface BuildSwitchInput {
  switchId: string; network: DeadmanNetwork; owner: string;
  node: { base: string; releaseKey: string };
  checkInDays: number; graceDays: number; warnDays: number;
  threshold: number; trustees: DeadmanTrustee[]; ownerNotify: string[];
  pin: string; duressPin?: string; duress?: DeadmanPolicy['duress'];
  content?: DeadmanContentInput; message?: string;
  /** Escrows already created on the ledger with conditions from preimageCondition, and their preimages. */
  escrows?: Array<Omit<DeadmanEscrow, 'preimage'> & { preimage: Uint8Array }>;
  /** Signed SetRegularKey blobs on Tickets (handoverTransaction, signed without submitting). */
  handovers?: Array<{ account: string; heir: string; ticketSequence: number; blobHex: string }>;
  /** Alert emails, sealed to the node: the owner's and each trustee's (by id). Never told the secret. */
  emails?: { owner?: string[]; trustees?: Record<string, string[]> };
  now?: string;
}

/** Everything the owner sends: the policy (for the job) and the content ciphertext (uploaded after), plus the policy hash to arm with. */
export async function buildSwitch(i: BuildSwitchInput): Promise<{ policy: DeadmanPolicy; policyHash: string; ciphertext: Uint8Array | null }> {
  if (i.duressPin && i.duressPin === i.pin) throw new Error('The duress PIN must differ from the check-in PIN.');
  if (!isHybridKeyHex(i.node.releaseKey)) throw new Error('The node\'s release key is not quantum-safe (hybrid); use another node.');
  for (const t of i.trustees) if (!isHybridKeyHex(t.encryptionKey)) throw new Error(`Trustee ${t.id}'s key is not quantum-safe (P-256 + ML-KEM-768). Ask them for an updated key, or give them an inheritance code instead.`);
  const checkIn = await pinKey(i.pin, i.switchId);
  const duress = i.duressPin ? await pinKey(i.duressPin, i.switchId) : undefined;
  const verifiers = await sealBytesTo(i.node.releaseKey, te.encode(JSON.stringify({ checkIn, ...(duress ? { duress } : {}) })));
  const dataKey = await newContentKey();
  let ciphertext: Uint8Array | null = null;
  if (i.content) ciphertext = te.encode(JSON.stringify(await encryptBytes(dataKey, pack(i.content))));
  const split = splitSecret(unb64(dataKey), i.trustees.length, i.threshold);
  const shares = await Promise.all(i.trustees.map(async (t, n) => {
    const inner = await sealBytesTo(t.encryptionKey, te.encode(JSON.stringify({ switchId: i.switchId, trusteeId: t.id, x: split[n].x, y: hex(split[n].y), threshold: i.threshold })));
    return { trusteeId: t.id, x: split[n].x, outer: await sealBytesTo(i.node.releaseKey, te.encode(JSON.stringify(inner))) };
  }));
  for (const s of split) s.y.fill(0);
  const escrows = await Promise.all((i.escrows ?? []).map(async (e) => {
    if (preimageCondition(e.preimage).condition !== e.condition.toUpperCase()) throw new Error(`Escrow ${e.sequence}: the preimage does not match its condition.`);
    return { sequence: e.sequence, destination: e.destination, amountDrops: e.amountDrops, condition: e.condition.toUpperCase(), preimage: await sealBytesTo(i.node.releaseKey, te.encode(hex(e.preimage))) };
  }));
  const handovers = await Promise.all((i.handovers ?? []).map(async (h) => {
    const problem = handoverBlobProblem(h.blobHex, h);
    if (problem) throw new Error(problem);
    return { account: h.account, heir: h.heir, ticketSequence: h.ticketSequence, blobSha256: hex(sha256(unhex(h.blobHex.toLowerCase()))), blob: await sealBytesTo(i.node.releaseKey, te.encode(h.blobHex.toUpperCase())) };
  }));
  const emails = i.emails && ((i.emails.owner?.length ?? 0) + Object.values(i.emails.trustees ?? {}).flat().length) > 0 ? i.emails : null;
  if (emails && [...(emails.owner ?? []), ...Object.values(emails.trustees ?? {}).flat()].some((e) => !isEmail(e))) throw new Error('An email address is not valid.');
  const contacts = emails ? await sealBytesTo(i.node.releaseKey, te.encode(JSON.stringify(emails))) : undefined;
  const policy: DeadmanPolicy = {
    v: 1, kind: 'cappz.deadman.switch', switchId: i.switchId, network: i.network, owner: i.owner, node: i.node,
    checkInDays: i.checkInDays, graceDays: i.graceDays, warnDays: i.warnDays, threshold: i.threshold, trustees: i.trustees,
    ownerNotify: i.ownerNotify, duress: duress ? (i.duress ?? 'alert') : 'none', verifiers, shares,
    content: ciphertext ? { sha256: hex(sha256(ciphertext)), bytes: ciphertext.length } : null, escrows,
    ...(handovers.length ? { handovers } : {}), ...(contacts ? { contacts } : {}),
    ...(i.message ? { message: i.message } : {}), createdAt: i.now ?? new Date().toISOString(),
  };
  return { policy, policyHash: await policyHashOf(policy), ciphertext };
}

// ─── Node: open what it may open ─────────────────────────────────

export async function openVerifiers(p: DeadmanPolicy, releasePrivateKey: BoxJwk): Promise<{ checkIn: string; duress?: string }> {
  return JSON.parse(new TextDecoder().decode(await openBytesWith(releasePrivateKey, p.verifiers)));
}

export interface DeadmanRelease {
  switchId: string;
  /** Per trustee: the inner box, which only that trustee's key opens. */
  shares: Array<{ trusteeId: string; x: number; inner: CompactSealedBox }>;
  escrows: Array<{ owner: string; sequence: number; destination: string; amountDrops: string; condition: string; fulfillment: string }>;
  /** The signed handovers, published so anyone can submit one again; the node submits each on trigger. */
  handovers?: Array<{ account: string; heir: string; ticketSequence: number; blob: string; blobSha256: string }>;
  threshold: number; contentSha256: string | null; message: string | null;
}

/** On trigger: strip the outer layer only. The node learns nothing it could open. */
export async function releaseOf(p: DeadmanPolicy, releasePrivateKey: BoxJwk): Promise<DeadmanRelease> {
  const dec = new TextDecoder();
  return {
    switchId: p.switchId, threshold: p.threshold, contentSha256: p.content?.sha256 ?? null, message: p.message ?? null,
    shares: await Promise.all(p.shares.map(async (s) => ({ trusteeId: s.trusteeId, x: s.x, inner: JSON.parse(dec.decode(await openBytesWith(releasePrivateKey, s.outer))) as CompactSealedBox }))),
    handovers: await Promise.all((p.handovers ?? []).map(async (h) => ({ account: h.account, heir: h.heir, ticketSequence: h.ticketSequence, blobSha256: h.blobSha256, blob: dec.decode(await openBytesWith(releasePrivateKey, h.blob)) }))),
    escrows: await Promise.all(p.escrows.map(async (e) => ({ owner: p.owner, sequence: e.sequence, destination: e.destination, amountDrops: e.amountDrops, condition: e.condition, fulfillment: preimageCondition(unhex(dec.decode(await openBytesWith(releasePrivateKey, e.preimage)))).fulfillment }))),
  };
}

// ─── Trustees ────────────────────────────────────────────────────

export interface OpenedShare { switchId: string; trusteeId: string; x: number; y: string; threshold: number }

export async function openShare(r: DeadmanRelease, trusteeId: string, encryptionPrivateKey: JsonWebKey): Promise<OpenedShare> {
  const s = r.shares.find((x) => x.trusteeId === trusteeId);
  if (!s) throw new Error(`No share for trustee ${trusteeId} in this release.`);
  const o = JSON.parse(new TextDecoder().decode(await openBytesWith(encryptionPrivateKey, s.inner))) as OpenedShare;
  if (o.switchId !== r.switchId || o.x !== s.x || o.trusteeId !== trusteeId) throw new Error('The share does not belong to this switch and trustee.');
  return o;
}

/** Pass an opened share to a co-trustee, sealed to their encryption key. */
export const sealShareFor = (s: OpenedShare, coTrusteeKeyHex: string) => {
  if (!isHybridKeyHex(coTrusteeKeyHex.toLowerCase())) throw new Error('That key is not quantum-safe (P-256 + ML-KEM-768); a share is never sealed to a weaker key.');
  return sealBytesTo(coTrusteeKeyHex.toLowerCase(), te.encode(JSON.stringify(s)));
};
export const openSharedShare = async (box: CompactSealedBox, myPrivateKey: JsonWebKey) => JSON.parse(new TextDecoder().decode(await openBytesWith(myPrivateKey, box))) as OpenedShare;

/** With `threshold` shares: the content, checked against the hash the owner recorded. */
export async function recoverContent(r: DeadmanRelease, shares: readonly OpenedShare[], ciphertext: Uint8Array): Promise<{ name: string; type: string; bytes: Uint8Array }> {
  const mine = [...new Map(shares.filter((s) => s.switchId === r.switchId).map((s) => [s.x, s])).values()];
  if (mine.length < r.threshold) throw new Error(`${mine.length} of the ${r.threshold} shares needed.`);
  if (r.contentSha256 && hex(sha256(ciphertext)) !== r.contentSha256) throw new Error('The content is not the one the owner sealed (SHA-256 differs).');
  const key = combineShares(mine.slice(0, r.threshold).map((s) => ({ x: s.x, y: unhex(s.y) })));
  const plain = await decryptBytes(b64(key), JSON.parse(new TextDecoder().decode(ciphertext)));
  key.fill(0);
  return unpack(plain);
}

/** EscrowFinish for a released escrow: anyone may submit it; the XRP goes to the fixed destination. */
export function escrowFinishTransaction(account: string, e: DeadmanRelease['escrows'][number]): Record<string, unknown> {
  return { TransactionType: 'EscrowFinish', Account: account, Owner: e.owner, OfferSequence: e.sequence, Condition: e.condition, Fulfillment: e.fulfillment };
}

/** EscrowCreate for a switch beneficiary (owner signs). CancelAfter in seconds since the Ripple epoch. */
export function escrowCreateTransaction(owner: string, destination: string, amountDrops: string, condition: string, cancelAfterUnix: number): Record<string, unknown> {
  return { TransactionType: 'EscrowCreate', Account: owner, Destination: destination, Amount: amountDrops, Condition: condition, CancelAfter: Math.floor(cancelAfterUnix) - 946_684_800 };
}

// ─── Inheritance: account handover on a Ticket ───────────────────

/** One Ticket on the account; its sequence is this transaction's Sequence + 1. */
export const ticketCreateTransaction = (account: string): Record<string, unknown> => ({ TransactionType: 'TicketCreate', Account: account, TicketCount: 1 });

/**
 * The handover to sign now and submit only on trigger: SetRegularKey(heir) on a Ticket, with a fixed fee and no
 * LastLedgerSequence, so it stays valid until the Ticket is used. Sign it WITHOUT submitting (a wallet that
 * submits as it signs, such as Crossmark, would hand the account over at once).
 */
export const handoverTransaction = (account: string, heir: string, ticketSequence: number, feeDrops = '5000'): Record<string, unknown> =>
  ({ TransactionType: 'SetRegularKey', Account: account, RegularKey: heir, TicketSequence: ticketSequence, Sequence: 0, Fee: feeDrops, Flags: 0 });

/** Revoke a handover: use its Ticket for a no-op, so the signed blob can never apply. */
export const burnTicketTransaction = (account: string, ticketSequence: number): Record<string, unknown> =>
  ({ TransactionType: 'AccountSet', Account: account, TicketSequence: ticketSequence, Sequence: 0 });

/** The signed blob is exactly the handover it claims: SetRegularKey of `account` to `heir` on that Ticket, no expiry, signed. */
export function handoverBlobProblem(blobHex: string, h: { account: string; heir: string; ticketSequence: number }): string | null {
  let tx: Record<string, unknown>;
  try { tx = decode(blobHex.toUpperCase()) as Record<string, unknown>; } catch { return 'The handover is not a signed XRPL transaction.'; }
  if (tx.TransactionType !== 'SetRegularKey' || tx.Account !== h.account || tx.RegularKey !== h.heir) return `The handover must be SetRegularKey of ${h.account} to ${h.heir}.`;
  if (tx.TicketSequence !== h.ticketSequence || Number(tx.Sequence ?? 0) !== 0) return `The handover must use Ticket ${h.ticketSequence} (Sequence 0).`;
  if (tx.LastLedgerSequence !== undefined) return 'The handover must have no LastLedgerSequence, or it expires within minutes.';
  if (!tx.TxnSignature && !tx.Signers) return 'The handover is not signed.';
  return null;
}

/**
 * Will the handover still apply? Reads account_info (account_data) and the account's Ticket objects. Problems: the
 * Ticket is gone (used or revoked), or the key that signed it can no longer sign (master key disabled, or the
 * regular key changed since).
 */
export function handoverHealth(blobHex: string, accountData: { Flags?: number; RegularKey?: string } | null, ticketSequences: readonly number[]): string | null {
  const tx = decode(blobHex.toUpperCase()) as Record<string, unknown>;
  if (!accountData) return `The account ${String(tx.Account)} no longer exists on the ledger.`;
  if (!ticketSequences.includes(Number(tx.TicketSequence))) return `Ticket ${String(tx.TicketSequence)} on ${String(tx.Account)} is gone (used or revoked): the handover can no longer apply. Make a new one.`;
  if (typeof tx.SigningPubKey === 'string' && tx.SigningPubKey) {
    const signer = deriveAddress(tx.SigningPubKey);
    const masterDisabled = ((accountData.Flags ?? 0) & 0x00100000) !== 0;
    if (signer === tx.Account && masterDisabled) return `The handover was signed with ${String(tx.Account)}'s master key, which is now disabled. Sign a new one with the current key.`;
    if (signer !== tx.Account && accountData.RegularKey !== signer) return `The handover was signed with a regular key the account no longer has. Sign a new one with the current key.`;
  }
  return null;
}

// ─── Inheritance codes (an heir without a wallet) ────────────────

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
/** 160 random bits as 8 groups of 4 (Crockford base32): printed for the heir, e.g. in the will. Never sent to the node. */
export function newInheritanceCode(): string {
  const b = crypto.getRandomValues(new Uint8Array(20)); let bits = 0, val = 0, out = '';
  for (const x of b) { val = (val << 8) | x; bits += 8; while (bits >= 5) { out += CROCKFORD[(val >>> (bits - 5)) & 31]; bits -= 5; } }
  return out.match(/.{4}/g)!.join('-');
}
const normCode = (c: string) => c.toUpperCase().replace(/[^0-9A-Z]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');

/** The quantum-safe (P-256 + ML-KEM-768) key pair an inheritance code gives for one trustee of one switch. */
export async function heirKeyFromCode(code: string, switchId: string, trusteeId: string): Promise<{ publicKey: string; privateKey: BoxJwk }> {
  const c = normCode(code);
  if (c.length !== 32) throw new Error('An inheritance code has 32 letters and digits (8 groups of 4).');
  const k = await crypto.subtle.importKey('raw', buf(te.encode(c)), 'PBKDF2', false, ['deriveBits']);
  const seed = new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: buf(te.encode(`cappz-deadman-heir/v1|${switchId}|${trusteeId}`)), iterations: 100_000 }, k, 256));
  const kp = await walletEncryptionKey(seed, { pqSeed: hmac(sha256, seed, te.encode('ml-kem-768')) });
  seed.fill(0);
  return { publicKey: kp.publicKey, privateKey: kp.privateKey };
}

/** Linear email check (no backtracking regex): one @, a dot inside the domain, no whitespace, ≤ 254 characters. */
export function isEmail(e: string): boolean {
  const at = e.indexOf('@'); const dom = e.slice(at + 1);
  return e.length <= 254 && at > 0 && at === e.lastIndexOf('@') && !/\s/.test(e) && dom.indexOf('.') > 0 && !dom.endsWith('.');
}

/** Node: the sealed alert emails (opened only to send). */
export async function openContacts(p: DeadmanPolicy, releasePrivateKey: BoxJwk): Promise<{ owner?: string[]; trustees?: Record<string, string[]> }> {
  if (!p.contacts) return {};
  return JSON.parse(new TextDecoder().decode(await openBytesWith(releasePrivateKey, p.contacts)));
}
