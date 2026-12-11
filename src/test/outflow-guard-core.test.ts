// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { Wallet, decode } from 'xrpl';
import { ed25519 } from '@noble/curves/ed25519.js';
import { toHex } from '../lib/identity/canonical';
import { acceptPolicy, groupIdFor, guardSeed, policyHashV2, replayControl, signControl, signPolicy, controlHash } from '../lib/treasury/outflowGuard/policy';
import { evaluateGroupOutflow, reconcileGroup, worstCaseLossV2, windowSpentV2 } from '../lib/treasury/outflowGuard/core';
import { xrplAdapter, xrplReader } from '../lib/treasury/outflowGuard/adapters/xrpl';
import { decideCosign, guardIdentities, setupStatus, containmentFor, type GuardDeps } from '../lib/treasury/outflowGuard/service';
import { ledgerById, tierMatches } from '../lib/treasury/outflowGuard/ledgers';
import type { ControlRecord, OutflowAdapter, OutflowGroupPolicy, ParsedOutflow, SpentV2, ValidatedOutflow } from '../lib/treasury/outflowGuard/types';
import { outflowIntentHash, LSF_DISABLE_MASTER } from '../lib/treasury/vaultGuard';

const NOW = '2026-12-10T12:00:00.000Z';
const owners = [ed25519.utils.randomSecretKey(), ed25519.utils.randomSecretKey(), ed25519.utils.randomSecretKey()];
const ownerKeys = owners.map((s) => toHex(ed25519.getPublicKey(s)));
const SECRET = 'ab'.repeat(32);
const vault = Wallet.generate(); const payee = Wallet.generate().classicAddress; const attacker = Wallet.generate().classicAddress;
const ops = [Wallet.generate().classicAddress, Wallet.generate().classicAddress];
const rec = [Wallet.generate().classicAddress, Wallet.generate().classicAddress];

/** A minimal second family for the combined budget: integer units, outputs given directly. */
const fakeAdapter: OutflowAdapter = {
  family: 'evm',
  units: (_a, v) => { if (!/^\d+$/.test(String(v))) throw new Error('whole units'); return BigInt(v); },
  legProblem: () => null,
  guardIdentity: async (seed) => ({ id: `0x${toHex(seed.slice(0, 20))}`, publicKey: toHex(seed) }),
  parse: async (_l, _ld, u) => u as ParsedOutflow,
  cosign: async () => ({ signature: 'fake' }),
  checkSetup: () => ({ state: 'guard-load-bearing', findings: [] }),
  approvalLive: () => true,
};

async function basePolicy(over: Partial<OutflowGroupPolicy> = {}): Promise<OutflowGroupPolicy> {
  const genesis = { owners: { keys: ownerKeys, quorum: 2 }, salt: 'salt-0123456789' };
  return {
    kind: 'cappz-outflow-policy/v2', groupId: await groupIdFor(genesis.owners, genesis.salt), genesis, version: 1, owners: genesis.owners, windowHours: 24,
    legs: [
      { id: 'xrpl-hot', ledger: 'xrpl/testnet', account: vault.classicAddress, destinations: [{ address: payee, label: 'Desk' }], limits: [{ asset: 'native', perTx: '50000000', perWindow: '100000000' }], maxFee: '1000', maxValidityAhead: 20, setup: { operators: ops, recovery: rec, perSpend: 1 } },
      { id: 'eth-hot', ledger: 'evm/11155111', account: '0xvault', destinations: [{ address: '0xdesk', label: 'Desk' }], limits: [{ asset: 'native', perTx: '1000', perWindow: '5000' }], maxFee: '100', maxValidityAhead: 10, setup: {} },
    ],
    combined: { unit: 'usd', perWindow: '150', rates: [{ asset: 'xrpl/testnet:native', price: '2', decimals: 6 }, { asset: 'evm/11155111:native', price: '0.1', decimals: 0 }], ratesExpireAt: '2027-01-01T00:00:00.000Z' },
    containment: { triggers: ['unapproved', 'delegation', 'governance-change'] },
    ...over,
  };
}
const adapters = { xrpl: xrplAdapter, evm: fakeAdapter };
const sign = (p: OutflowGroupPolicy, who = [0, 1]) => ({ policy: p, signatures: who.map((i) => signPolicy(p, owners[i])) });
const unitsOf = (s: SpentV2) => (s.ledger.startsWith('xrpl') ? xrplAdapter : fakeAdapter).units(s.asset, s.amount);

const pay = (over: Record<string, unknown> = {}) => ({ TransactionType: 'Payment', Account: vault.classicAddress, Destination: payee, Amount: '10000000', Fee: '120', Sequence: 42, LastLedgerSequence: 1010, Flags: 0, ...over });
const ctx = { height: 1000, time: NOW, nextSequence: 42 };

