// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { ed25519 } from '@noble/curves/ed25519.js';
import { schnorr, secp256k1 } from '@noble/curves/secp256k1.js';
import { OutScript, Script, ScriptNum, SigHash, Transaction, TaprootControlBlock, p2tr_ms, p2wpkh, taprootNumsKey, utils } from '@scure/btc-signer';
import { tapLeafHash } from '@scure/btc-signer/payment.js';
import { sha256 as sha } from '@noble/hashes/sha2.js';
import { fromHex, toHex } from '../lib/identity/canonical';
import { groupIdFor, guardSeed, signPolicy, acceptPolicy } from '../lib/treasury/outflowGuard/policy';
import { reconcileGroup } from '../lib/treasury/outflowGuard/core';
import { decideCosign, setupStatus, type GuardDeps } from '../lib/treasury/outflowGuard/service';
import { ledgerById } from '../lib/treasury/outflowGuard/ledgers';
import {
  bitcoinAdapter, bitcoinFinalizeRoutine, bitcoinLeafScripts, bitcoinReader, bitcoinSelfSpendPsbt, bitcoinVault, bitcoinScriptOf,
  type BitcoinLegSetup, type BitcoinUtxo,
} from '../lib/treasury/outflowGuard/adapters/bitcoin';
import type { LedgerContext, LedgerReader, OutflowApprovalV2, OutflowGroupPolicy, OutflowLeg } from '../lib/treasury/outflowGuard/types';

const NOW = '2026-12-10T12:00:00.000Z';
const REGTEST = ledgerById('bitcoin/regtest')!;
const NET = { bech32: 'bcrt', pubKeyHash: 0x6f, scriptHash: 0xc4, wif: 0xef };
const SECRET = 'cd'.repeat(32);
const owners = [ed25519.utils.randomSecretKey(), ed25519.utils.randomSecretKey(), ed25519.utils.randomSecretKey()];
const ownerKeys = owners.map((s) => toHex(ed25519.getPublicKey(s)));
const key = () => { const s = schnorr.utils.randomSecretKey(); return { s, x: toHex(schnorr.getPublicKey(s)) }; };
const ops = [key(), key(), key()];
const rec = [key(), key(), key()];
const setup: BitcoinLegSetup = { operators: ops.map((k) => k.x), perSpend: 2, recovery: rec.map((k) => k.x), recoveryThreshold: 2, recoveryDelayBlocks: 144 };
const wpkh = () => p2wpkh(secp256k1.getPublicKey(secp256k1.utils.randomSecretKey()), NET).address!;
const payee = wpkh(); const attacker = wpkh();
const rtxid = () => toHex(utils.randomPrivateKeyBytes());

const genesis = { owners: { keys: ownerKeys, quorum: 2 }, salt: 'salt-bitcoin-0001' };
let groupId = ''; let guardX = ''; let vault: ReturnType<typeof bitcoinVault>;
async function init() {
  if (guardX) return;
  groupId = await groupIdFor(genesis.owners, genesis.salt);
  guardX = (await bitcoinAdapter.guardIdentity(await guardSeed(SECRET, groupId, 'bitcoin/regtest', 'btc-vault'), REGTEST)).id;
  vault = bitcoinVault(setup, guardX, REGTEST);
}
async function policy(): Promise<OutflowGroupPolicy> {
  await init();
  return {
    kind: 'cappz-outflow-policy/v2', groupId, genesis, version: 1, owners: genesis.owners, windowHours: 24,
    legs: [{ id: 'btc-vault', ledger: 'bitcoin/regtest', account: vault.address, destinations: [{ address: payee, label: 'Exchange desk' }], limits: [{ asset: 'native', perTx: '5000000', perWindow: '20000000' }], maxFee: '5000', maxValidityAhead: 6, setup: setup as unknown as Record<string, unknown> }],
    containment: { triggers: ['unapproved', 'governance-change'] },
  };
}
const leg = (p: OutflowGroupPolicy): OutflowLeg => p.legs[0];

const utxos: BitcoinUtxo[] = [{ txid: rtxid(), vout: 0, value: 3_000_000 }, { txid: rtxid(), vout: 1, value: 1_000_000 }];

