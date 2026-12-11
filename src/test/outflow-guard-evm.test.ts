// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { ed25519 } from '@noble/curves/ed25519.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { toHex } from '../lib/identity/canonical';
import { acceptPolicy, groupIdFor, guardSeed, signPolicy } from '../lib/treasury/outflowGuard/policy';
import { reconcileGroup } from '../lib/treasury/outflowGuard/core';
import { decideCosign, setupStatus, type GuardDeps } from '../lib/treasury/outflowGuard/service';
import { ledgerById } from '../lib/treasury/outflowGuard/ledgers';
import { ERC20_SELECTORS, evmAdapter, evmReader, evmSelfSpend, recoverSigner, safeTxHash, TRANSFER_TOPIC, type EthRpc } from '../lib/treasury/outflowGuard/adapters/evm';
import { addressTopic, encodeCall, normAddress, selectorOf, topicOf, ZERO_ADDRESS } from '../lib/treasury/outflowGuard/evm/abi';
import { bigintToFixed, bytesToHex, concatBytes, hexToBytes, rlpDecode, rlpEncode } from '../lib/treasury/outflowGuard/evm/rlp';
import {
  decodeExecTransaction, DOMAIN_SEPARATOR_TYPEHASH, FALLBACK_HANDLER_STORAGE_SLOT, GUARD_STORAGE_SLOT, SAFE_EVENTS, SAFE_SELECTORS, SAFE_TX_TYPE, SAFE_TX_TYPEHASH, SENTINEL,
  type SafeTxInput,
} from '../lib/treasury/outflowGuard/evm/safe';
import type { OutflowGroupPolicy, OutflowLeg } from '../lib/treasury/outflowGuard/types';

const NOW = '2026-12-10T12:00:00.000Z';
const utf8 = (s: string) => new TextEncoder().encode(s);
const kh = (s: string) => bytesToHex(keccak_256(utf8(s)));
const owners = [ed25519.utils.randomSecretKey(), ed25519.utils.randomSecretKey()];
const ownerKeys = owners.map((s) => toHex(ed25519.getPublicKey(s)));
const SECRET = 'cd'.repeat(32);
const A = (b: string) => `0x${b.repeat(20)}`;
const VAULT = A('11'); const OPS = A('0b'); const REC = A('0c'); const USDC = A('aa'); const DESK = A('de'); const THIEF = A('ee');
const OP_KEYS = [A('01'), A('02')]; const REC_KEYS = [A('03'), A('04')];
const LEDGER = ledgerById('evm/11155111')!;

const leg: OutflowLeg = {
  id: 'eth-vault', ledger: 'evm/11155111', account: VAULT, destinations: [{ address: DESK, label: 'Exchange desk' }],
  limits: [{ asset: 'native', perTx: '1000000000000000000', perWindow: '2000000000000000000' }, { asset: USDC, perTx: '500000000', perWindow: '1000000000' }],
  maxFee: '1', maxValidityAhead: 1, setup: { operatorsSafe: OPS, recoverySafe: REC, safeVersion: '1.4.1' },
};
async function policy(): Promise<OutflowGroupPolicy> {
  const genesis = { owners: { keys: ownerKeys, quorum: 2 }, salt: 'evm-salt-0123456789' };
  return { kind: 'cappz-outflow-policy/v2', groupId: await groupIdFor(genesis.owners, genesis.salt), genesis, version: 1, owners: genesis.owners, windowHours: 24, legs: [leg], containment: { triggers: ['unapproved', 'delegation', 'governance-change'] } };
}
const tx = (o: Partial<SafeTxInput> = {}): { safeTx: SafeTxInput } => ({ safeTx: { to: USDC, value: '0', data: transferData(DESK, 100_000_000n), operation: 0, safeTxGas: '0', baseGas: '0', gasPrice: '0', gasToken: ZERO_ADDRESS, refundReceiver: ZERO_ADDRESS, nonce: '7', ...o } });
const transferData = (to: string, amount: bigint) => encodeCall(ERC20_SELECTORS.transfer, [{ type: 'address', value: to }, { type: 'uint256', value: amount }]);

