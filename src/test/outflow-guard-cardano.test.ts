// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { ed25519 } from '@noble/curves/ed25519.js';
import { fromHex, toHex } from '../lib/identity/canonical';
import { groupIdFor, guardSeed, acceptPolicy, signPolicy } from '../lib/treasury/outflowGuard/policy';
import { reconcileGroup } from '../lib/treasury/outflowGuard/core';
import { decideCosign, setupStatus, type GuardDeps } from '../lib/treasury/outflowGuard/service';
import { ledgerById } from '../lib/treasury/outflowGuard/ledgers';
import type { LedgerReader, OutflowApprovalV2, OutflowGroupPolicy, OutflowLeg } from '../lib/treasury/outflowGuard/types';
import { cardanoAdapter, cardanoReader, cardanoNativeVault, type CardanoUtxo } from '../lib/treasury/outflowGuard/adapters/cardano';
import { cborDecode, cborEncode, concat, type CborIn } from '../lib/treasury/outflowGuard/cardano/cbor';
import {
  bech32Decode, bech32Encode, blake2b256, enterpriseScriptAddress, nativeScriptCbor, nativeScriptHash, parseAddress, plutusV3ScriptHash,
} from '../lib/treasury/outflowGuard/cardano/address';
import {
  nextStateDatum, paramsCborHex, paramsFromData, paramsToData, plutusDataCbor, plutusDataFromCbor, slotToPosixMs, stateDatumFromData, stateDatumToData,
  type CardanoValidatorParams, type StateDatum,
} from '../lib/treasury/outflowGuard/cardano/plutus';

const NOW = '2026-12-10T12:00:00.000Z';
const SECRET = 'cd'.repeat(32);
const PREPROD = ledgerById('cardano/preprod')!;
const rnd = (n: number) => toHex(crypto.getRandomValues(new Uint8Array(n)));
const owners = [ed25519.utils.randomSecretKey(), ed25519.utils.randomSecretKey()];
const ownerKeys = owners.map((s) => toHex(ed25519.getPublicKey(s)));
const keyAddr = (kh: string, net = 0) => bech32Encode(net ? 'addr' : 'addr_test', concat([Uint8Array.of(0x60 | net), fromHex(kh)]));
const addrBytes = (a: string) => bech32Decode(a).bytes;

const ops = [rnd(28), rnd(28), rnd(28)];
const rec = [rnd(28), rnd(28), rnd(28)];
const payeeKh = rnd(28);
const payee = keyAddr(payeeKh);
const attacker = keyAddr(rnd(28));
const TOKEN_POLICY = rnd(28);
const TOKEN = `${TOKEN_POLICY}.555344`;
const setupA = { level: 'A' as const, operators: ops, perSpend: 2, recovery: rec, recoveryThreshold: 2 };

async function legGuard(groupId: string, legId: string) {
  return cardanoAdapter.guardIdentity(await guardSeed(SECRET, groupId, 'cardano/preprod', legId), PREPROD);
}

async function policyA(): Promise<{ policy: OutflowGroupPolicy; guardId: string; vault: string }> {
  const genesis = { owners: { keys: ownerKeys, quorum: 2 }, salt: 'salt-cardano-0001' };
  const groupId = await groupIdFor(genesis.owners, genesis.salt);
  const guard = await legGuard(groupId, 'ada-hot');
  const vault = cardanoNativeVault(setupA, guard.id, PREPROD).address;
  const leg: OutflowLeg = {
    id: 'ada-hot', ledger: 'cardano/preprod', account: vault, destinations: [{ address: payee, label: 'Desk' }],
    limits: [{ asset: 'native', perTx: '100000000', perWindow: '150000000' }, { asset: TOKEN, perTx: '1000', perWindow: '1500' }],
    maxFee: '1000000', maxValidityAhead: 7200, setup: setupA,
  };
  return { policy: { kind: 'cappz-outflow-policy/v2', groupId, genesis, version: 1, owners: genesis.owners, windowHours: 24, legs: [leg], containment: { triggers: ['unapproved'] } }, guardId: guard.id, vault };
}

const TXA = rnd(32); const TXB = rnd(32);
const utxosA = (): CardanoUtxo[] => [
  { txHash: TXA, index: 0, lovelace: '300000000', assets: { [TOKEN]: '5000' } },
  { txHash: TXB, index: 1, lovelace: '50000000', assets: {} },
];

