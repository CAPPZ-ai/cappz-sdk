/**
 * 16.17.0 — chat sessions on the XRP Ledger: a chat can chain paid actions for a person without
 * holding a key, and the checker holds no state.
 *
 * 1. Open: the person's wallet signs one AccountSet (changes nothing on the account) whose
 *    `cappz/session` memo declares the session: who may be paid (`pay`, 1–5 accounts), the most
 *    that may be paid in all (`cap`, XRP drops) and until when (`until`, at most 7 days).
 * 2. Use: each paid action is a Payment signed by the SAME key (same account and SigningPubKey)
 *    whose memo names the session. Only the key holder can make one; an old signature cannot be
 *    reused, because it covers its own transaction. The chat carries transaction ids only.
 * 3. Check: anyone recomputes the session from the ledger — validated, same signer, in scope,
 *    before `until`, cumulative delivered XRP within `cap`, not closed. Nothing is stored.
 * 4. Close: a later AccountSet from the same account with `{op:'close', session}` ends it.
 *
 * States, never a boolean. A use that breaks a rule is reported with why; the ledger still shows
 * the payment happened (a session limits what a chat should prepare and what a checker accepts,
 * it cannot stop a person's wallet from signing).
 */
import type { LedgerTx, XrplNetwork } from '../xrpl/ledgerCheck';
import { accountTxSince, ledgerTx, parseAnchorRef, xrplRpc, type Rpc } from '../../../packages/cappz-edge-node/agents/ledgerKeyz';

export const SESSION_MEMO_TYPE = 'cappz/session';
export const MAX_SESSION_DAYS = 7;
export const MAX_SESSION_PAYEES = 5;
const DAY = 86_400_000;
const ADDRESS = /^r[1-9A-HJ-NP-Za-km-z]{24,34}$/;
const HASH = /^[0-9A-Fa-f]{64}$/;

export type SessionMemo =
  | { v: 1; op: 'open'; pay: string[]; cap: { currency: 'XRP'; drops: string }; until: string; label?: string; n: string }
  | { v: 1; op: 'use'; session: string }
  | { v: 1; op: 'close'; session: string };

const utf8Hex = (s: string) => Array.from(new TextEncoder().encode(s), (b) => b.toString(16).padStart(2, '0')).join('').toUpperCase();
const memoField = (m: SessionMemo) => ({ Memo: { MemoType: utf8Hex(SESSION_MEMO_TYPE), MemoFormat: utf8Hex('application/json'), MemoData: utf8Hex(JSON.stringify(m)) } });
const xrpToDrops = (xrp: number) => { if (!(xrp > 0) || !Number.isFinite(xrp)) throw new Error('The cap is a positive amount of XRP.'); return String(Math.round(xrp * 1_000_000)); };
export const dropsToXrp = (d: string | bigint) => { const n = BigInt(d); const s = (n < 0n ? -n : n).toString().padStart(7, '0'); return `${n < 0n ? '-' : ''}${s.slice(0, -6)}.${s.slice(-6)}`.replace(/\.?0+$/, ''); };

/** The memo that opens a session. */
export type SessionOpenMemo = Extract<SessionMemo, { op: 'open' }>;
export function sessionOpenMemo(o: { pay: string[]; capXrp: number; hours: number; label?: string; now?: number }): SessionOpenMemo {
  const pay = [...new Set(o.pay)];
  if (!pay.length || pay.length > MAX_SESSION_PAYEES || pay.some((a) => !ADDRESS.test(a))) throw new Error(`Name 1–${MAX_SESSION_PAYEES} XRPL accounts that may be paid.`);
  if (!(o.hours > 0 && o.hours <= MAX_SESSION_DAYS * 24)) throw new Error(`A session lasts at most ${MAX_SESSION_DAYS} days.`);
  const now = o.now ?? Date.now();
  return { v: 1, op: 'open', pay, cap: { currency: 'XRP', drops: xrpToDrops(o.capXrp) }, until: new Date(now + o.hours * 3600_000).toISOString().replace(/\.\d{3}Z$/, 'Z'), ...(o.label ? { label: o.label.slice(0, 80) } : {}), n: crypto.randomUUID().slice(0, 8) };
}

