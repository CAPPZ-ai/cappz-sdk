// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { ed25519 } from '@noble/curves/ed25519.js';
import { toHex } from '../lib/identity/canonical';
import { groupIdFor, guardSeed, signPolicy, acceptPolicy } from '../lib/treasury/outflowGuard/policy';
import { reconcileGroup } from '../lib/treasury/outflowGuard/core';
import { decideCosign, guardIdentities, setupStatus, type GuardDeps } from '../lib/treasury/outflowGuard/service';
import { ledgerById } from '../lib/treasury/outflowGuard/ledgers';
import { solanaAdapter, solanaReader, solanaIntentHash, splMultisigLayout, solanaFromBase64, solanaToBase64, SolanaBlockhashCache, type SolRpc } from '../lib/treasury/outflowGuard/adapters/solana';
import { base58Decode, base58Encode } from '../lib/treasury/outflowGuard/solana/base58';
import {
  COMPUTE_BUDGET_PROGRAM, SYSTEM_PROGRAM, TOKEN_PROGRAM, WRAPPED_SOL_MINT, encodeMessage, encodeShortVec, le32, le64, parseMessage, type SolMessage,
} from '../lib/treasury/outflowGuard/solana/message';
import { MULTISIG_LEN, TOKEN_ACCOUNT_LEN, decodeTokenAccount, multisigInvariantProblems } from '../lib/treasury/outflowGuard/solana/token';
import type { OutflowGroupPolicy, OutflowApprovalV2 } from '../lib/treasury/outflowGuard/types';

const NOW = '2026-12-10T12:00:00.000Z';
const SECRET = 'cd'.repeat(32);
const LEDGER = ledgerById('solana/devnet')!;
const key = () => { const s = ed25519.utils.randomSecretKey(); return { secret: s, pub: base58Encode(ed25519.getPublicKey(s)) }; };
const owners = [ed25519.utils.randomSecretKey(), ed25519.utils.randomSecretKey(), ed25519.utils.randomSecretKey()];
const ownerKeys = owners.map((s) => toHex(ed25519.getPublicKey(s)));

const op = key(); const rec1 = key(); const rec2 = key();
const multisig = key().pub; const usdc = key().pub;
const vaultA = key().pub; const vaultB = key().pub; const vaultW = key().pub;
const payee = key().pub; const attacker = key().pub; const foreign = key().pub;
const BH = key().pub; const OLD_BH = key().pub;

async function policy(): Promise<OutflowGroupPolicy> {
  const genesis = { owners: { keys: ownerKeys, quorum: 2 }, salt: 'salt-solana-0001' };
  return {
    kind: 'cappz-outflow-policy/v2', groupId: await groupIdFor(genesis.owners, genesis.salt), genesis, version: 1, owners: genesis.owners, windowHours: 24,
    legs: [{
      id: 'sol-hot', ledger: 'solana/devnet', account: multisig, destinations: [{ address: payee, label: 'Desk' }],
      limits: [{ asset: usdc, perTx: '1000000', perWindow: '5000000' }, { asset: WRAPPED_SOL_MINT, perTx: '1000000000', perWindow: '2000000000' }],
      maxFee: '20000', maxValidityAhead: 200,
      setup: { tokenAccounts: [{ address: vaultA, mint: usdc }, { address: vaultB, mint: usdc }, { address: vaultW, mint: WRAPPED_SOL_MINT }], operators: [op.pub], perSpend: 1, recovery: [rec1.pub, rec2.pub] },
    }],
    containment: { triggers: ['unapproved', 'delegation', 'governance-change'] },
  };
}
const seedFor = (g: string, l: string, i: string) => guardSeed(SECRET, g, l, i);