type Out = { addr: string; coin: bigint | number; assets?: Record<string, bigint | number>; datum?: CborIn; map?: boolean };
const value = (o: Out): CborIn => {
  if (!o.assets) return o.coin;
  const byPolicy = new Map<string, Array<[CborIn, CborIn]>>();
  for (const [k, q] of Object.entries(o.assets)) { const [p, n] = k.split('.'); byPolicy.set(p, [...(byPolicy.get(p) ?? []), [fromHex(n), q]]); }
  return [o.coin, { map: [...byPolicy].map(([p, e]) => [fromHex(p), { map: e }] as [CborIn, CborIn]) }];
};
const output = (o: Out): CborIn => (o.map || o.datum
  ? { map: [[0, addrBytes(o.addr)], [1, value(o)], ...(o.datum ? [[2, o.datum] as [CborIn, CborIn]] : [])] }
  : [addrBytes(o.addr), value(o)]);
const input = (ref: string): CborIn => { const [h, i] = ref.split('#'); return [fromHex(h), Number(i)]; };

function body(o: { inputs?: string[]; outputs: Out[]; fee?: number; ttl?: number | null; extra?: Array<[number, CborIn]> }): string {
  const m: Array<[CborIn, CborIn]> = [
    [0, { tag: 258, value: (o.inputs ?? [`${TXA}#0`]).map(input) }],
    [1, o.outputs.map(output)],
    [2, o.fee ?? 200_000],
  ];
  if (o.ttl !== null) m.push([3, o.ttl ?? 1500]);
  for (const e of o.extra ?? []) m.push(e);
  return toHex(cborEncode({ map: m }));
}

function fakeReader(utxos: CardanoUtxo[], height = 1000): LedgerReader {
  return { context: async () => ({ height, time: NOW, utxos }), setupFacts: async () => ({ utxos, lovelace: '0', assets: {} }), outflows: async () => ({ txs: [], head: 0, complete: true }) };
}
const depsFor = (utxos: CardanoUtxo[], height = 1000): GuardDeps => ({ adapters: { cardano: cardanoAdapter }, readers: () => fakeReader(utxos, height), seed: (g, l, i) => guardSeed(SECRET, g, l, i) });
const decide = (policy: OutflowGroupPolicy, unsigned: unknown, o: { utxos?: CardanoUtxo[]; approvals?: OutflowApprovalV2[]; height?: number } = {}) =>
  decideCosign(depsFor(o.utxos ?? utxosA(), o.height), { policy, legId: policy.legs[0].id, unsigned, approvals: o.approvals ?? [], recon: null, contexts: new Map(), paused: null, now: NOW });
const codes = (r: Awaited<ReturnType<typeof decide>>) => (r.decision.approved ? [] : r.decision.reasons.map((x) => x.code));