describe('outflow guard v2 — ledgers', () => {
  it('resolves ids and aliases; tiers bind to the payment network', () => {
    expect(ledgerById('sepolia')?.id).toBe('evm/11155111');
    expect(ledgerById('cappz/config/ledgers/cardano/preprod')?.family).toBe('cardano');
    expect(tierMatches('testnet', ledgerById('evm/1')!)).toBe(false);
    expect(tierMatches('mainnet', ledgerById('evm/1')!)).toBe(true);
  });
});

describe('outflow guard v2 — policy and owners', () => {
  it('accepts version 1 signed by the genesis quorum, refuses one signature', async () => {
    const p = await basePolicy();
    expect((await acceptPolicy(sign(p), null, { adapters })).ok).toBe(true);
    const one = await acceptPolicy(sign(p, [0]), null, { adapters });
    expect(one.ok ? '' : one.code).toBe('bad-quorum');
  });
  it('refuses a value-network leg on a testnet-paid guard', async () => {
    const p = await basePolicy();
    p.legs[1] = { ...p.legs[1], ledger: 'evm/1' };
    p.combined!.rates[1].asset = 'evm/1:native';
    const r = await acceptPolicy(sign(p), null, { adapters, paymentNetwork: 'testnet' });
    expect(r.ok ? '' : r.message).toMatch(/test networks only/);
  });
  it('amendments need the current owners, the head hash, version + 1; rollback refused', async () => {
    const v1 = await basePolicy();
    const v2 = { ...v1, version: 2, amends: await policyHashV2(v1), windowHours: 12 };
    expect((await acceptPolicy(sign(v2), v1, { adapters })).ok).toBe(true);
    const wrongBase = { ...v2, amends: 'aa'.repeat(32) };
    expect(((await acceptPolicy(sign(wrongBase), v1, { adapters })) as { code: string }).code).toBe('not-a-successor');
    expect(((await acceptPolicy(sign(v1), v2, { adapters })) as { code: string }).code).toBe('rollback');
    // A thief with one owner key cannot add owners.
    const stranger = ed25519.utils.randomSecretKey();
    const grab = { ...v2, owners: { keys: [...ownerKeys, toHex(ed25519.getPublicKey(stranger))], quorum: 1 } };
    const r = await acceptPolicy({ policy: grab, signatures: [signPolicy(grab, owners[0]), signPolicy(grab, stranger)] }, v1, { adapters });
    expect((r as { code: string }).code).toBe('bad-quorum');
  });
  it('every combined-budget asset needs a rate', async () => {
    const p = await basePolicy();
    p.combined!.rates.pop();
    expect(((await acceptPolicy(sign(p), null, { adapters })) as { message: string }).message).toMatch(/no rate/);
  });
  it('guard seeds are deterministic per group, ledger and leg', async () => {
    const a = await guardSeed(SECRET, 'g1', 'xrpl/testnet', 'hot');
    expect(toHex(a)).toBe(toHex(await guardSeed(SECRET, 'g1', 'xrpl/testnet', 'hot')));
    expect(toHex(a)).not.toBe(toHex(await guardSeed(SECRET, 'g2', 'xrpl/testnet', 'hot')));
  });
});