// ── Message building, byte by byte ──────────────────────────────────────────
interface Ix { program: string; accounts: Array<{ key: string; signer?: boolean; writable?: boolean }>; data: number[] }
const transferIx = (src: string, dst: string, amount: bigint, signers: string[]): Ix => ({ program: TOKEN_PROGRAM, accounts: [{ key: src, writable: true }, { key: dst, writable: true }, { key: multisig }, ...signers.map((k) => ({ key: k, signer: true }))], data: [3, ...le64(amount)] });
const transferCheckedIx = (src: string, mint: string, dst: string, amount: bigint, signers: string[]): Ix => ({ program: TOKEN_PROGRAM, accounts: [{ key: src, writable: true }, { key: mint }, { key: dst, writable: true }, { key: multisig }, ...signers.map((k) => ({ key: k, signer: true }))], data: [12, ...le64(amount), 6] });
const cuLimit = (n: number): Ix => ({ program: COMPUTE_BUDGET_PROGRAM, accounts: [], data: [2, ...le32(n)] });
const cuPrice = (n: bigint): Ix => ({ program: COMPUTE_BUDGET_PROGRAM, accounts: [], data: [3, ...le64(n)] });

/** Compile instructions into a message the way the runtime orders keys: writable signers, readonly signers, writable, readonly. */
function compile(feePayer: string, ixs: Ix[], blockhash = BH, version: 'legacy' | 0 = 'legacy', lookups: SolMessage['addressTableLookups'] = []): SolMessage {
  const meta = new Map<string, { signer: boolean; writable: boolean }>();
  const touch = (k: string, signer = false, writable = false) => { const m = meta.get(k) ?? { signer: false, writable: false }; meta.set(k, { signer: m.signer || signer, writable: m.writable || writable }); };
  touch(feePayer, true, true);
  for (const ix of ixs) { for (const a of ix.accounts) touch(a.key, a.signer, a.writable); touch(ix.program); }
  const all = [...meta];
  const group = (s: boolean, w: boolean) => all.filter(([k, m]) => k !== feePayer && m.signer === s && m.writable === w).map(([k]) => k);
  const keys = [feePayer, ...group(true, true), ...group(true, false), ...group(false, true), ...group(false, false)];
  const nSig = 1 + group(true, true).length + group(true, false).length;
  return {
    version, header: { numRequiredSignatures: nSig, numReadonlySigned: group(true, false).length, numReadonlyUnsigned: group(false, false).length },
    accountKeys: keys, recentBlockhash: blockhash,
    instructions: ixs.map((ix) => ({ programIdIndex: keys.indexOf(ix.program), accounts: ix.accounts.map((a) => keys.indexOf(a.key)), data: new Uint8Array(ix.data) })),
    addressTableLookups: lookups,
  };
}
const unsignedOf = (m: SolMessage) => ({ message: solanaToBase64(encodeMessage(m)) });

function fakeRpc(over: Record<string, (params: unknown[]) => unknown> = {}): SolRpc {
  return (async (method: string, params: unknown[]) => {
    if (over[method]) return over[method](params);
    if (method === 'getBlockHeight') return 1000;
    if (method === 'getLatestBlockhash') return { context: { slot: 5000 }, value: { blockhash: BH, lastValidBlockHeight: 1150 } };
    throw new Error(`unexpected ${method}`);
  }) as SolRpc;
}
const ctxWith = (bh = BH, lvbh = 1150) => ({ height: 1000, time: NOW, recentBlockhashes: [{ blockhash: bh, lastValidBlockHeight: lvbh }] });

async function guardPub() {
  const p = await policy();
  const id = (await guardIdentities({ adapters: { solana: solanaAdapter }, readers: () => null, seed: seedFor }, p))[0].guard.id;
  return { p, guard: id };
}

describe('solana outflow guard — encodings', () => {
  it('base58 round-trips and knows the program ids', () => {
    expect(base58Encode(new Uint8Array(32))).toBe(SYSTEM_PROGRAM);
    expect(base58Decode(TOKEN_PROGRAM)).toHaveLength(32);
    expect(base58Encode(base58Decode(TOKEN_PROGRAM))).toBe(TOKEN_PROGRAM);
    expect(base58Encode(new Uint8Array([0, 0, 1, 2, 255]))).toBe('11' + base58Encode(new Uint8Array([1, 2, 255])));
    expect(() => base58Decode('0OIl')).toThrow();
  });
  it('shortvec matches the compact-u16 encoding', () => {
    expect(encodeShortVec(0)).toEqual([0]);
    expect(encodeShortVec(127)).toEqual([0x7f]);
    expect(encodeShortVec(128)).toEqual([0x80, 0x01]);
    expect(encodeShortVec(16384)).toEqual([0x80, 0x80, 0x01]);
  });
  it('the parser reads back exactly what the encoder wrote, and refuses trailing bytes', () => {
    const m = compile(op.pub, [cuLimit(100_000), transferIx(vaultA, payee, 5n, [op.pub])]);
    const bytes = encodeMessage(m);
    expect(parseMessage(bytes)).toEqual(m);
    expect(() => parseMessage(new Uint8Array([...bytes, 0]))).toThrow(/trailing/);
  });
});