describe('cardano — native scripts and addresses (independent vectors)', () => {
  it('matches cardano-addresses golden CBOR and hashes (ScriptSpec.hs)', () => {
    const k = ['87ae348a59e3559f84984cc9f85ede71b9f2227825ecab0986ce33d2', '91e3548bc14b2947014d2060fe17eaf172b85efb02323752400976cf', '92d19fcb8f67c609f43aef8c53a2226dd141866820ebaa5157479101', '1eb1bcd2ebea2641d31e2be9b3db5fd9bd2c54a5d11c2a5f1d08c85b'];
    const sig = (i: number) => ({ sig: k[i] });
    const nested = nativeScriptCbor({ atLeast: 2, of: [sig(0), sig(1), { all: [sig(2), sig(3)] }] });
    expect('00' + toHex(nested)).toBe('00830302838200581c87ae348a59e3559f84984cc9f85ede71b9f2227825ecab0986ce33d28200581c91e3548bc14b2947014d2060fe17eaf172b85efb02323752400976cf8201828200581c92d19fcb8f67c609f43aef8c53a2226dd141866820ebaa51574791018200581c1eb1bcd2ebea2641d31e2be9b3db5fd9bd2c54a5d11c2a5f1d08c85b');
    expect(nativeScriptHash(nested)).toBe('3e4bdfb98e8e83a77350dbb546222dc9dec59a31fa413207270e60ea');
    expect(nativeScriptHash(nativeScriptCbor({ any: [sig(0), sig(1)] }))).toBe('b17721daca904785d6f610df2d22dd949f0698561cd0463962bbcfa7');
    expect(nativeScriptHash(nativeScriptCbor({ all: [sig(0), { after: 120 }, { before: 150 }] }))).toBe('37a5c4fe748ae7f01b9f029c875cbb2b407c559fd497786022a57019');
  });
  it('encodes enterprise script addresses as in the CIP-19 test vectors', () => {
    const { hrp, bytes } = bech32Decode('script1cda3khwqv60360rp5m7akt50m6ttapacs8rqhn5w342z7r35m37');
    expect(hrp).toBe('script');
    expect(enterpriseScriptAddress(toHex(bytes), 1)).toBe('addr1w8phkx6acpnf78fuvxn0mkew3l0fd058hzquvz7w36x4gtcyjy7wx');
    expect(enterpriseScriptAddress(toHex(bytes), 0)).toBe('addr_test1wrphkx6acpnf78fuvxn0mkew3l0fd058hzquvz7w36x4gtcl6szpr');
    const base = 'addr1qx2fxv2umyhttkxyxp8x0dlpdt3k6cwng5pxj3jhsydzer3n0d3vllmyqwsx5wktcd8cc3sq835lu7drv2xwl2wywfgse35a3x'; // > 90 characters
    expect(parseAddress(base, 1)?.type).toBe(0);
    expect(bech32Encode('addr', bech32Decode(base).bytes)).toBe(base);
    expect(parseAddress(base, 0)).toBeNull();
  });
  it('builds the Level A vault script: any [ all [guard, atLeast k ops], atLeast t rec ]', async () => {
    const { guardId, vault } = await policyA();
    const v = cardanoNativeVault(setupA, guardId, PREPROD);
    expect(v.address).toBe(vault);
    expect(v.address.startsWith('addr_test1w')).toBe(true);
    const s = cborDecode(fromHex(v.scriptCbor));
    expect(s.kind === 'array' && s.items[0].kind === 'uint' && s.items[0].value).toBe(2n);
    expect(nativeScriptHash(fromHex(v.scriptCbor))).toBe(v.scriptHash);
    expect(parseAddress(v.address, 0)?.payment).toBe(v.scriptHash);
  });
});