type SpendInput = BitcoinUtxo & { leaf?: 'routine' | 'recovery' | null; script?: string; sighashType?: number };
interface Spend { inputs?: SpendInput[]; outputs?: Array<{ address?: string; script?: string; amount: number }> }
function buildPsbt(s: Spend = {}): string {
  const tx = new Transaction({ allowUnknownOutputs: true });
  for (const i of (s.inputs ?? utxos) as SpendInput[]) {
    const leaf = i.leaf === undefined ? 'routine' : i.leaf;
    tx.addInput({
      txid: i.txid, index: i.vout, witnessUtxo: { script: fromHex(i.script ?? vault.script), amount: BigInt(i.value) },
      ...(leaf ? { tapLeafScript: [vault.leaves[leaf].tapLeafScript] } : {}), sequence: 0xfffffffd,
      ...(i.sighashType !== undefined ? { sighashType: i.sighashType } : {}),
    });
  }
  for (const o of s.outputs ?? [{ address: payee, amount: 2_000_000 }, { address: vault.address, amount: 1_998_000 }]) {
    tx.addOutput({ script: o.script ? fromHex(o.script) : fromHex(bitcoinScriptOf(o.address!, REGTEST)!), amount: BigInt(o.amount) });
  }
  const b = tx.toPSBT(); let str = ''; for (const x of b) str += String.fromCharCode(x); return btoa(str);
}
const fromB64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const toB64 = (b: Uint8Array) => { let s = ''; for (const x of b) s += String.fromCharCode(x); return btoa(s); };

function fakeReader(ctx: Partial<LedgerContext> = {}): LedgerReader {
  return {
    context: async () => ({ height: 1000, time: NOW, utxos, ...ctx }),
    setupFacts: async () => ({ utxos, balanceSats: utxos.reduce((n, u) => n + u.value, 0) }),
    outflows: async () => ({ txs: [], head: 1000, complete: true }),
  };
}
const deps = (reader: LedgerReader = fakeReader()): GuardDeps => ({ adapters: { bitcoin: bitcoinAdapter }, readers: () => reader, seed: (g, l, i) => guardSeed(SECRET, g, l, i) });
const decide = async (unsigned: unknown, o: { approvals?: OutflowApprovalV2[]; reader?: LedgerReader } = {}) =>
  decideCosign(deps(o.reader), { policy: await policy(), legId: 'btc-vault', unsigned, approvals: o.approvals ?? [], recon: null, contexts: new Map(), paused: null, now: NOW });
const codes = (r: Awaited<ReturnType<typeof decide>>) => (r.decision.approved ? [] : r.decision.reasons.map((x) => x.code));

function operatorSign(psbt: string, who: Array<{ s: Uint8Array }>): string {
  const tx = Transaction.fromPSBT(fromB64(psbt), { allowUnknownOutputs: true });
  for (const k of who) for (let i = 0; i < tx.inputsLength; i++) tx.signIdx(k.s, i, [SigHash.DEFAULT]);
  return toB64(tx.toPSBT());
}

/**
 * A minimal BIP-341/342 script-path verifier for the opcodes the vault uses, independent of btc-signer's
 * finalizer: control block → output key commitment, then CHECKSIG / CHECKSIGVERIFY / CHECKSIGADD / NUMEQUAL /
 * CSV / DROP with BIP-342 rules (empty signature = 0, invalid non-empty = fail, clean stack of one true item).
 * The sighash comes from btc-signer's BIP-341 SigMsg (preimageWitnessV1).
 */
