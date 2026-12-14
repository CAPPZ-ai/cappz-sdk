// @vitest-environment node
// 16.16.0: one renewal rule (21 days before expiry), shown where people and tools look: the connector's
// and node agents' /health, and `cappz-market reminders`.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Server } from 'node:http';
import { ed25519 } from '@noble/curves/ed25519.js';
import { oncePerDay, renewalOf } from '../lib/identity/renewal';
import { declarationMemo, keyzTransaction, type Rpc } from '../../packages/cappz-edge-node/agents/ledgerKeyz';
import { connectorHandler } from '../../packages/cappz-market/connector';
import { commandOf } from '../../packages/cappz-market/commands';

const DAY = 86_400_000;
const NOW = Date.parse('2026-12-14T12:00:00Z');

describe('renewal rule', () => {
  it('ok outside 21 days, renew-soon inside, expired after, unknown without a date', () => {
    expect(renewalOf(new Date(NOW + 60 * DAY).toISOString(), NOW)).toMatchObject({ state: 'ok', daysLeft: 60, renewBy: '2027-01-22' });
    expect(renewalOf(new Date(NOW + 21 * DAY).toISOString(), NOW).state).toBe('renew-soon');
    expect(renewalOf(new Date(NOW - DAY).toISOString(), NOW)).toMatchObject({ state: 'expired', daysLeft: -1 });
    expect(renewalOf(null, NOW)).toMatchObject({ state: 'unknown', renewBy: null });
    expect(renewalOf('not a date', NOW).state).toBe('unknown');
  });
  it('a reminder repeats at most once a day per subject', () => {
    const once = oncePerDay();
    expect(once('k', NOW)).toBe(true);
    expect(once('k', NOW + 3600_000)).toBe(false);
    expect(once('other', NOW + 3600_000)).toBe(true);
    expect(once('k', NOW + DAY)).toBe(true);
  });
});

const SEED = '33'.repeat(32);
const KEY = Buffer.from(ed25519.getPublicKey(Buffer.from(SEED, 'hex'))).toString('hex');
const ACCOUNT = 'rhszv2Ghe8NbqPDmmdJvJ4Cq2E3hjfYnYh';
function ledgerWith(days: number) {
  const at = Date.now() - 60_000;
  const memo = declarationMemo(KEY, ['attestation'], 90, at - (90 - days) * DAY);
  const e = { ...keyzTransaction(ACCOUNT, memo as never), hash: 'AB'.repeat(32), ledger_index: 900, date: Math.floor((at - (90 - days) * DAY) / 1000) - 946684800, validated: true, meta: { TransactionResult: 'tesSUCCESS' } };
  const rpc: Rpc = async (_n, method) => method === 'tx' ? e : { transactions: [{ tx: e, meta: e.meta, validated: true, ledger_index: 900 }] };
  return rpc;
}

describe('connector /health says when to renew its attestation key', () => {
  it('declared with 10 days left: renew-soon, with the date and how', async () => {
    const h = connectorHandler({ signingSeed: SEED, keyDeclaration: `xrpl:mainnet:${'AB'.repeat(32)}`, rpc: ledgerWith(10), entries: async () => [] });
    const j = await (await h(new Request('http://n/health'))).json();
    expect(j.reputation.declarationStatus).toMatchObject({ state: 'declared', account: ACCOUNT, renewal: { state: 'renew-soon' } });
    expect(j.reputation.declarationStatus.renewal.daysLeft).toBeLessThanOrEqual(10);
    expect(j.reputation.renew).toMatch(/--purposes attestation/);
  });
  it('declared with 60 days left: ok; no declaration: null', async () => {
    const ok = connectorHandler({ signingSeed: SEED, keyDeclaration: `xrpl:mainnet:${'AB'.repeat(32)}`, rpc: ledgerWith(60), entries: async () => [] });
    expect((await (await ok(new Request('http://n/health'))).json()).reputation.declarationStatus.renewal.state).toBe('ok');
    const none = connectorHandler({ signingSeed: SEED, entries: async () => [] });
    expect((await (await none(new Request('http://n/health'))).json()).reputation.declarationStatus).toBeNull();
  });
});

describe('cappz-market reminders', () => {
  let server: Server; let base = '';
  beforeAll(async () => {
    process.env.CAPPZ_HOME = mkdtempSync(join(tmpdir(), 'cappz-reminders-'));
    const node = { ok: true, network: 'mainnet', agent: 'timestamp', nodeKey: { publicKeyHex: 'ab'.repeat(32), declaration: { by: ACCOUNT, renewal: renewalOf(new Date(Date.now() + 5 * DAY).toISOString()) }, renew: 'declare-node-key.ps1' } };
    const conn = connectorHandler({ signingSeed: SEED, keyDeclaration: `xrpl:mainnet:${'AB'.repeat(32)}`, rpc: ledgerWith(60), entries: async () => [] });
    server = createServer(async (req, res) => {
      if (req.url === '/agents/timestamp/health') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(node)); return; }
      if (req.url === '/health') { const r = await conn(new Request('http://n/health')); res.setHeader('content-type', 'application/json'); res.end(await r.text()); return; }
      res.statusCode = 404; res.end();
    });
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  afterAll(() => { server.close(); vi.restoreAllMocks(); });

  it('lists the node key as renew-soon and the connector key as ok, and remembers saved URLs', async () => {
    const cmd = commandOf('reminders')!;
    const r = await cmd.run({ add: `${base}/agents/timestamp,${base}` }, { demo: true }) as any;
    expect(r.due).toBe(1);
    expect(r.items[0]).toMatchObject({ state: 'renew-soon', how: 'declare-node-key.ps1' });
    expect(r.items[0].what).toMatch(/^node key/);
    expect(r.items[1]).toMatchObject({ state: 'ok' });
    expect(r.items[1].what).toMatch(/^connector attestation key/);
    const again = await cmd.run({}, { demo: true }) as any;
    expect(again.items).toHaveLength(2);
    const unreachable = await cmd.run({ urls: `${base}/nothing` }, { demo: true }) as any;
    expect(unreachable.unreachable[0].error).toMatch(/404/);
    await expect(cmd.run({ urls: 'not-a-url' }, { demo: true })).rejects.toThrow(/Not a URL/);
  });
});