describe('cardano — Level A co-signing end to end', () => {
  it('accepts the policy, reports the guard load-bearing, and co-signs an in-policy payment', async () => {
    const { policy, guardId, vault } = await policyA();
    expect((await acceptPolicy({ policy, signatures: owners.map((o) => signPolicy(policy, o)) }, null, { adapters: { cardano: cardanoAdapter } })).ok).toBe(true);
    const st = await setupStatus(depsFor(utxosA()), policy);
    expect(st[0].check.state).toBe('guard-load-bearing');
    expect(st[0].guard).toBe(guardId);
    const unsigned = { body: body({ outputs: [{ addr: payee, coin: 50_000_000 }, { addr: vault, coin: 249_800_000, assets: { [TOKEN]: 5000 } }] }) };
    const r = await decide(policy, unsigned);
    expect(r.decision.approved).toBe(true);
    const txid = toHex(blake2b256(fromHex(unsigned.body)));
    expect(r.parsed!.intentHash).toBe(txid);
    expect(r.parsed!.replay).toEqual({ kind: 'inputs', value: `${TXA}#0` });
    expect(r.parsed!.expires).toEqual({ kind: 'slot', value: 1500 });
    const sig = r.signature!;
    expect(sig.txid).toBe(txid);
    expect(ed25519.verify(fromHex(String(sig.signature)), fromHex(txid), fromHex(String(sig.publicKey)))).toBe(true);
    const w = cborDecode(fromHex(String(sig.vkeyWitness)));
    expect(w.kind === 'array' && w.items.length === 2 && w.items[0].kind === 'bytes' && toHex(w.items[0].bytes)).toBe(sig.publicKey);
  });
  it('signs the exact bytes given, including a full transaction with indefinite-length arrays', async () => {
    const { policy } = await policyA();
    const b = cborEncode({ map: [[0, { indef: [input(`${TXA}#0`)] }], [1, { indef: [output({ addr: payee, coin: 1_000_000 })] }], [2, 200_000], [3, 1500]] });
    const tx = toHex(cborEncode([{ raw: b }, { map: [] }, true, null]));
    const r = await decide(policy, { tx });
    expect(r.decision.approved).toBe(true);
    expect(r.parsed!.intentHash).toBe(toHex(blake2b256(b)));
  });
  it('approves a self-spend (everything back to the vault)', async () => {
    const { policy, vault } = await policyA();
    const r = await decide(policy, { body: body({ inputs: [`${TXA}#0`, `${TXB}#1`], outputs: [{ addr: vault, coin: 349_800_000, assets: { [TOKEN]: 5000 } }] }) });
    expect(r.decision.approved).toBe(true);
    expect(r.parsed!.kind).toBe('self');
    expect(r.parsed!.replay.value).toBe([`${TXA}#0`, `${TXB}#1`].sort().join(','));
  });
  it('refuses foreign inputs, certificates, withdrawals, mint, votes and a wrong destination', async () => {
    const { policy } = await policyA();
    const r = await decide(policy, { body: body({
      inputs: [`${TXA}#0`, `${rnd(32)}#0`], outputs: [{ addr: attacker, coin: 1_000_000 }],
      extra: [[4, [[0, [0, fromHex(rnd(28))]]]], [5, { map: [[fromHex('e0' + rnd(28)), 1]] }], [9, { map: [[fromHex(rnd(28)), { map: [[fromHex('41'), 1]] }]] }], [19, { map: [] }]],
    }) });
    expect(codes(r)).toEqual(expect.arrayContaining(['foreign-input', 'stake-or-governance', 'withdrawals', 'mint', 'votes', 'destination-not-allowed']));
  });
  it('refuses a missing TTL and a TTL too far ahead', async () => {
    const { policy } = await policyA();
    expect(codes(await decide(policy, { body: body({ outputs: [{ addr: payee, coin: 1_000_000 }], ttl: null }) }))).toContain('no-expiry');
    expect(codes(await decide(policy, { body: body({ outputs: [{ addr: payee, coin: 1_000_000 }], ttl: 1000 + 7201 }) }))).toContain('expiry-too-far');
  });
  it('refuses a datum or reference script handed to someone else', async () => {
    const { policy } = await policyA();
    const r = await decide(policy, { body: body({ outputs: [{ addr: payee, coin: 1_000_000, datum: [1, { tag: 24, value: plutusDataCbor({ int: 1n }) }] }] }) });
    expect(codes(r)).toEqual(['output-datum']);
  });
  it('refuses inputs already in a live approval', async () => {
    const { policy } = await policyA();
    const first = await decide(policy, { body: body({ outputs: [{ addr: payee, coin: 1_000_000 }] }) });
    expect(first.decision.approved).toBe(true);
    const approval = (first.decision as { approval: OutflowApprovalV2 }).approval;
    const again = await decide(policy, { body: body({ outputs: [{ addr: payee, coin: 2_000_000 }] }) }, { approvals: [approval] });
    expect(codes(again)).toEqual(['inputs-already-approved']);
    // Once the TTL passes, or the input is gone, the approval is no longer live.
    expect(cardanoAdapter.approvalLive(approval, { height: 1501, time: NOW, utxos: utxosA() })).toBe(false);
    expect(cardanoAdapter.approvalLive(approval, { height: 1200, time: NOW, utxos: utxosA().slice(1) })).toBe(false);
    expect(cardanoAdapter.approvalLive(approval, { height: 1200, time: NOW, utxos: utxosA() })).toBe(true);
  });
  it('applies per-asset caps to multi-asset outputs', async () => {
    const { policy } = await policyA();
    const ok = await decide(policy, { body: body({ outputs: [{ addr: payee, coin: 2_000_000, assets: { [TOKEN]: 1000 } }] }) });
    expect(ok.decision.approved).toBe(true);
    expect(ok.parsed!.outputs).toEqual([{ destination: payee, asset: 'native', amount: '2000000' }, { destination: payee, asset: TOKEN, amount: '1000' }]);
    const over = await decide(policy, { body: body({ outputs: [{ addr: payee, coin: 2_000_000, assets: { [TOKEN]: 1001 } }] }) });
    expect(codes(over)).toEqual(['over-tx-cap']);
    const other = `${rnd(28)}.00`;
    const unknown = await decide(policy, { body: body({ inputs: [`${TXA}#0`], outputs: [{ addr: payee, coin: 2_000_000, assets: { [other]: 1 } }] }) });
    expect(codes(unknown)).toEqual(['asset-not-allowed']);
  });
  it('reports a vault address that is not the guarded script', async () => {
    const { policy } = await policyA();
    const leg = { ...policy.legs[0], account: enterpriseScriptAddress(rnd(28), 0) };
    const st = await setupStatus(depsFor(utxosA()), { ...policy, legs: [leg] });
    expect(st[0].check.findings.map((f) => f.code)).toContain('address-mismatch');
    expect(st[0].check.state).toBe('guard-bypassable');
  });
});