describe('solana outflow guard — weighted multisig layout', () => {
  const g = key().pub;
  it('with recovery: m = 2n+2, guard 2n+2−k, operators 1, recovery n+1', () => {
    const l = splMultisigLayout(g, [op.pub], 1, [rec1.pub, rec2.pub]);
    expect(l.m).toBe(4);
    expect(l.signers.filter((k) => k === g)).toHaveLength(3);
    expect(l.signers.filter((k) => k === rec1.pub)).toHaveLength(2);
    expect(l.signers).toHaveLength(8);
    expect(multisigInvariantProblems(l, g, [op.pub], 1, [rec1.pub, rec2.pub])).toEqual([]);
  });
  it('without recovery: m = n+1, guard n+1−k', () => {
    const ops = [key().pub, key().pub, key().pub];
    const l = splMultisigLayout(g, ops, 2);
    expect(l.m).toBe(4);
    expect(l.signers.filter((k) => k === g)).toHaveLength(2);
    expect(l.signers).toHaveLength(5);
  });
  it('refuses what does not fit 11 positions, duplicates and a single recovery key', () => {
    expect(() => splMultisigLayout(g, [op.pub, key().pub], 1, [rec1.pub, rec2.pub])).toThrow(/only one operator fits/);
    expect(() => splMultisigLayout(g, Array.from({ length: 8 }, () => key().pub), 1)).toThrow(/positions/);
    expect(() => splMultisigLayout(g, [g], 1)).toThrow(/different keys/);
    expect(() => splMultisigLayout(g, [op.pub], 1, [rec1.pub])).toThrow(/exactly 2/);
  });
  it('flags a layout where the guard alone or the operators alone reach m', () => {
    expect(multisigInvariantProblems({ m: 4, signers: [g, g, g, g, op.pub] }, g, [op.pub], 1).join(' ')).toMatch(/guard alone/);
    expect(multisigInvariantProblems({ m: 1, signers: [g, op.pub] }, g, [op.pub], 1).join(' ')).toMatch(/operators together/);
  });
});