function verifyScriptPath(rawHex: string, prev: Array<{ script: Uint8Array; amount: bigint }>, idx: number): boolean {
  const tx = Transaction.fromRaw(fromHex(rawHex), { allowUnknownOutputs: true });
  const w = tx.getInput(idx).finalScriptWitness!;
  const cbBytes = w[w.length - 1]; const script = w[w.length - 2]; const stack: Uint8Array[] = w.slice(0, -2).map((x) => x);
  const cb = TaprootControlBlock.decode(cbBytes);
  const ver = cb.version & 0xfe;
  let h = tapLeafHash(script, ver);
  for (const s of cb.merklePath) h = utils.compareBytes(s, h) === -1 ? tagged('TapBranch', s, h) : tagged('TapBranch', h, s);
  const [outKey, parity] = utils.taprootTweakPubkey(cb.internalKey, h);
  if (toHex(outKey) !== toHex(prev[idx].script.subarray(2)) || parity !== (cb.version & 1)) return false;
  const sigOk = (sig: Uint8Array, pk: Uint8Array): boolean => {
    const ht = sig.length === 65 ? sig[64] : 0;
    if (sig.length !== 64 && sig.length !== 65) return false;
    const msg = tx.preimageWitnessV1(idx, prev.map((p) => p.script), ht, prev.map((p) => p.amount), undefined, script, ver);
    return schnorr.verify(sig.subarray(0, 64), msg, pk);
  };
  const num = (b: Uint8Array) => (b.length ? ScriptNum().decode(b) : 0n);
  const pushNum = (n: bigint) => stack.push(n === 0n ? new Uint8Array(0) : ScriptNum().encode(n));
  try {
    for (const op of Script.decode(script)) {
      if (op instanceof Uint8Array) stack.push(op);
      else if (typeof op === 'number') pushNum(BigInt(op));
      else if (op === 'CHECKSIG' || op === 'CHECKSIGVERIFY') {
        const pk = stack.pop()!; const sig = stack.pop()!;
        const ok = sig.length > 0 && sigOk(sig, pk);
        if (sig.length > 0 && !ok) return false;
        if (op === 'CHECKSIGVERIFY') { if (!ok) return false; } else pushNum(ok ? 1n : 0n);
      } else if (op === 'CHECKSIGADD') {
        const pk = stack.pop()!; const n = num(stack.pop()!); const sig = stack.pop()!;
        if (sig.length > 0 && !sigOk(sig, pk)) return false;
        pushNum(sig.length ? n + 1n : n);
      } else if (op === 'NUMEQUAL') { const b = num(stack.pop()!); const a = num(stack.pop()!); pushNum(a === b ? 1n : 0n); }
      else if (op === 'CHECKSEQUENCEVERIFY') { const d = num(stack[stack.length - 1]); if (tx.version < 2 || BigInt(tx.getInput(idx).sequence!) < d) return false; }
      else if (op === 'DROP') stack.pop();
      else return false;
    }
  } catch { return false; }
  return stack.length === 1 && num(stack[0]) !== 0n;
}
const tagged = (tag: string, ...m: Uint8Array[]) => {
  const t = sha(new TextEncoder().encode(tag));
  return sha(utils.concatBytes(t, t, ...m));
};
describe('outflow guard — bitcoin vault', () => {
  it('uses the BIP-341 NUMS point and builds both leaves as specified', async () => {
    await init();
    // BIP-341: H = lift_x(sha256(uncompressed G)).
    expect(toHex(taprootNumsKey())).toBe('50929b74c1a04954b78b4b6035e97a5e078a5a0f28ec96d547bfee9ace803ac0');
    expect(vault.internalKey).toBe(toHex(taprootNumsKey()));
    const { routine, recovery } = bitcoinLeafScripts(setup, guardX);
    const x = setup.operators; const r = setup.recovery;
    // <G> CHECKSIGVERIFY(ad) <op1> CHECKSIG(ac) <op2> CHECKSIGADD(ba) <op3> CHECKSIGADD <2> NUMEQUAL(9c)
    expect(toHex(routine)).toBe(`20${guardX}ad20${x[0]}ac20${x[1]}ba20${x[2]}ba529c`);
    // 144 = 0x90 needs a sign byte: push 2 bytes 9000; CSV(b2) DROP(75).
    expect(toHex(recovery)).toBe(`029000b27520${r[0]}ac20${r[1]}ba20${r[2]}ba529c`);
    expect(toHex(routine).endsWith(toHex(p2tr_ms(2, x.map(fromHex)).script))).toBe(true);
    expect(vault.address.startsWith('bcrt1p')).toBe(true);
    expect(OutScript.decode(fromHex(vault.script)).type).toBe('tr');
    const big = toHex(bitcoinLeafScripts({ ...setup, recoveryDelayBlocks: 65535 }, guardX).recovery);
    expect(big.startsWith('03ffff00b275')).toBe(true);
  });
  it('legs: Taproot account, network addresses, native only, setup shape', async () => {
    const p = await policy();
    expect(bitcoinAdapter.legProblem(leg(p), REGTEST)).toBeNull();
    expect((await acceptPolicy({ policy: p, signatures: [signPolicy(p, owners[0]), signPolicy(p, owners[1])] }, null, { adapters: { bitcoin: bitcoinAdapter }, paymentNetwork: 'testnet' })).ok).toBe(true);
    expect(bitcoinAdapter.legProblem({ ...leg(p), account: payee }, REGTEST)).toMatch(/Taproot/);
    expect(bitcoinAdapter.legProblem(leg(p), ledgerById('bitcoin/mainnet')!)).toMatch(/Taproot/);
    expect(bitcoinAdapter.legProblem({ ...leg(p), limits: [{ asset: 'usdt', perTx: '1', perWindow: '1' }] }, REGTEST)).toMatch(/native/);
    expect(bitcoinAdapter.legProblem({ ...leg(p), setup: { ...setup, recoveryThreshold: 1 } }, REGTEST)).toMatch(/recoveryThreshold/);
    expect(bitcoinAdapter.legProblem({ ...leg(p), setup: { ...setup, recoveryDelayBlocks: 10 } }, REGTEST)).toMatch(/recoveryDelayBlocks/);
    expect(() => bitcoinAdapter.units('native', '1.5')).toThrow();
  });
  it('setup check: load-bearing when the address is the commitment; mismatch otherwise; guard overlap blocks', async () => {
    const p = await policy();
    const st = await setupStatus(deps(), p);
    expect(st[0].check.state).toBe('guard-load-bearing');
    expect(st[0].check.facts).toMatchObject({ balanceSats: 4_000_000 });
    const other = bitcoinVault({ ...setup, perSpend: 1 }, guardX, REGTEST).address;
    const mm = bitcoinAdapter.checkSetup({ ...leg(p), account: other }, REGTEST, { id: guardX, publicKey: guardX }, { utxos, balanceSats: 1 });
    expect(mm.state).toBe('guard-bypassable');
    expect(mm.findings.map((f) => f.code)).toContain('address-mismatch');
    const ov = { ...setup, operators: [guardX, ...setup.operators.slice(1)] };
    const c = bitcoinAdapter.checkSetup({ ...leg(p), setup: ov as never, account: bitcoinVault(ov, guardX, REGTEST).address }, REGTEST, { id: guardX, publicKey: guardX }, null);
    expect(c.findings.find((f) => f.code === 'key-overlap')?.blocking).toBe(true);
    expect(c.state).not.toBe('guard-load-bearing');
  });
});