describe('cardano — Level B (Plutus V3 validator off-chain side)', () => {
  const S = 50_000_000; // validity start slot on preprod
  const lowerMs = slotToPosixMs('cardano/preprod', S);
  const STATE_POLICY = rnd(28);
  const STATE = `${STATE_POLICY}.7374617465`;

  async function policyB() {
    const genesis = { owners: { keys: ownerKeys, quorum: 2 }, salt: 'salt-cardano-0002' };
    const groupId = await groupIdFor(genesis.owners, genesis.salt);
    const guard = await legGuard(groupId, 'ada-b');
    const params: CardanoValidatorParams = {
      guard: guard.id, operators: ops, perSpend: 2, recovery: rec, recoveryThreshold: 2, recoveryDelayMs: 7 * 86_400_000,
      destinations: [{ kind: 'key', hash: payeeKh }], limits: [{ policy: '', name: '', perTx: '100000000', perWindow: '150000000' }],
      windowMs: 86_400_000, maxValidityMs: 3_600_000, statePolicy: STATE_POLICY, stateName: '7374617465',
    };
    // A stand-in for the applied validator: a CBOR bytestring whose "program" embeds the guard key hash.
    const compiled = cborEncode(concat([fromHex('0101003232'), fromHex('581c' + guard.id), fromHex('0001')]));
    const vault = enterpriseScriptAddress(plutusV3ScriptHash(compiled), 0);
    const leg: OutflowLeg = {
      id: 'ada-b', ledger: 'cardano/preprod', account: vault, destinations: [{ address: payee, label: 'Desk' }],
      limits: [{ asset: 'native', perTx: '100000000', perWindow: '150000000' }], maxFee: '2000000', maxValidityAhead: 7200,
      setup: { level: 'B', scriptCbor: toHex(compiled), params, stateToken: { policy: STATE_POLICY, name: '7374617465' } },
    };
    const policy: OutflowGroupPolicy = { kind: 'cappz-outflow-policy/v2', groupId, genesis, version: 1, owners: genesis.owners, windowHours: 24, legs: [leg], containment: { triggers: ['unapproved'] } };
    const prev: StateDatum = { windowStart: lowerMs - 1000n, spent: [{ policy: '', name: '', amount: 10_000_000n }], recoveryRequestedAt: null };
    const utxos: CardanoUtxo[] = [
      { txHash: TXA, index: 0, lovelace: '2000000', assets: { [STATE]: '1' }, datum: toHex(plutusDataCbor(stateDatumToData(prev))) },
      { txHash: TXB, index: 0, lovelace: '500000000', assets: {} },
    ];
    return { policy, params, vault, prev, utxos, guardId: guard.id };
  }

  function txB(vault: string, guardId: string, datum: StateDatum, extra: Array<[number, CborIn]> = []) {
    return { body: body({
      inputs: [`${TXA}#0`, `${TXB}#0`], ttl: S + 600, fee: 400_000,
      outputs: [
        { addr: payee, coin: 50_000_000 },
        { addr: vault, coin: 449_600_000 },
        { addr: vault, coin: 2_000_000, assets: { [STATE]: 1 }, datum: [1, { tag: 24, value: plutusDataCbor(stateDatumToData(datum)) }] },
      ],
      extra: [[8, S], [11, fromHex(rnd(32))], [13, [input(`${rnd(32)}#0`)]], [14, [fromHex(guardId)]], ...extra],
    }) };
  }

  it('round-trips PlutusData, the StateDatum and the twelve parameters', async () => {
    const { params, prev } = await policyB();
    expect(paramsFromData(paramsToData(params))).toEqual(params);
    expect(paramsCborHex(params)).toHaveLength(12);
    expect(paramsCborHex(params)[2]).toBe('02');
    expect(toHex(plutusDataCbor({ constr: 1, fields: [] }))).toBe('d87a80'); // None
    expect(toHex(plutusDataCbor({ constr: 0, fields: [{ int: 5n }] }))).toBe('d8799f05ff'); // Some 5, indefinite fields
    expect(toHex(plutusDataCbor({ constr: 7, fields: [] }))).toBe('d9050080');
    expect(toHex(plutusDataCbor({ constr: 200, fields: [] }))).toBe('d8668218c880');
    expect(plutusDataFromCbor(plutusDataCbor({ int: 2n ** 70n }))).toEqual({ int: 2n ** 70n });
    expect(stateDatumFromData(plutusDataFromCbor(plutusDataCbor(stateDatumToData(prev))))).toEqual(prev);
  });
  it('mirrors the window arithmetic: add within the window, restart at the lower bound after it', async () => {
    const { params, prev } = await policyB();
    const out = new Map([['native', 5n]]);
    expect(nextStateDatum(prev, out, prev.windowStart + 10n, params).spent[0].amount).toBe(10_000_005n);
    const reset = nextStateDatum(prev, out, prev.windowStart + 86_400_000n, params);
    expect(reset.windowStart).toBe(prev.windowStart + 86_400_000n);
    expect(reset.spent).toEqual([{ policy: '', name: '', amount: 5n }]);
    expect(nextStateDatum(prev, new Map([['native', -5n]]), prev.windowStart + 10n, params).spent[0].amount).toBe(10_000_000n);
  });
  it('setup: load-bearing with the residual-trust note; no state UTxO is not set up', async () => {
    const { policy, utxos, guardId } = await policyB();
    const ok = cardanoAdapter.checkSetup(policy.legs[0], PREPROD, { id: guardId, publicKey: '' }, { utxos });
    expect(ok.state).toBe('guard-load-bearing');
    expect(ok.findings.map((f) => f.code)).toContain('params-declared');
    const none = cardanoAdapter.checkSetup(policy.legs[0], PREPROD, { id: guardId, publicKey: '' }, { utxos: utxos.slice(1) });
    expect(none.state).toBe('not-set-up');
    const other = cardanoAdapter.checkSetup(policy.legs[0], PREPROD, { id: rnd(28), publicKey: '' }, { utxos });
    expect(other.findings.filter((f) => f.blocking).map((f) => f.code)).toEqual(expect.arrayContaining(['params-unverified', 'params-guard-mismatch']));
  });
  it('accepts the correct state datum update and refuses a wrong one', async () => {
    const { policy, vault, prev, params, utxos, guardId } = await policyB();
    // Net outflow as the validator computes it: script inputs − script outputs = payment + fee.
    const good = nextStateDatum(prev, new Map([['native', 50_400_000n]]), lowerMs, params);
    expect(good.spent[0].amount).toBe(60_400_000n);
    const r = await decide(policy, txB(vault, guardId, good), { utxos, height: S + 10 });
    expect(r.decision.approved).toBe(true);
    const wrong = { ...good, spent: [{ policy: '', name: '', amount: 60_000_000n }] };
    expect(codes(await decide(policy, txB(vault, guardId, wrong), { utxos, height: S + 10 }))).toEqual(['state-datum']);
  });
  it('refuses a missing guard signer, vault collateral, a long validity range and a donation', async () => {
    const { policy, vault, prev, params, utxos } = await policyB();
    const good = nextStateDatum(prev, new Map([['native', 50_400_000n]]), lowerMs, params);
    const t = body({
      inputs: [`${TXA}#0`, `${TXB}#0`], ttl: S + 4000, fee: 400_000,
      outputs: [{ addr: payee, coin: 50_000_000 }, { addr: vault, coin: 449_600_000 }, { addr: vault, coin: 2_000_000, assets: { [STATE]: 1 }, datum: [1, { tag: 24, value: plutusDataCbor(stateDatumToData(good)) }] }],
      extra: [[8, S], [13, [input(`${TXB}#0`)]], [22, 1]],
    });
    expect(codes(await decide(policy, { body: t }, { utxos, height: S + 10 }))).toEqual(expect.arrayContaining(['guard-not-required', 'collateral-from-vault', 'validity-too-long', 'donation']));
  });
});