describe('outflow guard v2 — evaluation', () => {
  it('approves an in-policy XRPL payment', async () => {
    const p = await basePolicy();
    const parsed = await xrplAdapter.parse(p.legs[0], ledgerById('xrpl/testnet')!, pay(), ctx);
    const d = await evaluateGroupOutflow({ policy: p, leg: p.legs[0], adapter: xrplAdapter, parsed, spent: [], now: NOW, unitsOf });
    expect(d.approved).toBe(true);
    if (d.approved) expect(d.approval.intentHash).toBe(await outflowIntentHash(pay()));
  });
  it('refuses wrong destination, over caps, sequence gap and no expiry together', async () => {
    const p = await basePolicy();
    const parsed = await xrplAdapter.parse(p.legs[0], ledgerById('xrpl/testnet')!, pay({ Destination: attacker, Amount: '60000000', Sequence: 50, LastLedgerSequence: undefined }), ctx);
    const d = await evaluateGroupOutflow({ policy: p, leg: p.legs[0], adapter: xrplAdapter, parsed, spent: [], now: NOW, unitsOf });
    const codes = d.approved ? [] : d.reasons.map((r) => r.code);
    expect(codes).toEqual(expect.arrayContaining(['destination-not-allowed', 'over-tx-cap', 'sequence-gap', 'no-expiry']));
  });
  it('the combined budget counts every leg: an in-cap payment is refused when the other chain used the room', async () => {
    const p = await basePolicy();
    // 1200 units on the EVM leg at 0.1 = 120 USD already gone; 20 XRP at 2 = 40 USD more would exceed 150.
    const spent: SpentV2[] = [{ at: NOW, legId: 'eth-hot', ledger: 'evm/11155111', asset: 'native', amount: '1200' }];
    const parsed = await xrplAdapter.parse(p.legs[0], ledgerById('xrpl/testnet')!, pay({ Amount: '20000000' }), ctx);
    const d = await evaluateGroupOutflow({ policy: p, leg: p.legs[0], adapter: xrplAdapter, parsed, spent, now: NOW, unitsOf });
    expect(d.approved ? [] : d.reasons.map((r) => r.code)).toEqual(['over-combined-cap']);
    const ok = await xrplAdapter.parse(p.legs[0], ledgerById('xrpl/testnet')!, pay({ Amount: '10000000' }), ctx);
    expect((await evaluateGroupOutflow({ policy: p, leg: p.legs[0], adapter: xrplAdapter, parsed: ok, spent, now: NOW, unitsOf })).approved).toBe(true);
  });
  it('expired rates refuse outflows but not self-spends; paused refuses everything', async () => {
    const p = await basePolicy();
    const parsed = await xrplAdapter.parse(p.legs[0], ledgerById('xrpl/testnet')!, pay(), ctx);
    const late = '2027-02-01T00:00:00.000Z';
    const d = await evaluateGroupOutflow({ policy: p, leg: p.legs[0], adapter: xrplAdapter, parsed: { ...parsed, reasons: [] }, spent: [], now: late, unitsOf });
    expect(d.approved ? [] : d.reasons.map((r) => r.code)).toContain('rates-expired');
    const self: ParsedOutflow = { intentHash: 'aa', account: '0xvault', kind: 'self', outputs: [], fee: '10', replay: { kind: 'nonce', value: '7' }, expires: { kind: 'never', value: null }, reasons: [] };
    expect((await evaluateGroupOutflow({ policy: p, leg: p.legs[1], adapter: fakeAdapter, parsed: self, spent: [], now: late, unitsOf })).approved).toBe(true);
    const paused = await evaluateGroupOutflow({ policy: p, leg: p.legs[1], adapter: fakeAdapter, parsed: self, spent: [], now: NOW, unitsOf, paused: { because: 'unapproved outflow', since: NOW } });
    expect(paused.approved ? [] : paused.reasons.map((r) => r.code)).toEqual(['guard-paused']);
  });
  it('self-spends are capped per window', async () => {
    const p = await basePolicy({ containment: { triggers: ['unapproved'], selfSpendsPerWindow: 1 } });
    const self: ParsedOutflow = { intentHash: 'bb', account: '0xvault', kind: 'self', outputs: [], fee: '10', replay: { kind: 'nonce', value: '8' }, expires: { kind: 'never', value: null }, reasons: [] };
    const spent: SpentV2[] = [{ at: NOW, legId: 'eth-hot', ledger: 'evm/11155111', asset: 'native', amount: '0', self: true }];
    const d = await evaluateGroupOutflow({ policy: p, leg: p.legs[1], adapter: fakeAdapter, parsed: self, spent, now: NOW, unitsOf });
    expect(d.approved ? [] : d.reasons.map((r) => r.code)).toEqual(['self-spend-cap']);
  });
  it('live approvals count against the window until seen on the ledger or expired', () => {
    const a = { kind: 'cappz-outflow-approval/v2' as const, groupId: 'g', policyHash: 'h', legId: 'xrpl-hot', ledger: 'xrpl/testnet', intentHash: 'i1', account: vault.classicAddress, self: false, outputs: [{ destination: payee, asset: 'native', amount: '5' }], fee: '10', replay: { kind: 'sequence' as const, value: '1' }, expires: { kind: 'ledger' as const, value: 1005 }, issuedAt: NOW };
    expect(windowSpentV2([], [a], new Set(), (x) => xrplAdapter.approvalLive(x, { height: 1000, time: NOW }))).toHaveLength(1);
    expect(windowSpentV2([], [a], new Set(), (x) => xrplAdapter.approvalLive(x, { height: 1006, time: NOW }))).toHaveLength(0);
    expect(windowSpentV2([], [a], new Set(['i1']), () => true)).toHaveLength(0);
  });
  it('worst case reports per-leg caps, their sum and the binding cap', async () => {
    const p = await basePolicy();
    const w = worstCaseLossV2(p, (leg) => (leg.ledger.startsWith('xrpl') ? xrplAdapter : fakeAdapter));
    expect(w.sumOfLegCaps).toBe('700'); // 100 XRP × 2 + 5000 × 0.1
    expect(w.binding).toBe('150');
  });
});