// ── ABI helpers for canned RPC answers ──────────────────────────────────────
const word = (n: bigint | number) => bigintToFixed(BigInt(n), 32);
const addrWord = (a: string) => hexToBytes(addressTopic(a));
const addrArray = (xs: string[]) => concatBytes(word(32), word(xs.length), ...xs.map(addrWord));
const dyn = (b: Uint8Array) => concatBytes(word(b.length), b, new Uint8Array((32 - (b.length % 32)) % 32));
function execCalldata(t: SafeTxInput, signatures = new Uint8Array(65)): string {
  const data = hexToBytes(t.data); const d1 = dyn(data);
  const head = concatBytes(addrWord(t.to), word(BigInt(t.value)), word(320), word(Number(t.operation)), word(BigInt(t.safeTxGas)), word(BigInt(t.baseGas)), word(BigInt(t.gasPrice)), addrWord(t.gasToken), addrWord(t.refundReceiver), word(320 + d1.length));
  return bytesToHex(concatBytes(hexToBytes(SAFE_SELECTORS.execTransaction), head, d1, dyn(signatures)));
}

interface Chain {
  guard: string; head: number; nonce: number; code: Record<string, string>; owners: Record<string, string[]>; threshold: Record<string, number>;
  modules: string[]; txGuard: string | null; logs: Array<Record<string, unknown>>; txs: Record<string, { to: string; input: string }>;
}
function fakeRpc(c: Chain, calls: string[] = []): EthRpc {
  return (async (method: string, params: unknown[]) => {
    calls.push(method);
    const p = params as Array<Record<string, unknown> | string>;
    switch (method) {
      case 'eth_blockNumber': return `0x${c.head.toString(16)}`;
      case 'eth_getCode': return c.code[String(p[0])] ?? '0x';
      case 'eth_getStorageAt': return p[1] === GUARD_STORAGE_SLOT && c.txGuard ? bytesToHex(addrWord(c.txGuard)) : bytesToHex(word(0));
      case 'eth_getBlockByNumber': return { timestamp: `0x${(1_796_000_000 + Number(BigInt(String(p[0])))).toString(16)}` };
      case 'eth_getTransactionByHash': return c.txs[String(p[0])] ?? null;
      case 'eth_getLogs': {
        const f = p[0] as { fromBlock: string; toBlock: string; address?: string; topics: Array<string | string[]> };
        const from = Number(BigInt(f.fromBlock)); const to = Number(BigInt(f.toBlock));
        return c.logs.filter((l) => {
          const b = Number(BigInt(String(l.blockNumber)));
          if (b < from || b > to) return false;
          if (f.address && String(l.address) !== f.address) return false;
          const topics = l.topics as string[];
          return f.topics.every((t, i) => (Array.isArray(t) ? t.includes(topics[i]) : t === topics[i]));
        });
      }
      case 'eth_call': {
        const { to, data } = p[0] as { to: string; data: string };
        const sel = data.slice(0, 10);
        if (sel === SAFE_SELECTORS.nonce) return bytesToHex(word(c.nonce));
        if (sel === SAFE_SELECTORS.getOwners) return bytesToHex(addrArray(c.owners[to] ?? []));
        if (sel === SAFE_SELECTORS.getThreshold) return bytesToHex(word(c.threshold[to] ?? 0));
        if (sel === SAFE_SELECTORS.getModulesPaginated) return bytesToHex(concatBytes(word(64), addrWord(SENTINEL), word(c.modules.length), ...c.modules.map(addrWord)));
        throw new Error(`unexpected call ${sel}`);
      }
    }
    throw new Error(`unexpected ${method}`);
  }) as EthRpc;
}
async function chain(over: Partial<Chain> = {}): Promise<Chain> {
  const p = await policy();
  const guard = (await evmAdapter.guardIdentity(await guardSeed(SECRET, p.groupId, leg.ledger, leg.id), LEDGER)).id;
  return {
    guard, head: 100, nonce: 7, code: { [VAULT]: '0x6080', [OPS]: '0x6080', [REC]: '0x6080' },
    owners: { [VAULT]: [guard, OPS, REC], [OPS]: OP_KEYS, [REC]: REC_KEYS }, threshold: { [VAULT]: 2, [OPS]: 1, [REC]: 2 },
    modules: [], txGuard: null, logs: [], txs: {}, ...over,
  };
}
const depsFor = (c: Chain, opts = {}): GuardDeps => ({ adapters: { evm: evmAdapter }, readers: () => evmReader(fakeRpc(c), opts), seed: (g, l, i) => guardSeed(SECRET, g, l, i) });
const decide = async (unsigned: unknown, c?: Chain) => decideCosign(depsFor(c ?? await chain()), { policy: await policy(), legId: leg.id, unsigned, approvals: [], recon: null, contexts: new Map(), paused: null, now: NOW });
const codes = (r: Awaited<ReturnType<typeof decide>>) => (r.decision.approved ? [] : r.decision.reasons.map((x) => x.code));