describe('outflow guard — bitcoin co-signing end to end', () => {
  it('co-signs an in-policy spend; it finalizes with guard + k operators via leaf A, never with operators alone', async () => {
    const psbt = buildPsbt();
    const r = await decide({ psbt });
    expect(codes(r)).toEqual([]);
    expect(r.decision.approved).toBe(true);
    if (!r.decision.approved) return;
    const a = r.decision.approval;
    expect(a.outputs).toEqual([{ destination: payee, asset: 'native', amount: '2000000' }]);
    expect(a.fee).toBe('2000');
    expect(a.replay).toEqual({ kind: 'inputs', value: utxos.map((u) => `${u.txid}:${u.vout}`).sort().join(',') });
    expect(a.expires).toEqual({ kind: 'never', value: null });
    expect(r.signature!.txid).toBe(a.intentHash);

    const prev = utxos.map((u) => ({ script: fromHex(vault.script), amount: BigInt(u.value) }));
    // Guard + 2 operators → final, and the final txid equals the approved intent (witnesses are not in the txid).
    const done = bitcoinFinalizeRoutine(operatorSign(String(r.signature!.psbt), [ops[0], ops[2]]), setup);
    expect(done.txid).toBe(a.intentHash);
    expect(Transaction.fromRaw(fromHex(done.hex), { allowUnknownOutputs: true }).id).toBe(a.intentHash);
    for (let i = 0; i < utxos.length; i++) expect(verifyScriptPath(done.hex, prev, i)).toBe(true);
    // Guard + only 1 operator: not enough.
    expect(() => bitcoinFinalizeRoutine(operatorSign(String(r.signature!.psbt), [ops[1]]), setup)).toThrow();
    // All three operators, no guard: the finalizer refuses …
    const opsOnly = operatorSign(psbt, ops);
    expect(() => bitcoinFinalizeRoutine(opsOnly, setup)).toThrow();
    // … and a hand-built witness without (or with a forged) guard signature fails the script itself.
    const t = Transaction.fromPSBT(fromB64(opsOnly), { allowUnknownOutputs: true });
    const sigOf = (i: number, x: string) => t.getInput(i).tapScriptSig!.find(([k]) => toHex(k.pubKey) === x)![1];
    const cosigned = Transaction.fromPSBT(fromB64(String(r.signature!.psbt)), { allowUnknownOutputs: true });
    const guardSig = (i: number) => cosigned.getInput(i).tapScriptSig!.find(([k]) => toHex(k.pubKey) === guardX)![1];
    const handBuilt = (guardSlot: Uint8Array | ((i: number) => Uint8Array)) => {
      const u = Transaction.fromPSBT(fromB64(opsOnly), { allowUnknownOutputs: true });
      for (let i = 0; i < u.inputsLength; i++) {
        const g = typeof guardSlot === 'function' ? guardSlot(i) : guardSlot;
        u.updateInput(i, { finalScriptWitness: [new Uint8Array(0), sigOf(i, ops[1].x), sigOf(i, ops[0].x), g, fromHex(vault.leaves.routine.script), fromHex(vault.leaves.routine.controlBlock)] }, true);
      }
      return toHex(u.extract());
    };
    // Control: the same hand-built witness with the guard's real signature passes.
    expect(verifyScriptPath(handBuilt(guardSig), prev, 0)).toBe(true);
    expect(verifyScriptPath(handBuilt(new Uint8Array(0)), prev, 0)).toBe(false);
    expect(verifyScriptPath(handBuilt((i) => sigOf(i, ops[0].x)), prev, 0)).toBe(false);
    // Three operator signatures with the guard: NUMEQUAL 2 fails (exactly k).
    const tooMany = Transaction.fromPSBT(fromB64(opsOnly), { allowUnknownOutputs: true });
    for (let i = 0; i < tooMany.inputsLength; i++) tooMany.updateInput(i, { finalScriptWitness: [sigOf(i, ops[2].x), sigOf(i, ops[1].x), sigOf(i, ops[0].x), guardSig(i), fromHex(vault.leaves.routine.script), fromHex(vault.leaves.routine.controlBlock)] }, true);
    expect(verifyScriptPath(toHex(tooMany.extract()), prev, 0)).toBe(false);
  });

  it('refuses a foreign input', async () => {
    const foreign = { txid: rtxid(), vout: 0, value: 500_000, leaf: null, script: toHex(OutScript.encode({ type: 'wpkh', hash: new Uint8Array(20).fill(7) })) };
    const r = await decide({ psbt: buildPsbt({ inputs: [utxos[0], foreign], outputs: [{ address: payee, amount: 1_000_000 }, { address: vault.address, amount: 2_498_000 }] }) });
    expect(codes(r)).toEqual(expect.arrayContaining(['foreign-input', 'wrong-account']));
  });
  it('refuses the recovery leaf', async () => {
    const r = await decide({ psbt: buildPsbt({ inputs: [{ ...utxos[0], leaf: 'recovery' }], outputs: [{ address: payee, amount: 1_000_000 }, { address: vault.address, amount: 1_998_000 }] }) });
    expect(codes(r)).toContain('wrong-leaf');
  });
  it('refuses ANYONECANPAY (and NONE/SINGLE)', async () => {
    for (const sighashType of [SigHash.ALL_ANYONECANPAY, SigHash.NONE, SigHash.SINGLE]) {
      const r = await decide({ psbt: buildPsbt({ inputs: [{ ...utxos[0], sighashType }], outputs: [{ address: payee, amount: 1_000_000 }, { address: vault.address, amount: 1_998_000 }] }) });
      expect(codes(r)).toContain('sighash');
    }
  });
  it('refuses an input that is no longer unspent', async () => {
    const r = await decide({ psbt: buildPsbt() }, { reader: fakeReader({ utxos: [utxos[0]] }) });
    expect(codes(r)).toEqual(['input-not-unspent']);
  });
  it('refuses inputs already in a live approval, but lets a self-spend rotate them', async () => {
    const first = await decide({ psbt: buildPsbt() });
    expect(first.decision.approved).toBe(true);
    if (!first.decision.approved) return;
    const again = await decide({ psbt: buildPsbt({ outputs: [{ address: payee, amount: 1_000_000 }, { address: vault.address, amount: 2_998_000 }] }) }, { approvals: [first.decision.approval] });
    expect(codes(again)).toEqual(['inputs-already-approved']);
    const p = await policy();
    const rotate = await decide({ psbt: bitcoinSelfSpendPsbt(leg(p), REGTEST, guardX, utxos, 1500) }, { approvals: [first.decision.approval] });
    expect(rotate.decision.approved).toBe(true);
    if (rotate.decision.approved) { expect(rotate.decision.approval.self).toBe(true); expect(rotate.decision.approval.outputs).toEqual([]); }
    // Once the rotation spent the inputs, the old approval is dead; while its own tx spent them, it stays live.
    const ctxAfter = { height: 1001, time: NOW, utxos: [], spentBy: { [`${utxos[0].txid}:0`]: 'ff'.repeat(32), [`${utxos[1].txid}:1`]: 'ff'.repeat(32) } };
    expect(bitcoinAdapter.approvalLive(first.decision.approval, ctxAfter)).toBe(false);
    const ctxFlight = { ...ctxAfter, spentBy: { [`${utxos[0].txid}:0`]: first.decision.approval.intentHash, [`${utxos[1].txid}:1`]: first.decision.approval.intentHash } };
    expect(bitcoinAdapter.approvalLive(first.decision.approval, ctxFlight)).toBe(true);
    expect(bitcoinAdapter.approvalLive(first.decision.approval, { height: 1, time: NOW })).toBe(true);
  });
  it('refuses a destination not on the list, a valued OP_RETURN, and a far nLockTime', async () => {
    const r = await decide({ psbt: buildPsbt({ outputs: [{ address: attacker, amount: 1_000_000 }, { script: '6a0474657374', amount: 10 }, { address: vault.address, amount: 2_997_000 }] }) });
    expect(codes(r)).toEqual(expect.arrayContaining(['destination-not-allowed', 'op-return-value']));
    const memo = await decide({ psbt: buildPsbt({ outputs: [{ address: payee, amount: 1_000_000 }, { script: '6a0474657374', amount: 0 }, { address: vault.address, amount: 2_998_000 }] }) });
    expect(memo.decision.approved).toBe(true);
    const tx = Transaction.fromPSBT(fromB64(buildPsbt()), { allowUnknownOutputs: true, lockTime: 0 });
    const locked = new Transaction({ allowUnknownOutputs: true, lockTime: 2000 });
    for (let i = 0; i < tx.inputsLength; i++) locked.addInput(tx.getInput(i));
    for (let i = 0; i < tx.outputsLength; i++) locked.addOutput(tx.getOutput(i));
    expect(codes(await decide({ psbt: toB64(locked.toPSBT()) }))).toEqual(['locktime-ahead']);
  });
  it('approves a self-spend back to the vault', async () => {
    const p = await policy();
    const r = await decide({ psbt: bitcoinSelfSpendPsbt(leg(p), REGTEST, guardX, [utxos[1]], 1000) });
    expect(r.decision.approved).toBe(true);
    if (r.decision.approved) expect(r.decision.approval.self).toBe(true);
  });
});