describe('solana outflow guard — co-signing', () => {
  it('approves an in-policy transfer end to end and signs the exact message bytes', async () => {
    const { p, guard } = await guardPub();
    const msg = compile(op.pub, [cuLimit(200_000), cuPrice(1000n), transferIx(vaultA, payee, 500_000n, [op.pub, guard])]);
    const deps: GuardDeps = { adapters: { solana: solanaAdapter }, readers: () => solanaReader(fakeRpc()), seed: seedFor };
    const r = await decideCosign(deps, { policy: p, legId: 'sol-hot', unsigned: unsignedOf(msg), approvals: [], recon: null, contexts: new Map(), paused: null, now: NOW });
    expect(r.decision.approved ? [] : r.decision.reasons).toEqual([]);
    if (!r.decision.approved) return;
    expect(r.decision.approval.fee).toBe('10200'); // 2 × 5000 + ceil(1000 × 200000 / 1e6)
    expect(r.decision.approval.outputs).toEqual([{ destination: payee, asset: usdc, amount: '500000' }]);
    expect(r.decision.approval.replay).toEqual({ kind: 'blockhash', value: BH });
    expect(r.decision.approval.expires).toEqual({ kind: 'block', value: 1150 });
    const bytes = encodeMessage(msg);
    expect(r.decision.approval.intentHash).toBe(solanaIntentHash(bytes));
    const sig = r.signature!;
    expect(sig.publicKey).toBe(guard);
    expect(msg.accountKeys[Number(sig.signerIndex)]).toBe(guard);
    expect(ed25519.verify(base58Decode(String(sig.signature)), bytes, base58Decode(guard))).toBe(true);
  });
  it('a TransferChecked with the right mint is accepted; the wrong mint is refused', async () => {
    const { p, guard } = await guardPub();
    const ok = await solanaAdapter.parse(p.legs[0], LEDGER, unsignedOf(compile(op.pub, [transferCheckedIx(vaultA, usdc, payee, 10n, [op.pub, guard])])), ctxWith());
    expect(ok.reasons).toEqual([]);
    const bad = await solanaAdapter.parse(p.legs[0], LEDGER, unsignedOf(compile(op.pub, [transferCheckedIx(vaultA, WRAPPED_SOL_MINT, payee, 10n, [op.pub, guard])])), ctxWith());
    expect(bad.reasons.map((r) => r.code)).toContain('mint-mismatch');
  });
  it('a transfer between vault token accounts is a self-spend and is approved', async () => {
    const { p, guard } = await guardPub();
    const deps: GuardDeps = { adapters: { solana: solanaAdapter }, readers: () => solanaReader(fakeRpc()), seed: seedFor };
    const r = await decideCosign(deps, { policy: p, legId: 'sol-hot', unsigned: unsignedOf(compile(op.pub, [transferIx(vaultA, vaultB, 9_000_000n, [op.pub, guard])])), approvals: [], recon: null, contexts: new Map(), paused: null, now: NOW });
    expect(r.parsed?.kind).toBe('self');
    expect(r.decision.approved).toBe(true);
  });
  it('refuses a destination not on the list', async () => {
    const { p, guard } = await guardPub();
    const deps: GuardDeps = { adapters: { solana: solanaAdapter }, readers: () => solanaReader(fakeRpc()), seed: seedFor };
    const r = await decideCosign(deps, { policy: p, legId: 'sol-hot', unsigned: unsignedOf(compile(op.pub, [transferIx(vaultA, attacker, 5n, [op.pub, guard])])), approvals: [], recon: null, contexts: new Map(), paused: null, now: NOW });
    expect(r.decision.approved ? [] : r.decision.reasons.map((x) => x.code)).toEqual(['destination-not-allowed']);
    expect(r.signature).toBeUndefined();
  });

  const codesOf = async (ixs: (guard: string) => Ix[], opts: { bh?: string; ctx?: ReturnType<typeof ctxWith>; v0lookup?: boolean } = {}) => {
    const { p, guard } = await guardPub();
    const m = compile(op.pub, ixs(guard), opts.bh ?? BH, opts.v0lookup ? 0 : 'legacy', opts.v0lookup ? [{ table: key().pub, writable: [0], readonly: [] }] : []);
    return (await solanaAdapter.parse(p.legs[0], LEDGER, unsignedOf(m), opts.ctx ?? ctxWith())).reasons.map((r) => r.code);
  };
  it('refuses a durable nonce', async () => {
    const nonce = key().pub;
    expect(await codesOf((g) => [{ program: SYSTEM_PROGRAM, accounts: [{ key: nonce, writable: true }, { key: 'SysvarRecentB1ockHashes11111111111111111111' }, { key: op.pub, signer: true }], data: [4, 0, 0, 0] }, transferIx(vaultA, payee, 5n, [op.pub, g])]))
      .toContain('durable-nonce');
  });
  it('refuses an unknown blockhash and one valid too far ahead', async () => {
    expect(await codesOf((g) => [transferIx(vaultA, payee, 5n, [op.pub, g])], { bh: OLD_BH })).toEqual(['blockhash-unknown']);
    expect(await codesOf((g) => [transferIx(vaultA, payee, 5n, [op.pub, g])], { ctx: ctxWith(BH, 1500) })).toEqual(['expiry-too-far']);
  });
  it('refuses a v0 message with address lookup tables', async () => {
    expect(await codesOf((g) => [transferIx(vaultA, payee, 5n, [op.pub, g])], { v0lookup: true })).toContain('address-lookup-table');
  });
  it('refuses Approve and SetAuthority on a vault account as governance changes', async () => {
    const approve = (g: string): Ix => ({ program: TOKEN_PROGRAM, accounts: [{ key: vaultA, writable: true }, { key: attacker }, { key: multisig }, { key: op.pub, signer: true }, { key: g, signer: true }], data: [4, ...le64(1n << 60n)] });
    const setAuth = (g: string): Ix => ({ program: TOKEN_PROGRAM, accounts: [{ key: vaultA, writable: true }, { key: multisig }, { key: op.pub, signer: true }, { key: g, signer: true }], data: [6, 2, 1, ...base58Decode(attacker)] });
    expect(await codesOf((g) => [approve(g)])).toEqual(['governance-change', 'no-transfer']);
    expect(await codesOf((g) => [setAuth(g), transferIx(vaultA, payee, 5n, [op.pub, g])])).toEqual(['governance-change']);
  });
  it('refuses a foreign program, a source outside the vault and a transfer without the guard', async () => {
    expect(await codesOf((g) => [{ program: foreign, accounts: [{ key: vaultA, writable: true }], data: [1] }, transferIx(vaultA, payee, 5n, [op.pub, g])])).toEqual(['program-not-allowed']);
    expect(await codesOf((g) => [transferIx(attacker, payee, 5n, [op.pub, g])])).toContain('source-not-vault');
    expect(await codesOf(() => [transferIx(vaultA, payee, 5n, [op.pub])])).toContain('guard-not-signer');
  });
  it('cosign refuses a message whose guard signer is not this leg\'s guard', async () => {
    const { p } = await guardPub();
    const impostor = key().pub;
    const m = compile(op.pub, [transferIx(vaultA, payee, 5n, [op.pub, impostor])]);
    const parsed = await solanaAdapter.parse(p.legs[0], LEDGER, unsignedOf(m), ctxWith());
    expect(parsed.reasons).toEqual([]);
    await expect(solanaAdapter.cosign(p.legs[0], LEDGER, unsignedOf(m), parsed, await seedFor(p.groupId, 'solana/devnet', 'sol-hot'))).rejects.toThrow(/not a required signer|not this leg/);
  });
  it('legProblem: limits must be mints of vault accounts; native is refused; the policy is accepted', async () => {
    const p = await policy();
    expect(solanaAdapter.legProblem(p.legs[0], LEDGER)).toBeNull();
    expect(solanaAdapter.legProblem({ ...p.legs[0], limits: [{ asset: 'native', perTx: '1', perWindow: '1' }] }, LEDGER)).toMatch(/native SOL/);
    expect(solanaAdapter.legProblem({ ...p.legs[0], limits: [{ asset: attacker, perTx: '1', perWindow: '1' }] }, LEDGER)).toMatch(/not the mint/);
    expect((await acceptPolicy({ policy: p, signatures: [signPolicy(p, owners[0]), signPolicy(p, owners[1])] }, null, { adapters: { solana: solanaAdapter } })).ok).toBe(true);
  });
});