describe('EVM constants recompute from their sources', () => {
  it('Safe typehashes, storage slots, selectors and event topics', () => {
    expect(kh('EIP712Domain(uint256 chainId,address verifyingContract)')).toBe(DOMAIN_SEPARATOR_TYPEHASH);
    expect(kh(SAFE_TX_TYPE)).toBe(SAFE_TX_TYPEHASH);
    expect(kh('guard_manager.guard.address')).toBe(GUARD_STORAGE_SLOT);
    expect(kh('fallback_manager.handler.address')).toBe(FALLBACK_HANDLER_STORAGE_SLOT);
    expect(selectorOf('execTransaction(address,uint256,bytes,uint8,uint256,uint256,uint256,address,address,bytes)')).toBe(SAFE_SELECTORS.execTransaction);
    expect(selectorOf('nonce()')).toBe(SAFE_SELECTORS.nonce);
    expect(selectorOf('getOwners()')).toBe(SAFE_SELECTORS.getOwners);
    expect(selectorOf('getThreshold()')).toBe(SAFE_SELECTORS.getThreshold);
    expect(selectorOf('getModulesPaginated(address,uint256)')).toBe(SAFE_SELECTORS.getModulesPaginated);
    const sigs: Record<string, string> = { ExecutionSuccess: 'ExecutionSuccess(bytes32,uint256)', ExecutionFailure: 'ExecutionFailure(bytes32,uint256)', ExecutionFromModuleSuccess: 'ExecutionFromModuleSuccess(address)', ExecutionFromModuleFailure: 'ExecutionFromModuleFailure(address)', AddedOwner: 'AddedOwner(address)', RemovedOwner: 'RemovedOwner(address)', ChangedThreshold: 'ChangedThreshold(uint256)', EnabledModule: 'EnabledModule(address)', DisabledModule: 'DisabledModule(address)', ChangedGuard: 'ChangedGuard(address)', ChangedFallbackHandler: 'ChangedFallbackHandler(address)' };
    for (const [k, s] of Object.entries(sigs)) expect(topicOf(s)).toBe(SAFE_EVENTS[k as keyof typeof SAFE_EVENTS]);
    expect(topicOf('Transfer(address,address,uint256)')).toBe(TRANSFER_TOPIC);
    for (const [name, sig] of Object.entries({ transfer: 'transfer(address,uint256)', approve: 'approve(address,uint256)', increaseAllowance: 'increaseAllowance(address,uint256)', permit: 'permit(address,address,uint256,uint256,uint8,bytes32,bytes32)', setApprovalForAll: 'setApprovalForAll(address,bool)', transferFrom: 'transferFrom(address,address,uint256)' })) {
      expect(selectorOf(sig)).toBe(ERC20_SELECTORS[name as keyof typeof ERC20_SELECTORS]);
    }
  });
  it('SafeTx hash matches the published safe-eth-py vector (v1.3.0, chain 4)', () => {
    const h = safeTxHash(4, '0x2B0b9cBDA3D7b0F760187c52A8FFB18C48E5d96A', {
      to: '0x79613FD49472C3C7a32188e45ff00e7bdC8a897d', value: 2, data: '0x1212', operation: 0, safeTxGas: 0, baseGas: 0, gasPrice: 0,
      gasToken: '0xFA995c7a0d32A4e7497508a5C380369BE8dB49Db', refundReceiver: '0x6b92f5E5360bfCa8F5d3FcE65D87382967847983', nonce: 17,
    });
    expect(h).toBe('01d42a801ac44d3ebd43592be980dea0756d7f7b27d718d3016a42ea7ce85587');
  });
  it('addresses: EIP-55 checked when mixed case, lowercase out', () => {
    expect(normAddress('0x2B0b9cBDA3D7b0F760187c52A8FFB18C48E5d96A')).toBe('0x2b0b9cbda3d7b0f760187c52a8ffb18c48e5d96a');
    expect(normAddress('0x2b0B9cBDA3D7b0F760187c52A8FFB18C48E5d96A')).toBeNull();
  });
  it('RLP round-trips and refuses non-canonical encodings', () => {
    const item = [Uint8Array.of(1), new Uint8Array(0), [Uint8Array.of(0x80), new Uint8Array(60).fill(7)]];
    expect(rlpDecode(rlpEncode(item))).toEqual(item);
    expect(() => rlpDecode(Uint8Array.of(0x81, 0x05))).toThrow(/non-canonical/);
    expect(() => rlpDecode(Uint8Array.of(0x01, 0x02))).toThrow(/trailing/);
  });
  it('execTransaction calldata decodes back to the SafeTx', () => {
    const t = tx().safeTx;
    const d = decodeExecTransaction(execCalldata(t));
    expect(d.tx.to).toBe(USDC);
    expect(bytesToHex(d.tx.data)).toBe(t.data);
    expect(d.signatures.length).toBe(65);
  });
});