/** The unsigned AccountSet that opens (or closes) a session: no flags, no settings, one memo. */
export function sessionTransaction(account: string, memo: SessionMemo): Record<string, unknown> {
  if (memo.op === 'use') throw new Error('A use is a Payment: see sessionPayment.');
  return { TransactionType: 'AccountSet', Account: account, Memos: [memoField(memo)] };
}

/** A Payment (e.g. a paid agent's prepared stage payment) made a use of the session: the memo is added, nothing else changes. */
export function sessionPayment(payment: Record<string, unknown>, sessionHash: string): Record<string, unknown> {
  if (payment.TransactionType !== 'Payment') throw new Error('Only a Payment can be a use of a session.');
  if (!HASH.test(sessionHash)) throw new Error('The session is the 64-hex hash of its opening transaction.');
  const memos = Array.isArray(payment.Memos) ? payment.Memos : [];
  return { ...payment, Memos: [...memos, memoField({ v: 1, op: 'use', session: sessionHash.toUpperCase() })] };
}

export const sessionCloseMemo = (sessionHash: string): SessionMemo => ({ v: 1, op: 'close', session: sessionHash.toUpperCase() });

/** The session memo of a transaction, or null (strictly decoded: anything else is not ours). */
export function sessionMemoOf(tx: Pick<LedgerTx, 'memos'>): SessionMemo | null {
  for (const m of tx.memos ?? []) {
    if (m.type !== SESSION_MEMO_TYPE) continue;
    try {
      const v = JSON.parse(m.data);
      if (v?.v !== 1) continue;
      if (v.op === 'open' && Array.isArray(v.pay) && v.pay.length >= 1 && v.pay.length <= MAX_SESSION_PAYEES && v.pay.every((a: unknown) => typeof a === 'string' && ADDRESS.test(a))
        && v.cap?.currency === 'XRP' && /^[1-9][0-9]{0,15}$/.test(v.cap?.drops ?? '') && typeof v.until === 'string' && Number.isFinite(Date.parse(v.until))) return v;
      if ((v.op === 'use' || v.op === 'close') && HASH.test(v.session ?? '')) return { v: 1, op: v.op, session: String(v.session).toUpperCase() };
    } catch { /* not ours */ }
  }
  return null;
}

const signerOf = (t: LedgerTx) => String(t.fields?.SigningPubKey ?? '').toUpperCase();

export type UseState = 'accepted' | 'not-validated' | 'failed' | 'not-a-use' | 'wrong-session' | 'wrong-signer' | 'out-of-scope' | 'not-xrp' | 'before-open' | 'after-expiry' | 'after-close' | 'over-cap';
export interface SessionUse { hash: string; state: UseState; because: string; destination: string | null; deliveredDrops: string | null; closeTime: string | null; ledgerIndex: number | null }

export type SessionState = 'active' | 'expired' | 'closed' | 'spent' | 'invalid' | 'unreadable';
export interface SessionCheck {
  ref: string;
  state: SessionState;
  because: string;
  account: string | null;
  signingPubKey: string | null;
  pay: string[];
  until: string | null;
  label: string | null;
  cap: { xrp: string; drops: string } | null;
  spent: { xrp: string; drops: string };
  remaining: { xrp: string; drops: string } | null;
  uses: SessionUse[];
  closedIn: string | null;
  openedAt: string | null;
}

