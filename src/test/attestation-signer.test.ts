// @vitest-environment node
// 16.15.0: a reputation attestation's key declared on the XRP Ledger for purpose 'attestation'
// (cappz/keyz AccountSet, the edge node's rules). Signature and signer are reported separately.
import { describe, expect, it } from 'vitest';
import { ed25519 } from '@noble/curves/ed25519.js';
import { declarationMemo, keyzTransaction, type Rpc } from '../../packages/cappz-edge-node/agents/ledgerKeyz';
import { checkAttestationSigner } from '../lib/marketplace/attestationSigner';
import { connectorHandler } from '../../packages/cappz-market/connector';
import { seedDemoMarket } from '../lib/marketplace/demo';
import { partyAddress } from '../lib/marketplace/MarketplacePaths';

const ACCOUNT = 'rhszv2Ghe8NbqPDmmdJvJ4Cq2E3hjfYnYh';
const SEED = '11'.repeat(32);
const KEY = Buffer.from(ed25519.getPublicKey(Buffer.from(SEED, 'hex'))).toString('hex');
const NOW = Date.now();
const RIPPLE_EPOCH = 946684800;
let n = 0;
const entry = (memo: unknown, at: number, ledger: number) => ({ ...keyzTransaction(ACCOUNT, memo as never), hash: (++n).toString(16).toUpperCase().padStart(64, '0'), ledger_index: ledger, date: Math.floor(at / 1000) - RIPPLE_EPOCH, validated: true, meta: { TransactionResult: 'tesSUCCESS' } });

function ledger(entries: Array<Record<string, unknown>>): Rpc {
  return async (_n, method, p) => {
    if (method === 'tx') { const e = entries.find((x) => x.hash === p.transaction); if (!e) throw Object.assign(new Error('nf'), { code: 'txnNotFound' }); return e; }
    return { transactions: entries.filter((e) => (e.ledger_index as number) >= (p.ledger_index_min as number)).map((e) => ({ tx: e, meta: e.meta, validated: true, ledger_index: e.ledger_index })) };
  };
}

async function attestation(keyDeclaration?: string) {
  const r = await seedDemoMarket(new Date(NOW).toISOString());
  const byAddress = new Map([...r.state.parties.keys()].map((id) => [partyAddress(id), id]));
  const entries = r.txs.map((tx) => { const id = byAddress.get(tx.sourceAddress) ?? null; return { tx, author: `acct-${id}`, actingParty: id, receivedAt: new Date(NOW).toISOString() }; }) as never;
  const h = connectorHandler({ entries: async () => entries, signingSeed: SEED, accountFacts: async () => { throw new Error('offline'); }, ...(keyDeclaration ? { keyDeclaration } : {}) });
  const j = await (await h(new Request('http://n/mcp', { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'market_reputation', arguments: { party: 'agent-petalbot' } } }) }))).json();
  return { signed: JSON.parse(j.result.content[0].text), health: await (await h(new Request('http://n/health'))).json() };
}

describe('reputation attestation keys declared on the ledger (16.15.0)', () => {
  const decl = entry(declarationMemo(KEY, ['attestation'], 30, NOW - 60_000), NOW - 60_000, 500);
  const ref = `xrpl:mainnet:${decl.hash}`;

  it('the connector attaches its declaration, and the signer checks as declared by the account', async () => {
    const { signed, health } = await attestation(ref);
    expect(signed.signerDeclaration).toBe(ref);
    expect(health.reputation).toMatchObject({ publicKey: KEY, declaration: ref });
    const r = await checkAttestationSigner(signed, { rpc: ledger([decl]), expectAccount: ACCOUNT });
    expect(r.signature.state).toBe('verified-unbound');
    expect(r.signer).toMatchObject({ state: 'declared', account: ACCOUNT, declaration: ref });
    expect(r.summary).toContain(ACCOUNT);
  });

  it('revoked, another account, another purpose, no declaration or a forged signature are never "declared"', async () => {
    const { signed } = await attestation(ref);
    const revoke = entry({ v: 1, op: 'revoke', tx: decl.hash }, NOW - 1000, 600);
    expect((await checkAttestationSigner(signed, { rpc: ledger([decl, revoke]) })).signer.state).toBe('revoked');
    expect((await checkAttestationSigner(signed, { rpc: ledger([decl]), expectAccount: 'rOther111111111111111111111111111' })).signer.state).toBe('invalid');
    const signing = entry(declarationMemo(KEY, ['signing'], 30, NOW - 60_000), NOW - 60_000, 700);
    expect((await checkAttestationSigner({ ...signed, signerDeclaration: `xrpl:mainnet:${signing.hash}` }, { rpc: ledger([signing]) })).signer.state).toBe('invalid');
    const bare = (await attestation()).signed;
    expect(bare.signerDeclaration).toBeUndefined();
    const none = await checkAttestationSigner(bare, { rpc: ledger([decl]) });
    expect(none.signer.state).toBe('no-declaration');
    expect(none.summary).toMatch(/not bound/);
    const forged = { ...signed, attestation: { ...signed.attestation, partyId: 'someone-else' } };
    const f = await checkAttestationSigner(forged, { rpc: ledger([decl]) });
    expect(f.signature.state).toBe('bad-signature');
    expect(f.summary).toMatch(/^Not usable/);
    expect(() => connectorHandler({ keyDeclaration: 'xrpl:moon:00' })).toThrow(/xrpl:<network>/);
  });
});
