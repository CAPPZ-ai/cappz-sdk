// @vitest-environment node
// 16.17.0: chat sessions — opened by one wallet-signed AccountSet, used by Payments signed with the same key,
// checked from the ledger with no stored state.
import { describe, expect, it } from 'vitest';
import { normalizeTx } from '../lib/xrpl/ledgerCheck';
import type { Rpc } from '../../packages/cappz-edge-node/agents/ledgerKeyz';
import { decodeHandoff, encodeHandoff } from '../lib/marketplace/chatHandoff';
import { canPay, checkSession, checkSessionUse, evaluateSession, sessionCloseMemo, sessionMemoOf, sessionOpenMemo, sessionPayment, sessionTransaction } from '../lib/marketplace/chatSession';

const ME = 'rhszv2Ghe8NbqPDmmdJvJ4Cq2E3hjfYnYh';
const NODE = 'rN7n7otQDd6FczFgLdSqtcsAUxDkw6fzRH';
const OTHER = 'rPEPPER7kfTD9w2To4CQk6UCfuHM9c6GDY';
const KEY = '02A1F9516325EF4866352B8444E43F718B284B01AB477236E7295501849C438D5A';
const T0 = Date.parse('2026-12-14T12:00:00Z');
const RIPPLE = 946684800;
let n = 0;
const h = () => (++n).toString(16).toUpperCase().padStart(64, '0');
function entry(tx: Record<string, unknown>, o: { ledger: number; at: number; result?: string; signer?: string; delivered?: string }) {
  return { ...tx, SigningPubKey: o.signer ?? KEY, hash: h(), ledger_index: o.ledger, date: Math.floor(o.at / 1000) - RIPPLE, validated: true,
    meta: { TransactionResult: o.result ?? 'tesSUCCESS', ...(o.delivered ? { delivered_amount: o.delivered } : {}) } };
}
const pay = (dest: string, drops: string) => ({ TransactionType: 'Payment', Account: ME, Destination: dest, Amount: drops, DestinationTag: 7 });
function ledger(entries: Array<Record<string, unknown>>): Rpc {
  return async (_n, method, p) => {
    if (method === 'tx') { const e = entries.find((x) => x.hash === String(p.transaction).toUpperCase()); if (!e) throw Object.assign(new Error('nf'), { code: 'txnNotFound' }); return e; }
    return { transactions: entries.filter((e) => e.Account === p.account && (e.ledger_index as number) >= (p.ledger_index_min as number)).map((e) => ({ tx: e, meta: e.meta, validated: true, ledger_index: e.ledger_index, hash: e.hash })) };
  };
}