describe('cardano — reconciliation from a Koios-compatible API', () => {
  it('reads spends from the vault, matches the approval and flags the unapproved one', async () => {
    const { policy, vault } = await policyA();
    const good = body({ outputs: [{ addr: payee, coin: 50_000_000 }] });
    const bad = body({ inputs: [`${TXB}#1`], outputs: [{ addr: attacker, coin: 49_000_000 }], extra: [[4, [[0, [0, fromHex(rnd(28))]]]]] });
    const full = (b: string) => toHex(cborEncode([{ raw: fromHex(b) }, { map: [] }, true, null]));
    const id = (b: string) => toHex(blake2b256(fromHex(b)));
    const incoming = rnd(32);
    const calls: string[] = [];
    const http = async (path: string, req?: unknown): Promise<unknown> => {
      calls.push(path);
      const r = req as Record<string, unknown> | undefined;
      if (path === '/tip') return [{ abs_slot: 1600, block_height: 120, block_no: 120, block_time: 1_781_092_800 }];
      if (path === '/address_utxos') return [{ tx_hash: TXA, tx_index: 1, value: '1000', asset_list: [] }];
      if (path.startsWith('/address_txs')) {
        expect(r?._after_block_height).toBe(100);
        return [{ tx_hash: incoming, block_height: 101, block_time: 1 }, { tx_hash: id(good), block_height: 110, block_time: 2 }, { tx_hash: id(bad), block_height: 111, block_time: 3 }];
      }
      if (path === '/tx_info') return (r!._tx_hashes as string[]).map((h) => ({ tx_hash: h, inputs: [{ payment_addr: { bech32: h === incoming ? attacker : vault } }] }));
      if (path === '/tx_cbor') return (r!._tx_hashes as string[]).map((h) => ({ tx_hash: h, block_height: h === id(good) ? 110 : 111, tx_timestamp: 1_781_092_000, cbor: full(h === id(good) ? good : bad), valid_contract: true }));
      throw new Error(`unexpected ${path}`);
    };
    const reader = cardanoReader(http);
    const ctx = await reader.context(policy.legs[0]);
    expect(ctx.height).toBe(1600);
    expect((ctx.utxos as CardanoUtxo[])[0]).toEqual({ txHash: TXA, index: 1, lovelace: '1000', assets: {}, datum: null });
    const read = await reader.outflows(policy.legs[0], 100);
    expect(read.complete).toBe(true);
    expect(read.head).toBe(120);
    expect(read.txs.map((t) => t.txid)).toEqual([id(good), id(bad)]);
    expect(read.txs[1].governance).toBe('certificates');
    const approval: OutflowApprovalV2 = { kind: 'cappz-outflow-approval/v2', groupId: policy.groupId, policyHash: 'h', legId: 'ada-hot', ledger: 'cardano/preprod', intentHash: id(good), account: vault, self: false, outputs: [], fee: '200000', replay: { kind: 'inputs', value: `${TXA}#0` }, expires: { kind: 'slot', value: 1500 }, issuedAt: NOW };
    const rep = await reconcileGroup(policy, [approval], [{ legId: 'ada-hot', txs: read.txs, complete: read.complete }]);
    expect(rep.findings.map((f) => f.state)).toEqual(['matched', 'governance-change']);
    expect(rep.clean).toBe(false);
  });
  it('a cut-off read is incomplete and stops before the last block', async () => {
    const { policy } = await policyA();
    const http = async (path: string): Promise<unknown> => {
      if (path === '/tip') return [{ abs_slot: 1, block_height: 999, block_time: 1 }];
      if (path.startsWith('/address_txs')) return [{ tx_hash: 'aa', block_height: 5, block_time: 1 }, { tx_hash: 'bb', block_height: 6, block_time: 1 }];
      return [];
    };
    const read = await cardanoReader(http, { pageSize: 2, maxTxs: 2 }).outflows(policy.legs[0], 0);
    expect(read.complete).toBe(false);
    expect(read.head).toBe(5);
  });
});

describe('16.10.3: Level B stays on test networks', () => {
  it('refuses a Level B leg on Cardano mainnet', async () => {
    const { cardanoAdapter } = await import('../lib/treasury/outflowGuard/adapters/cardano');
    const { ledgerById } = await import('../lib/treasury/outflowGuard/ledgers');
    const leg = { id: 'b', ledger: 'cardano/mainnet', account: 'addr1w8phkx6acpnf78fuvxn0mkew3l0fd058hzquvz7w36x4gtcyjy7wx', destinations: [], limits: [], maxFee: '1000000', maxValidityAhead: 600, setup: { level: 'B' } };
    expect(cardanoAdapter.legProblem(leg as never, ledgerById('cardano/mainnet')!)).toMatch(/unaudited/);
  });
});