// ── Setup facts ─────────────────────────────────────────────────────────────
function multisigData(m: number, signers: string[]): string {
  const d = new Uint8Array(MULTISIG_LEN); d[0] = m; d[1] = signers.length; d[2] = 1;
  signers.forEach((s, i) => d.set(base58Decode(s), 3 + 32 * i));
  return solanaToBase64(d);
}
function tokenAccountData(mint: string, owner: string, o: { delegate?: string; amount?: bigint } = {}): string {
  const d = new Uint8Array(TOKEN_ACCOUNT_LEN);
  d.set(base58Decode(mint), 0); d.set(base58Decode(owner), 32); d.set(le64(o.amount ?? 1000n), 64);
  if (o.delegate) { d.set([1, 0, 0, 0], 72); d.set(base58Decode(o.delegate), 76); d.set(le64(77n), 121); }
  d[108] = 1;
  return solanaToBase64(d);
}

describe('solana outflow guard — setup check', () => {
  const rpcFor = (guard: string, delegate?: string) => fakeRpc({
    getMultipleAccounts: () => {
      const l = splMultisigLayout(guard, [op.pub], 1, [rec1.pub, rec2.pub]);
      return { value: [
        { owner: TOKEN_PROGRAM, data: [multisigData(l.m, [...l.signers].reverse()), 'base64'] },
        { owner: TOKEN_PROGRAM, data: [tokenAccountData(usdc, multisig, { delegate }), 'base64'] },
        { owner: TOKEN_PROGRAM, data: [tokenAccountData(usdc, multisig), 'base64'] },
        { owner: TOKEN_PROGRAM, data: [tokenAccountData(WRAPPED_SOL_MINT, multisig), 'base64'] },
      ] };
    },
  });
  it('decodes the token account layout', () => {
    const a = decodeTokenAccount(solanaFromBase64(tokenAccountData(usdc, multisig, { delegate: attacker, amount: 42n })));
    expect(a).toMatchObject({ mint: usdc, owner: multisig, amount: 42n, delegate: attacker, delegatedAmount: 77n, state: 'initialized', closeAuthority: null, isNative: null });
  });
  it('load-bearing when the multisig matches the layout (in any order)', async () => {
    const { p, guard } = await guardPub();
    const st = await setupStatus({ adapters: { solana: solanaAdapter }, readers: () => solanaReader(rpcFor(guard)), seed: seedFor }, p);
    expect(st[0].check.state).toBe('guard-load-bearing');
  });
  it('a delegate on a vault token account is blocking', async () => {
    const { p, guard } = await guardPub();
    const st = await setupStatus({ adapters: { solana: solanaAdapter }, readers: () => solanaReader(rpcFor(guard, attacker)), seed: seedFor }, p);
    expect(st[0].check.state).toBe('guard-bypassable');
    expect(st[0].check.findings.find((f) => f.code === 'token-delegate')?.blocking).toBe(true);
  });
  it('a multisig that does not list the guard is blocking; missing facts are unknown', async () => {
    const { p } = await guardPub();
    const other = key().pub;
    const st = await setupStatus({ adapters: { solana: solanaAdapter }, readers: () => solanaReader(rpcFor(other)), seed: seedFor }, p);
    expect(st[0].check.findings.map((f) => f.code)).toContain('multisig-mismatch');
    expect(solanaAdapter.checkSetup(p.legs[0], LEDGER, { id: other, publicKey: other }, null).state).toBe('unknown');
  });
});