describe('chat sessions (16.17.0)', () => {
  const memo = sessionOpenMemo({ pay: [NODE], capXrp: 0.15, hours: 24, label: 'timestamp via chat', now: T0 });
  const open = entry(sessionTransaction(ME, memo), { ledger: 100, at: T0 });
  const ref = `xrpl:testnet:${open.hash}`;

  it('the opening AccountSet changes nothing but carries one memo that reads back; limits enforced', () => {
    const tx = sessionTransaction(ME, memo);
    expect(Object.keys(tx).sort()).toEqual(['Account', 'Memos', 'TransactionType']);
    expect(sessionMemoOf(normalizeTx({ ...open, tx_json: open }, 'testnet', new Date(T0).toISOString()))).toEqual(memo);
    expect(() => sessionOpenMemo({ pay: [NODE], capXrp: 1, hours: 24 * 8 })).toThrow(/7 days/);
    expect(() => sessionOpenMemo({ pay: [], capXrp: 1, hours: 1 })).toThrow(/1–5/);
    expect(() => sessionOpenMemo({ pay: [NODE], capXrp: 0, hours: 1 })).toThrow(/positive/);
    expect(() => sessionPayment({ TransactionType: 'AccountSet' }, open.hash as string)).toThrow(/Payment/);
  });

  it('uses by the same key count toward the cap in ledger order; the over-cap one is reported, not counted', async () => {
    const u1 = entry(sessionPayment(pay(NODE, '50000'), open.hash as string), { ledger: 101, at: T0 + 60_000, delivered: '50000' });
    const u2 = entry(sessionPayment(pay(NODE, '50000'), open.hash as string), { ledger: 102, at: T0 + 120_000, delivered: '50000' });
    const u3 = entry(sessionPayment(pay(NODE, '100000'), open.hash as string), { ledger: 103, at: T0 + 180_000, delivered: '100000' });
    const s = await checkSession(ref, { rpc: ledger([open, u1, u2, u3]), now: T0 + 200_000 });
    expect(s).toMatchObject({ state: 'active', account: ME, spent: { xrp: '0.1' }, remaining: { xrp: '0.05' } });
    expect(s.uses.map((u) => u.state)).toEqual(['accepted', 'accepted', 'over-cap']);
    expect(canPay(s, NODE, 50_000n).ok).toBe(true);
    expect(canPay(s, NODE, 60_000n).because).toMatch(/more than/);
    expect(canPay(s, OTHER, 1n).because).toMatch(/not one of the session's payees/);
    expect((await checkSessionUse(ref, u2.hash as string, { rpc: ledger([open, u1, u2, u3]), now: T0 + 200_000 })).use?.state).toBe('accepted');
  });

  it('another signing key, another payee, after expiry or after close are never accepted', async () => {
    const wrongKey = entry(sessionPayment(pay(NODE, '1000'), open.hash as string), { ledger: 101, at: T0 + 1000, delivered: '1000', signer: '03' + 'AB'.repeat(32) });
    const wrongDest = entry(sessionPayment(pay(OTHER, '1000'), open.hash as string), { ledger: 102, at: T0 + 2000, delivered: '1000' });
    const close = entry(sessionTransaction(ME, sessionCloseMemo(open.hash as string)), { ledger: 103, at: T0 + 3000 });
    const afterClose = entry(sessionPayment(pay(NODE, '1000'), open.hash as string), { ledger: 104, at: T0 + 4000, delivered: '1000' });
    const s = await checkSession(ref, { rpc: ledger([open, wrongKey, wrongDest, close, afterClose]), now: T0 + 5000 });
    expect(s.state).toBe('closed');
    expect(s.uses.map((u) => u.state)).toEqual(['wrong-signer', 'out-of-scope', 'after-close']);
    expect(s.spent.drops).toBe('0');
    const late = entry(sessionPayment(pay(NODE, '1000'), open.hash as string), { ledger: 105, at: T0 + 25 * 3600_000, delivered: '1000' });
    const e = await checkSession(ref, { rpc: ledger([open, late]), now: T0 + 25 * 3600_000 });
    expect(e.state).toBe('expired');
    expect(e.uses[0].state).toBe('after-expiry');
  });

  it('a session that is not one, or a ledger that cannot be read, is reported as such', async () => {
    const plain = entry({ TransactionType: 'AccountSet', Account: ME }, { ledger: 100, at: T0 });
    expect((await checkSession(`xrpl:testnet:${plain.hash}`, { rpc: ledger([plain]) })).state).toBe('invalid');
    expect((await checkSession(`xrpl:testnet:${'CD'.repeat(32)}`, { rpc: ledger([]) })).because).toMatch(/no such transaction/);
    expect((await checkSession('not-a-ref')).state).toBe('invalid');
    expect((await checkSession(ref, { rpc: async () => { throw new Error('down'); } })).state).toBe('unreadable');
    const longer = entry(sessionTransaction(ME, { ...memo, until: new Date(T0 + 30 * 86_400_000).toISOString() }), { ledger: 100, at: T0 });
    expect(evaluateSession('x', normalizeTx({ ...longer, tx_json: longer }, 'testnet', ''), []).because).toMatch(/more than 7 days/);
  });

  it('handoff links open a session or pay under one, strictly decoded', () => {
    const open = decodeHandoff(encodeHandoff({ kind: 'session', pay: [NODE, NODE], cap: 0.5, hours: 24 }, { network: 'testnet' }));
    expect(open).toMatchObject({ ok: true, handoff: { intent: { kind: 'session', pay: [NODE], cap: 0.5 } } });
    const p = decodeHandoff(encodeHandoff({ kind: 'session-pay', session: `xrpl:testnet:${'ab'.repeat(32)}`, to: NODE, amount: 0.05, tag: 7 }));
    expect(p).toMatchObject({ ok: true, handoff: { intent: { session: `xrpl:testnet:${'AB'.repeat(32)}`, tag: 7 } } });
    expect(() => encodeHandoff({ kind: 'session', pay: ['not-an-account'], cap: 1 })).toThrow(/pay\[0\]/);
    expect(() => encodeHandoff({ kind: 'session', pay: [NODE], cap: 1, hours: 200 })).toThrow(/168/);
    expect(() => encodeHandoff({ kind: 'session-pay', session: 'xrpl:testnet:zz', to: NODE, amount: 1 })).toThrow(/session/);
  });
});