describe('EVM adapter — policy and setup', () => {
  it('accepts an evm/11155111 leg; refuses an EOA-shaped setup and checksummed policy addresses', async () => {
    const p = await policy();
    const sign = (x: OutflowGroupPolicy) => ({ policy: x, signatures: owners.map((s) => signPolicy(x, s)) });
    expect((await acceptPolicy(sign(p), null, { adapters: { evm: evmAdapter } })).ok).toBe(true);
    const eoa = { ...p, legs: [{ ...leg, setup: {} }] };
    expect(((await acceptPolicy(sign(eoa), null, { adapters: { evm: evmAdapter } })) as { message: string }).message).toMatch(/EOA cannot be guarded/);
    const mixed = { ...p, legs: [{ ...leg, destinations: [{ address: '0x2B0b9cBDA3D7b0F760187c52A8FFB18C48E5d96A', label: 'x' }] }] };
    expect(((await acceptPolicy(sign(mixed), null, { adapters: { evm: evmAdapter } })) as { message: string }).message).toMatch(/lowercase/);
  });
  it('the guard is load-bearing only with the exact owner set, threshold 2, no modules and a sound recovery Safe', async () => {
    const p = await policy();
    const st = async (c: Chain) => (await setupStatus(depsFor(c), p))[0].check;
    expect((await st(await chain())).state).toBe('guard-load-bearing');
    const withModule = await st(await chain({ modules: [A('99')] }));
    expect(withModule.state).toBe('guard-bypassable');
    expect(withModule.findings.map((f) => f.code)).toContain('module-enabled');
    expect((await st(await chain({ code: {} }))).findings[0].code).toBe('not-a-contract');
    const c = await chain();
    expect((await st({ ...c, code: { ...c.code, [VAULT]: `0xef0100${'ab'.repeat(20)}` } })).findings[0].code).toBe('delegated-eoa');
    expect((await st({ ...c, threshold: { ...c.threshold, [VAULT]: 1 } })).findings.map((f) => f.code)).toContain('threshold');
    expect((await st({ ...c, threshold: { ...c.threshold, [REC]: 1 } })).findings.map((f) => f.code)).toContain('recovery-threshold');
    expect((await st({ ...c, owners: { ...c.owners, [REC]: [OP_KEYS[0], REC_KEYS[0]] } })).findings.map((f) => f.code)).toContain('recovery-contains-operator');
    expect((await st({ ...c, owners: { ...c.owners, [OPS]: [c.guard, OP_KEYS[0]] } })).findings.map((f) => f.code)).toContain('operators-contain-guard');
    expect((await st({ ...c, owners: { ...c.owners, [VAULT]: [c.guard, OPS, REC, THIEF] } })).findings.map((f) => f.code)).toContain('unexpected-owner');
    expect((await st({ ...c, owners: { ...c.owners, [VAULT]: [OPS, REC] } })).state).toBe('not-set-up');
    const unread = await st({ ...c, code: { [VAULT]: '0x6080', [REC]: '0x6080' } });
    expect(unread.state).toBe('unknown');
    const guarded = await st({ ...c, txGuard: A('77') });
    expect(guarded.state).toBe('guard-load-bearing');
    expect(guarded.findings.find((f) => f.code === 'tx-guard-set')?.blocking).toBe(false);
  });
});