describe('outflow guard — bitcoin reconciliation over Esplora', () => {
  it('matches approved txids, flags unknown spends and recovery-leaf spends', async () => {
    const p = await policy();
    const approved = await decide({ psbt: buildPsbt() });
    if (!approved.decision.approved) throw new Error('expected approval');
    const routineWitness = ['aa'.repeat(64), '', 'bb'.repeat(64), 'cc'.repeat(64), vault.leaves.routine.script, vault.leaves.routine.controlBlock];
    const recoveryWitness = ['', 'dd'.repeat(64), 'ee'.repeat(64), vault.leaves.recovery.script, vault.leaves.recovery.controlBlock];
    const spend = (txid: string, height: number, witness: string[], dest = payee) => ({
      txid, fee: 2000, status: { confirmed: true, block_height: height, block_hash: 'h'.repeat(64), block_time: 1_796_000_000 + height },
      vin: [{ txid: utxos[0].txid, vout: 0, prevout: { scriptpubkey: vault.script, value: 3_000_000 }, witness }],
      vout: [{ scriptpubkey: bitcoinScriptOf(dest, REGTEST)!, scriptpubkey_address: dest, value: 2_000_000 }, { scriptpubkey: vault.script, scriptpubkey_address: vault.address, value: 998_000 }],
    });
    const deposit = { txid: rtxid(), fee: 200, status: { confirmed: true, block_height: 1003 }, vin: [{ txid: rtxid(), vout: 0, prevout: { scriptpubkey: '0014' + '11'.repeat(20), value: 9_000_000 }, witness: [] }], vout: [{ scriptpubkey: vault.script, scriptpubkey_address: vault.address, value: 8_000_000 }] };
    const unknown = rtxid(); const broke = rtxid();
    const chain = [spend(broke, 1005, recoveryWitness), spend(unknown, 1004, routineWitness, attacker), deposit, spend(approved.decision.approval.intentHash, 1002, routineWitness), spend(rtxid(), 990, routineWitness)];
    const seen: string[] = [];
    const http = async (path: string) => {
      seen.push(path);
      const body = path === '/blocks/tip/height' ? '1006' : path === `/address/${vault.address}/txs/chain` ? JSON.stringify(chain) : path.endsWith('/utxo') ? JSON.stringify([]) : path.endsWith('/txs/mempool') ? '[]' : null;
      return body === null ? new Response('not found', { status: 404 }) : new Response(body, { status: 200 });
    };
    const reader = bitcoinReader(http);
    const out = await reader.outflows(leg(p), 1000);
    expect(out.complete).toBe(true);
    expect(out.head).toBe(1006);
    expect(out.txs.map((t) => t.height)).toEqual([1002, 1004, 1005]);
    expect(out.txs[0].outputs).toEqual([{ destination: payee, asset: 'native', amount: '2000000' }]);
    const report = await reconcileGroup(p, [approved.decision.approval], [{ legId: 'btc-vault', txs: out.txs, complete: out.complete }]);
    expect(report.findings.map((f) => f.state)).toEqual(['matched', 'unapproved', 'governance-change']);
    expect(report.findings[2].message).toMatch(/recovery-path spend/);
    expect(report.clean).toBe(false);
    const ctx = await reader.context(leg(p));
    expect(ctx.height).toBe(1006);
    expect((ctx.spentBy as Record<string, string>)[`${utxos[0].txid}:0`]).toBe(broke);
  });
  it('a full page of newer transactions without reaching the start height paginates, and a cap reports a gap', async () => {
    const p = await policy();
    const page = (from: number) => Array.from({ length: 25 }, (_, i) => ({ txid: `${from + i}`.padStart(64, '0'), status: { block_height: 5000 - from - i }, vin: [], vout: [] }));
    const http = async (path: string) => new Response(path === '/blocks/tip/height' ? '5000' : JSON.stringify(page(path.includes('/chain/') ? 25 : 0)), { status: 200 });
    const r = await bitcoinReader(http, { maxPages: 2 }).outflows(leg(p), 10);
    expect(r.complete).toBe(false);
  });
});