/** Judge one transaction as a use of the session, given what was accepted before it (ledger order). */
function judge(open: LedgerTx, memo: Extract<SessionMemo, { op: 'open' }>, t: LedgerTx, spentBefore: bigint, closedAt: { ledger: number | null; hash: string } | null): SessionUse {
  const base = { hash: t.hash, destination: t.destination, deliveredDrops: t.deliveredDrops, closeTime: t.closeTime, ledgerIndex: t.ledgerIndex };
  const no = (state: UseState, because: string): SessionUse => ({ ...base, state, because });
  if (!t.validated) return no('not-validated', 'not in a validated ledger yet');
  if (t.result !== 'tesSUCCESS') return no('failed', `failed on the ledger (${t.result || 'no result'})`);
  const m = sessionMemoOf(t);
  if (t.type !== 'Payment' || m?.op !== 'use') return no('not-a-use', 'a use is a Payment whose cappz/session memo names the session');
  if (m.session !== open.hash.toUpperCase()) return no('wrong-session', `it names session ${m.session.slice(0, 16)}…`);
  if (t.account !== open.account || !signerOf(t) || signerOf(t) !== signerOf(open)) return no('wrong-signer', 'not signed by the key that opened the session');
  if (open.ledgerIndex !== null && t.ledgerIndex !== null && t.ledgerIndex <= open.ledgerIndex) return no('before-open', 'it is not after the opening transaction');
  if (closedAt && (closedAt.ledger === null || t.ledgerIndex === null || t.ledgerIndex > closedAt.ledger)) return no('after-close', `the session was closed in ${closedAt.hash.slice(0, 16)}…`);
  if (Date.parse(t.closeTime ?? '') >= Date.parse(memo.until)) return no('after-expiry', `the session ended ${memo.until}`);
  if (!t.destination || !memo.pay.includes(t.destination)) return no('out-of-scope', `${t.destination ?? 'no destination'} is not one of the session's payees`);
  if (t.deliveredDrops === null) return no('not-xrp', 'a session pays XRP; this delivered something else');
  if (spentBefore + BigInt(t.deliveredDrops) > BigInt(memo.cap.drops)) return no('over-cap', `it would bring the total to ${dropsToXrp(spentBefore + BigInt(t.deliveredDrops))} XRP, over the cap of ${dropsToXrp(memo.cap.drops)} XRP`);
  return { ...base, state: 'accepted', because: `${dropsToXrp(t.deliveredDrops)} XRP to ${t.destination}` };
}

/** Replay a session from its opening transaction and the account's later transactions. Pure. */
export function evaluateSession(ref: string, open: LedgerTx | null, after: LedgerTx[], now = Date.now()): SessionCheck {
  const empty = { ref, account: null, signingPubKey: null, pay: [], until: null, label: null, cap: null, spent: { xrp: '0', drops: '0' }, remaining: null, uses: [], closedIn: null, openedAt: null };
  if (!open) return { ...empty, state: 'invalid', because: 'no such transaction on that network' };
  if (!open.validated) return { ...empty, state: 'invalid', because: 'the opening transaction is not in a validated ledger' };
  if (open.result !== 'tesSUCCESS') return { ...empty, state: 'invalid', because: `the opening transaction failed (${open.result || 'no result'})` };
  const memo = sessionMemoOf(open);
  if (open.type !== 'AccountSet' || memo?.op !== 'open') return { ...empty, state: 'invalid', because: 'a session opens with an AccountSet carrying a cappz/session open memo' };
  if (!signerOf(open)) return { ...empty, state: 'invalid', because: 'the opening transaction has no single signing key (multi-signed sessions are not supported)' };
  const openedAt = open.closeTime;
  if (Date.parse(memo.until) - Date.parse(openedAt ?? '') > (MAX_SESSION_DAYS * DAY + 3600_000)) return { ...empty, state: 'invalid', because: `the session claims more than ${MAX_SESSION_DAYS} days` };
  const mine = after.filter((t) => t.account === open.account && t.hash.toUpperCase() !== open.hash.toUpperCase())
    .sort((a, b) => (a.ledgerIndex ?? 0) - (b.ledgerIndex ?? 0));
  const close = mine.find((t) => t.validated && t.result === 'tesSUCCESS' && signerOf(t) === signerOf(open) && sessionMemoOf(t)?.op === 'close' && (sessionMemoOf(t) as { session: string }).session === open.hash.toUpperCase()
    && (open.ledgerIndex === null || t.ledgerIndex === null || t.ledgerIndex > open.ledgerIndex));
  const closedAt = close ? { ledger: close.ledgerIndex, hash: close.hash } : null;
  let spent = 0n; const uses: SessionUse[] = [];
  for (const t of mine) {
    const m = sessionMemoOf(t);
    if (m?.op !== 'use' || m.session !== open.hash.toUpperCase()) continue;
    const u = judge(open, memo, t, spent, closedAt);
    if (u.state === 'accepted') spent += BigInt(u.deliveredDrops!);
    uses.push(u);
  }
  const cap = BigInt(memo.cap.drops);
  const state: SessionState = close ? 'closed' : now >= Date.parse(memo.until) ? 'expired' : spent >= cap ? 'spent' : 'active';
  const because = state === 'closed' ? `closed by the account in ${close!.hash.slice(0, 16)}…` : state === 'expired' ? `ended ${memo.until}` : state === 'spent' ? 'the cap is used up'
    : `open until ${memo.until}; ${dropsToXrp(cap - spent)} of ${dropsToXrp(cap)} XRP left`;
  return {
    ref, state, because, account: open.account, signingPubKey: signerOf(open), pay: memo.pay, until: memo.until, label: memo.label ?? null,
    cap: { xrp: dropsToXrp(cap), drops: memo.cap.drops }, spent: { xrp: dropsToXrp(spent), drops: spent.toString() },
    remaining: { xrp: dropsToXrp(cap > spent ? cap - spent : 0n), drops: (cap > spent ? cap - spent : 0n).toString() },
    uses, closedIn: close?.hash ?? null, openedAt,
  };
}