// ── Reconciliation from canned getTransaction JSON ──────────────────────────
function wire(m: SolMessage): string {
  const msg = encodeMessage(m);
  const sigs = new Uint8Array(64 * m.header.numRequiredSignatures);
  return solanaToBase64(new Uint8Array([...encodeShortVec(m.header.numRequiredSignatures), ...sigs, ...msg]));
}
const bal = (m: SolMessage, account: string, mint: string, amount: bigint) => ({ accountIndex: m.accountKeys.indexOf(account), mint, owner: multisig, programId: TOKEN_PROGRAM, uiTokenAmount: { amount: amount.toString(), decimals: 6 } });

describe('solana outflow guard — reconciliation', () => {
  it('matches approvals, flags unapproved outflows and delegations; skips deposits', async () => {
    const { p, guard } = await guardPub();
    const good = compile(op.pub, [transferIx(vaultA, payee, 500_000n, [op.pub, guard])]);
    const evil = compile(op.pub, [transferIx(vaultA, attacker, 4_000_000n, [op.pub, guard])], OLD_BH);
    const approve = compile(op.pub, [{ program: TOKEN_PROGRAM, accounts: [{ key: vaultB, writable: true }, { key: attacker }, { key: multisig }, { key: op.pub, signer: true }, { key: guard, signer: true }], data: [4, ...le64(999n)] }]);
    const deposit = compile(payee, [{ program: TOKEN_PROGRAM, accounts: [{ key: payee, writable: true }, { key: vaultA, writable: true }, { key: payee, signer: true }], data: [3, ...le64(1n)] }]);
    const txs: Record<string, unknown> = {
      s1: { slot: 101, blockTime: 1_797_000_000, transaction: [wire(good), 'base64'], meta: { err: null, fee: 5000, preTokenBalances: [bal(good, vaultA, usdc, 9_000_000n)], postTokenBalances: [bal(good, vaultA, usdc, 8_500_000n)] } },
      s2: { slot: 102, blockTime: 1_797_000_100, transaction: [wire(evil), 'base64'], meta: { err: null, fee: 5000, preTokenBalances: [bal(evil, vaultA, usdc, 8_500_000n)], postTokenBalances: [bal(evil, vaultA, usdc, 4_500_000n)] } },
      s3: { slot: 103, blockTime: 1_797_000_200, transaction: [wire(approve), 'base64'], meta: { err: null, fee: 5000, preTokenBalances: [bal(approve, vaultB, usdc, 1n)], postTokenBalances: [bal(approve, vaultB, usdc, 1n)] } },
      s4: { slot: 104, blockTime: 1_797_000_300, transaction: [wire(deposit), 'base64'], meta: { err: null, fee: 5000, preTokenBalances: [bal(deposit, vaultA, usdc, 4_500_000n)], postTokenBalances: [bal(deposit, vaultA, usdc, 4_500_001n)] } },
    };
    const sigsBy: Record<string, Array<{ signature: string; slot: number }>> = {
      [vaultA]: [{ signature: 's4', slot: 104 }, { signature: 's2', slot: 102 }, { signature: 's1', slot: 101 }, { signature: 's0', slot: 90 }],
      [vaultB]: [{ signature: 's3', slot: 103 }],
    };
    const rpc = fakeRpc({
      getSignaturesForAddress: (params) => sigsBy[String(params[0])] ?? [],
      getTransaction: (params) => txs[String(params[0])] ?? null,
    });
    const read = await solanaReader(rpc).outflows(p.legs[0], 95);
    expect(read.complete).toBe(true);
    expect(read.head).toBe(104);
    expect(read.txs.map((t) => t.txid)).toEqual(['s1', 's2', 's3']);
    expect(read.txs[1].outputs).toEqual([{ destination: attacker, asset: usdc, amount: '4000000' }]);

    const approval: OutflowApprovalV2 = { kind: 'cappz-outflow-approval/v2', groupId: p.groupId, policyHash: 'h', legId: 'sol-hot', ledger: 'solana/devnet', intentHash: solanaIntentHash(encodeMessage(good)), account: multisig, self: false, outputs: [{ destination: payee, asset: usdc, amount: '500000' }], fee: '10000', replay: { kind: 'blockhash', value: BH }, expires: { kind: 'block', value: 1150 }, issuedAt: NOW };
    const r = await reconcileGroup(p, [approval], [{ legId: 'sol-hot', txs: read.txs, complete: read.complete }]);
    expect(r.findings.map((f) => f.state)).toEqual(['matched', 'unapproved', 'delegation']);
    expect(r.findings[2].message).toMatch(/Approve/);
    expect(r.clean).toBe(false);
  });
  it('a capped read is incomplete and never splits a slot', async () => {
    const { p } = await guardPub();
    const m = compile(op.pub, [transferIx(vaultA, payee, 1n, [op.pub, key().pub])]);
    const tx = (slot: number) => ({ slot, blockTime: null, transaction: [wire(m), 'base64'], meta: { err: null, fee: 5000, preTokenBalances: [bal(m, vaultA, usdc, 2n)], postTokenBalances: [bal(m, vaultA, usdc, 1n)] } });
    const rpc = fakeRpc({
      getSignaturesForAddress: (params) => (params[0] === vaultA ? [{ signature: 'c', slot: 12 }, { signature: 'b', slot: 11 }, { signature: 'a', slot: 11 }] : []),
      getTransaction: (params) => tx(params[0] === 'c' ? 12 : 11),
    });
    const read = await solanaReader(rpc, { maxTxs: 1 }).outflows(p.legs[0], 10);
    expect(read.complete).toBe(false);
    expect(read.head).toBe(11);
    expect(read.txs).toHaveLength(2);
  });
  it('the reader remembers the blockhashes it fetched', async () => {
    const cache = new SolanaBlockhashCache(2);
    let n = 0;
    const rpc = fakeRpc({ getLatestBlockhash: () => ({ value: { blockhash: [BH, OLD_BH, payee][n++], lastValidBlockHeight: 1150 } }) });
    const reader = solanaReader(rpc, { blockhashes: cache });
    const { p } = await guardPub();
    await reader.context(p.legs[0]); await reader.context(p.legs[0]);
    const c = await reader.context(p.legs[0]);
    expect((c.recentBlockhashes as Array<{ blockhash: string }>).map((b) => b.blockhash)).toEqual([OLD_BH, payee]);
  });
});