describe('outflow guard v2 — reconciliation and control', () => {
  it('matches approvals, flags unapproved, governance, delegation and gaps', async () => {
    const p = await basePolicy();
    const approval = { kind: 'cappz-outflow-approval/v2' as const, groupId: p.groupId, policyHash: 'h', legId: 'xrpl-hot', ledger: 'xrpl/testnet', intentHash: 'good', account: vault.classicAddress, self: false, outputs: [], fee: '10', replay: { kind: 'sequence' as const, value: '1' }, expires: { kind: 'ledger' as const, value: 1 }, issuedAt: NOW };
    const tx = (o: Partial<ValidatedOutflow>): ValidatedOutflow => ({ legId: 'xrpl-hot', txid: Math.random().toString(16), height: 1, at: NOW, intentHash: null, success: true, outputs: [{ destination: payee, asset: 'native', amount: '1' }], fee: '10', ...o });
    const r = await reconcileGroup(p, [approval], [
      { legId: 'xrpl-hot', complete: true, txs: [tx({ intentHash: 'good' }), tx({ intentHash: 'evil', outputs: [{ destination: attacker, asset: 'native', amount: '999' }] }), tx({ governance: 'SignerListSet', outputs: [] })] },
      { legId: 'eth-hot', complete: false, txs: [tx({ legId: 'eth-hot', delegation: 'EIP-7702 to 0xbad', outputs: [] })] },
    ]);
    expect(r.findings.map((f) => f.state)).toEqual(['matched', 'unapproved', 'governance-change', 'delegation']);
    expect(r.gaps).toHaveLength(1);
    expect(r.clean).toBe(false);
    expect(r.spent.map((s) => s.amount)).toEqual(['1', '999']);
    expect(containmentFor(p, r.findings, r.gaps).sort()).toEqual(['delegation', 'governance-change', 'unapproved']);
  });
  it('one owner pauses; resume needs the quorum and must name the pause', async () => {
    const p = await basePolicy();
    const pause: ControlRecord = { kind: 'cappz-outflow-control/v1', groupId: p.groupId, action: 'pause', reason: 'suspicious', at: NOW, by: 'owners' };
    pause.signatures = [signControl(pause, owners[2])];
    const badResume: ControlRecord = { kind: 'cappz-outflow-control/v1', groupId: p.groupId, action: 'resume', reason: 'ok', at: NOW, by: 'owners', resumes: await controlHash(pause) };
    badResume.signatures = [signControl(badResume, owners[0])];
    let st = await replayControl([pause, badResume], p.owners, p.groupId);
    expect(st.state).toBe('paused');
    expect(st.refused).toHaveLength(1);
    const resume: ControlRecord = { ...badResume, signatures: undefined };
    resume.signatures = [signControl(resume, owners[0]), signControl(resume, owners[1])];
    st = await replayControl([pause, resume], p.owners, p.groupId);
    expect(st.state).toBe('guarding');
    const stale: ControlRecord = { ...resume, resumes: 'cc'.repeat(32), signatures: undefined };
    stale.signatures = [signControl(stale, owners[0]), signControl(stale, owners[1])];
    expect((await replayControl([pause, stale], p.owners, p.groupId)).state).toBe('paused');
  });
});

describe('outflow guard v2 — service with an XRPL reader', () => {
  it('derives guards, checks setup, and co-signs a multisig payment inside the policy', async () => {
    const p = await basePolicy();
    const guardId = (await guardIdentities({ adapters, readers: () => null, seed: (g, l, i) => guardSeed(SECRET, g, l, i) }, p))[0].guard.id;
    const rpc = async (method: string): Promise<never> => {
      if (method === 'account_info') return { account_data: { Sequence: 42, Flags: LSF_DISABLE_MASTER, signer_lists: [{ SignerQuorum: 6, SignerEntries: [{ SignerEntry: { Account: guardId, SignerWeight: 5 } }, ...ops.map((a) => ({ SignerEntry: { Account: a, SignerWeight: 1 } })), ...rec.map((a) => ({ SignerEntry: { Account: a, SignerWeight: 3 } }))] }] } } as never;
      if (method === 'ledger_current') return { ledger_current_index: 1000 } as never;
      return {} as never;
    };
    const deps: GuardDeps = { adapters, readers: (l) => (l.family === 'xrpl' ? xrplReader(rpc as never) : null), seed: (g, l, i) => guardSeed(SECRET, g, l, i) };
    const st = await setupStatus(deps, p);
    expect(st[0].check.state).toBe('guard-load-bearing');
    expect(st[1].check.state).toBe('unknown');
    const r = await decideCosign(deps, { policy: p, legId: 'xrpl-hot', unsigned: pay(), approvals: [], recon: null, contexts: new Map(), paused: null, now: NOW });
    expect(r.decision.approved).toBe(true);
    const signed = decode(String(r.signature!.txBlob)) as { Signers: Array<{ Signer: { Account: string } }> };
    expect(signed.Signers[0].Signer.Account).toBe(guardId);
  });
});