/** "xrpl:<network>:<hash>" → the session as the ledger has it now. */
export async function checkSession(ref: string, o: { rpc?: Rpc; now?: number } = {}): Promise<SessionCheck> {
  const a = parseAnchorRef(ref);
  const blank = { ref, account: null, signingPubKey: null, pay: [], until: null, label: null, cap: null, spent: { xrp: '0', drops: '0' }, remaining: null, uses: [], closedIn: null, openedAt: null };
  if (!a) return { ...blank, state: 'invalid', because: 'a session reference is xrpl:<network>:<64-hex transaction hash>' };
  try {
    const rpc = o.rpc ?? xrplRpc;
    const open = await ledgerTx(a.network, a.txHash, rpc);
    const after = open?.account && open.ledgerIndex !== null ? await accountTxSince(a.network, open.account, open.ledgerIndex, rpc) : [];
    return evaluateSession(ref, open, after, o.now);
  } catch (e) {
    return { ...blank, state: 'unreadable', because: `the ledger could not be read (${(e as Error).message})` };
  }
}

/** One follow-up transaction judged against its session (the session's earlier uses count toward the cap). */
export async function checkSessionUse(ref: string, useHash: string, o: { rpc?: Rpc; now?: number } = {}): Promise<{ session: SessionCheck; use: SessionUse | null; because: string }> {
  const s = await checkSession(ref, o);
  if (s.state === 'invalid' || s.state === 'unreadable') return { session: s, use: null, because: `the session is ${s.state}: ${s.because}` };
  const found = s.uses.find((u) => u.hash.toUpperCase() === useHash.toUpperCase());
  if (found) return { session: s, use: found, because: found.because };
  // Not among the account's later transactions (yet): read it directly to say why.
  const a = parseAnchorRef(ref)!;
  try {
    const t = await ledgerTx(a.network as XrplNetwork, useHash, o.rpc ?? xrplRpc);
    if (!t) return { session: s, use: null, because: 'no such transaction on that network' };
    if (!t.validated) return { session: s, use: { hash: t.hash, state: 'not-validated', because: 'not in a validated ledger yet', destination: t.destination, deliveredDrops: t.deliveredDrops, closeTime: t.closeTime, ledgerIndex: t.ledgerIndex }, because: 'not in a validated ledger yet' };
    const m = sessionMemoOf(t);
    const because = t.account !== s.account ? 'sent by another account than the session’s' : m?.op !== 'use' ? 'it carries no cappz/session use memo' : 'it names another session';
    return { session: s, use: { hash: t.hash, state: t.account !== s.account ? 'wrong-signer' : m?.op !== 'use' ? 'not-a-use' : 'wrong-session', because, destination: t.destination, deliveredDrops: t.deliveredDrops, closeTime: t.closeTime, ledgerIndex: t.ledgerIndex }, because };
  } catch (e) {
    return { session: s, use: null, because: `the ledger could not be read (${(e as Error).message})` };
  }
}

/** Before preparing a use: may this payment be made under the session now? (No ledger write; the person still signs.) */
export function canPay(s: SessionCheck, destination: string, drops: string | bigint): { ok: boolean; because: string } {
  if (s.state !== 'active') return { ok: false, because: `the session is ${s.state}: ${s.because}` };
  if (!s.pay.includes(destination)) return { ok: false, because: `${destination} is not one of the session's payees (${s.pay.join(', ')})` };
  const left = BigInt(s.remaining!.drops);
  if (BigInt(drops) > left) return { ok: false, because: `${dropsToXrp(drops)} XRP is more than the ${dropsToXrp(left)} XRP left in the session` };
  return { ok: true, because: `${dropsToXrp(drops)} XRP fits: ${dropsToXrp(left - BigInt(drops))} XRP would remain` };
}