describe('EVM adapter — decideCosign end to end', () => {
  it('approves an in-policy ERC-20 transfer; the guard signature recovers to the guard over the raw safeTxHash', async () => {
    const c = await chain();
    const r = await decide(tx(), c);
    expect(r.decision.approved).toBe(true);
    const h = safeTxHash(11155111, VAULT, tx().safeTx);
    expect(r.parsed!.intentHash).toBe(h);
    expect(r.parsed!.outputs).toEqual([{ destination: DESK, asset: USDC, amount: '100000000' }]);
    expect(r.parsed!.replay).toEqual({ kind: 'nonce', value: '7' });
    const sig = hexToBytes(String(r.signature!.signature));
    expect(sig.length).toBe(65);
    expect([27, 28]).toContain(sig[64]);
    expect(recoverSigner(hexToBytes(h), sig)).toBe(c.guard);
    expect(r.signature!.signer).toBe(c.guard);
  });
  it('approves a native transfer with no data', async () => {
    const r = await decide(tx({ to: DESK, value: '500000000000000000', data: '0x' }));
    expect(r.decision.approved).toBe(true);
    expect(r.parsed!.outputs).toEqual([{ destination: DESK, asset: 'native', amount: '500000000000000000' }]);
  });
  it('refuses a future nonce (pre-signing), delegatecall, refund fields and approvals', async () => {
    expect(codes(await decide(tx({ nonce: '8' })))).toEqual(['nonce-gap']);
    expect(codes(await decide(tx({ operation: 1 })))).toContain('delegatecall');
    expect(codes(await decide(tx({ gasPrice: '1', refundReceiver: THIEF })))).toEqual(['refund-fields']);
    const approve = encodeCall(ERC20_SELECTORS.approve, [{ type: 'address', value: THIEF }, { type: 'uint256', value: (1n << 256n) - 1n }]);
    expect(codes(await decide(tx({ data: approve })))).toContain('token-approval');
    const tf = encodeCall(ERC20_SELECTORS.transferFrom, [{ type: 'address', value: VAULT }, { type: 'address', value: DESK }, { type: 'uint256', value: 1n }]);
    expect(codes(await decide(tx({ data: tf })))).toContain('call-not-allowed');
  });
  it('refuses malformed calldata, value with data, governance calls, wrong destinations and over-cap amounts', async () => {
    expect(codes(await decide(tx({ data: transferData(DESK, 1n).slice(0, -2) })))).toContain('bad-calldata');
    expect(codes(await decide(tx({ value: '1' })))).toContain('call-not-allowed');
    const addOwner = encodeCall(selectorOf('addOwnerWithThreshold(address,uint256)'), [{ type: 'address', value: THIEF }, { type: 'uint256', value: 1n }]);
    expect(codes(await decide(tx({ to: VAULT, data: addOwner })))).toContain('governance-change');
    expect(codes(await decide(tx({ data: transferData(THIEF, 1n) })))).toEqual(['destination-not-allowed']);
    expect(codes(await decide(tx({ data: transferData(DESK, 600_000_000n) })))).toEqual(['over-tx-cap']);
    expect(codes(await decide({ safeTx: { to: 'nope' } }))).toContain('bad-safe-tx');
  });
  it('co-signs a nonce burn as a self-spend', async () => {
    const r = await decide(evmSelfSpend(leg, 7));
    expect(r.decision.approved).toBe(true);
    expect(r.parsed!.kind).toBe('self');
    if (r.decision.approved) expect(r.decision.approval.self).toBe(true);
  });
  it('approvals stay live until the Safe nonce passes them', () => {
    const a = { replay: { kind: 'nonce', value: '7' } } as never;
    expect(evmAdapter.approvalLive(a, { height: 1, time: NOW, nonce: 7 })).toBe(true);
    expect(evmAdapter.approvalLive(a, { height: 1, time: NOW, nonce: 8 })).toBe(false);
    expect(evmAdapter.approvalLive(a, { height: 1, time: NOW })).toBe(true);
  });
});

describe('EVM reader — reconciliation', () => {
  it('matches an approved ExecutionSuccess, reports an orphan Transfer, a v1.3.0-style execution and a module execution', async () => {
    const p = await policy();
    const c = await chain();
    const approved = await decide(tx(), c);
    expect(approved.decision.approved).toBe(true);
    const approval = approved.decision.approved ? approved.decision.approval : null!;
    const h = `0x${approval.intentHash}`;
    const log = (o: Record<string, unknown>) => ({ data: '0x', removed: false, logIndex: '0x0', ...o });
    const transferLog = (txh: string, block: number, to: string, amount: bigint, token = USDC) => log({ address: token, blockNumber: `0x${block.toString(16)}`, transactionHash: txh, logIndex: '0x0', topics: [TRANSFER_TOPIC, addressTopic(VAULT), addressTopic(to)], data: bytesToHex(word(amount)) });
    const thiefNative: SafeTxInput = { ...tx().safeTx, to: THIEF, value: '3000000000000000000', data: '0x', nonce: '8' };
    c.logs = [
      // v1.4.1: txHash indexed (topic1), data = payment.
      transferLog('0xa1', 101, DESK, 100_000_000n),
      log({ address: VAULT, blockNumber: '0x65', transactionHash: '0xa1', logIndex: '0x1', topics: [SAFE_EVENTS.ExecutionSuccess, h], data: bytesToHex(word(0)) }),
      // An allowance spent through transferFrom: no Safe execution at all.
      transferLog('0xb2', 102, THIEF, 900_000_000n),
      // v1.3.0: txHash in data, followed by payment.
      log({ address: VAULT, blockNumber: '0x67', transactionHash: '0xc3', logIndex: '0x0', topics: [SAFE_EVENTS.ExecutionSuccess], data: bytesToHex(concatBytes(hexToBytes(`0x${'99'.repeat(32)}`), word(0))) }),
      // A module moves tokens without owner signatures.
      transferLog('0xd4', 104, THIEF, 5n),
      log({ address: VAULT, blockNumber: '0x68', transactionHash: '0xd4', logIndex: '0x1', topics: [SAFE_EVENTS.ExecutionFromModuleSuccess, addressTopic(A('99'))] }),
    ];
    c.txs = { '0xa1': { to: VAULT, input: execCalldata(tx().safeTx) }, '0xc3': { to: VAULT, input: execCalldata(thiefNative) } };
    c.head = 110;
    const read = await evmReader(fakeRpc(c)).outflows(leg, 100);
    expect(read.complete).toBe(true);
    expect(read.head).toBe(110);
    expect(read.txs.map((t) => t.txid)).toEqual(['0xa1', '0xb2', '0xc3', '0xd4']);
    expect(read.txs[0]).toMatchObject({ intentHash: approval.intentHash, success: true, outputs: [{ destination: DESK, asset: USDC, amount: '100000000' }], at: new Date((1_796_000_000 + 101) * 1000).toISOString() });
    expect(read.txs[1]).toMatchObject({ intentHash: null, outputs: [{ destination: THIEF, asset: USDC, amount: '900000000' }] });
    expect(read.txs[2]).toMatchObject({ intentHash: '99'.repeat(32), outputs: [{ destination: THIEF, asset: 'native', amount: '3000000000000000000' }] });
    expect(read.txs[3].governance).toMatch(/module execution/);
    const r = await reconcileGroup(p, [approval], [{ legId: leg.id, txs: read.txs, complete: read.complete }]);
    expect(r.findings.map((f) => f.state)).toEqual(['matched', 'unapproved', 'unapproved', 'governance-change']);
    expect(r.clean).toBe(false);
  });
  it('a capped scan is incomplete and resumes from the last block it read', async () => {
    const c = await chain({ head: 10_000 });
    const calls: string[] = [];
    const r = await evmReader(fakeRpc(c, calls), { maxBlocks: 3000 }).outflows(leg, 100);
    expect(r.complete).toBe(false);
    expect(r.head).toBe(3100);
    expect(calls.filter((m) => m === 'eth_getLogs')).toHaveLength(4); // 2 chunks × (Safe events + transfers)
  });
  it('governance events show up even without a transfer', async () => {
    const c = await chain({ head: 110 });
    c.logs = [{ address: VAULT, blockNumber: '0x65', transactionHash: '0xe5', logIndex: '0x0', topics: [SAFE_EVENTS.AddedOwner, addressTopic(THIEF)], data: '0x', removed: false },
      { address: VAULT, blockNumber: '0x65', transactionHash: '0xe5', logIndex: '0x1', topics: [SAFE_EVENTS.ExecutionSuccess, `0x${'12'.repeat(32)}`], data: bytesToHex(word(0)) }];
    const read = await evmReader(fakeRpc(c)).outflows(leg, 100);
    expect(read.txs[0].governance).toBe(`AddedOwner ${THIEF}`);
  });
});
