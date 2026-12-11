// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { evaluateSigningRequest, type SigningFilterPolicy, type SigningRequest } from '../lib/treasury/outflowGuard/signingFilter';
import { encodeCall, selectorOf, ZERO_ADDRESS } from '../lib/treasury/outflowGuard/evm/abi';
import { bigintToBytes, bigintToFixed, bytesToHex, concatBytes, hexToBytes, rlpEncode, type RlpItem } from '../lib/treasury/outflowGuard/evm/rlp';
import { SAFE_SELECTORS } from '../lib/treasury/outflowGuard/evm/safe';

const A = (b: string) => `0x${b.repeat(20)}`;
const FROM = A('f0'); const DESK = A('de'); const TOKEN = A('aa'); const SPENDER = A('ee'); const SAFE = A('5a');
const int = (n: number | bigint) => bigintToBytes(BigInt(n));
const addr = (a: string) => hexToBytes(a);
const policy: SigningFilterPolicy = { allowedChainIds: [1, 11155111], accountNonces: { [FROM]: 5, [SAFE]: 3 } };

interface TxFields { chainId?: number; nonce?: number; to?: string | null; value?: bigint; data?: string }
const fields = (f: TxFields) => ({ chainId: f.chainId ?? 11155111, nonce: f.nonce ?? 5, to: f.to === null ? new Uint8Array(0) : addr(f.to ?? DESK), value: f.value ?? 10n ** 17n, data: hexToBytes(f.data ?? '0x') });
const type2 = (f: TxFields = {}, extra: RlpItem[] = []) => { const x = fields(f); return bytesToHex(concatBytes(Uint8Array.of(2), rlpEncode([int(x.chainId), int(x.nonce), int(1e9), int(3e10), int(21000), x.to, int(x.value), x.data, [], ...extra]))); };
const type1 = (f: TxFields = {}) => { const x = fields(f); return bytesToHex(concatBytes(Uint8Array.of(1), rlpEncode([int(x.chainId), int(x.nonce), int(3e10), int(21000), x.to, int(x.value), x.data, []]))); };
const legacy = (f: TxFields = {}, eip155 = true) => { const x = fields(f); const base: RlpItem[] = [int(x.nonce), int(3e10), int(21000), x.to, int(x.value), x.data]; return bytesToHex(rlpEncode(eip155 ? [...base, int(x.chainId), new Uint8Array(0), new Uint8Array(0)] : base)); };
const type4 = (f: TxFields = {}, authChainId = 11155111) => { const x = fields(f); return bytesToHex(concatBytes(Uint8Array.of(4), rlpEncode([int(x.chainId), int(x.nonce), int(1e9), int(3e10), int(100000), x.to, int(0), x.data, [], [[int(authChainId), addr(A('66')), int(6), int(1), int(12345), int(6789)]]]))); };

const run = (request: SigningRequest, p: SigningFilterPolicy = policy) => evaluateSigningRequest(p, request);
const codes = (request: SigningRequest, p?: SigningFilterPolicy) => run(request, p).reasons.map((r) => r.code);
const transfer = (to = DESK, amount = 1000n) => encodeCall('0xa9059cbb', [{ type: 'address', value: to }, { type: 'uint256', value: amount }]);

describe('signing filter — transactions', () => {
  it('allows a native transfer on the next nonce (type 2, type 1 and EIP-155 legacy)', () => {
    for (const raw of [type2(), type1(), legacy()]) {
      const r = run({ kind: 'transaction', raw, from: FROM });
      expect(r.verdict).toBe('allow');
      expect(r.decoded).toMatchObject({ chainId: '11155111', nonce: '5', to: DESK });
    }
  });
  it('allows an ERC-20 transfer and decodes it', () => {
    const r = run({ kind: 'transaction', raw: type2({ to: TOKEN, value: 0n, data: transfer() }), from: FROM });
    expect(r.verdict).toBe('allow');
    expect(r.decoded.transfer).toEqual({ token: TOKEN, recipient: DESK, amount: '1000' });
  });
  it('refuses a legacy transaction without a chain id (valid on every chain)', () => {
    expect(codes({ kind: 'transaction', raw: legacy({}, false) })).toEqual(['any-chain']);
  });
  it('refuses chains not on the list', () => {
    expect(codes({ kind: 'transaction', raw: type2({ chainId: 56 }), from: FROM })).toEqual(['chain-not-allowed']);
  });
  it('refuses future and used nonces when the account nonce is known', () => {
    expect(codes({ kind: 'transaction', raw: type2({ nonce: 6 }), from: FROM })).toEqual(['nonce-ahead']);
    expect(codes({ kind: 'transaction', raw: type2({ nonce: 4 }), from: FROM })).toEqual(['nonce-stale']);
    expect(codes({ kind: 'transaction', raw: type2({ nonce: 99 }), from: A('12') })).toEqual([]);
  });
  it('refuses every set-code (0x04) transaction, and flags chain-id-0 authorizations', () => {
    const r = run({ kind: 'transaction', raw: type4(), from: FROM });
    expect(r.verdict).toBe('refuse');
    expect(r.reasons.map((x) => x.code)).toEqual(['delegation']);
    expect(r.reasons[0].message).toMatch(/EIP-7702/);
    expect(r.decoded.authorizations).toEqual([{ chainId: '11155111', address: A('66'), nonce: '6' }]);
    expect(codes({ kind: 'transaction', raw: type4({}, 0), from: FROM })).toEqual(['delegation', 'any-chain']);
  });
  it('refuses approvals in calldata even when contract calls are allowed', () => {
    const approve = encodeCall('0x095ea7b3', [{ type: 'address', value: SPENDER }, { type: 'uint256', value: (1n << 256n) - 1n }]);
    expect(codes({ kind: 'transaction', raw: type2({ to: TOKEN, value: 0n, data: approve }), from: FROM }, { ...policy, allowContractCalls: true })).toEqual(['token-approval']);
    const inc = encodeCall('0x39509351', [{ type: 'address', value: SPENDER }, { type: 'uint256', value: 1n }]);
    expect(codes({ kind: 'transaction', raw: type2({ to: TOKEN, value: 0n, data: inc }), from: FROM })).toEqual(['token-approval']);
    const all = encodeCall('0xa22cb465', [{ type: 'address', value: SPENDER }, { type: 'uint256', value: 1n }]);
    expect(codes({ kind: 'transaction', raw: type2({ to: TOKEN, value: 0n, data: all }), from: FROM })).toEqual(['token-approval']);
    const permit = bytesToHex(concatBytes(hexToBytes('0xd505accf'), new Uint8Array(7 * 32)));
    expect(codes({ kind: 'transaction', raw: type2({ to: TOKEN, value: 0n, data: permit }), from: FROM })).toEqual(['token-approval']);
  });
  it('refuses other contract calls and contract creation unless allowed', () => {
    const swap = encodeCall(selectorOf('swap(uint256)'), [{ type: 'uint256', value: 1n }]);
    const raw = type2({ to: A('77'), value: 0n, data: swap });
    expect(codes({ kind: 'transaction', raw, from: FROM })).toEqual(['call-not-allowed']);
    expect(codes({ kind: 'transaction', raw, from: FROM }, { ...policy, allowContractCalls: true })).toEqual([]);
    expect(codes({ kind: 'transaction', raw, from: FROM }, { ...policy, allowedSelectors: [selectorOf('swap(uint256)')] })).toEqual([]);
    expect(codes({ kind: 'transaction', raw: type2({ to: null, value: 0n, data: '0x6080' }), from: FROM })).toEqual(['contract-creation']);
  });
  it('reads a Safe execTransaction and refuses DELEGATECALL inside it', () => {
    const w = (n: bigint | number) => bigintToFixed(BigInt(n), 32);
    const aw = (a: string) => concatBytes(new Uint8Array(12), hexToBytes(a));
    const head = concatBytes(aw(A('77')), w(0), w(320), w(1), w(0), w(0), w(0), aw(ZERO_ADDRESS), aw(ZERO_ADDRESS), w(352));
    const data = bytesToHex(concatBytes(hexToBytes(SAFE_SELECTORS.execTransaction), head, w(0), w(0)));
    const p = { ...policy, allowedSelectors: [SAFE_SELECTORS.execTransaction] };
    expect(codes({ kind: 'transaction', raw: type2({ to: SAFE, value: 0n, data }), from: FROM }, p)).toEqual(['delegatecall']);
  });
  it('refuses signed, malformed, non-canonical and unsupported transactions', () => {
    expect(codes({ kind: 'transaction', raw: type2({}, [int(1), int(2), int(3)]) })).toEqual(['bad-transaction']);
    expect(codes({ kind: 'transaction', raw: '0xzz' })).toEqual(['bad-transaction']);
    expect(codes({ kind: 'transaction', raw: `${type2()}00` })).toEqual(['bad-transaction']);
    expect(codes({ kind: 'transaction', raw: `0x03${type2().slice(4)}` })).toEqual(['bad-transaction']);
  });
});

describe('signing filter — authorizations, hashes and messages', () => {
  it('refuses every EIP-7702 authorization; chain id 0 and future nonces add reasons', () => {
    expect(codes({ kind: 'authorization', chainId: 11155111, address: A('66'), nonce: 5, authority: FROM })).toEqual(['delegation']);
    expect(codes({ kind: 'authorization', chainId: 0, address: A('66'), nonce: 5 })).toEqual(['delegation', 'any-chain']);
    expect(codes({ kind: 'authorization', chainId: 1, address: A('66'), nonce: 55, authority: FROM })).toEqual(['delegation', 'nonce-ahead']);
  });
  it('refuses a raw 32-byte hash (blind signing)', () => {
    const r = run({ kind: 'raw-hash', hash: `0x${'ab'.repeat(32)}` });
    expect(r.reasons.map((x) => x.code)).toEqual(['blind-hash']);
    expect(r.reasons[0].message).toMatch(/0x05/);
  });
  it('allows an ordinary message; refuses an authorization preimage, a transaction or an EIP-712 preimage disguised as one', () => {
    expect(run({ kind: 'personal-message', message: 'Sign in to example.org at 2026-12-10' }).verdict).toBe('allow');
    const auth = bytesToHex(concatBytes(Uint8Array.of(5), rlpEncode([int(1), addr(A('66')), int(0)])));
    expect(codes({ kind: 'personal-message', message: auth })).toEqual(['authorization-digest-disguised']);
    expect(codes({ kind: 'personal-message', message: type2() })).toEqual(['transaction-disguised']);
    expect(codes({ kind: 'personal-message', message: bytesToHex(concatBytes(Uint8Array.of(0x19, 0x01), new Uint8Array(64).fill(3))) })).toEqual(['typed-data-disguised']);
  });
});

describe('signing filter — typed data', () => {
  const domain = (o: Record<string, unknown> = {}) => ({ name: 'Token', chainId: 11155111, verifyingContract: TOKEN, ...o });
  const safeTx = (m: Record<string, unknown> = {}) => ({
    types: { SafeTx: [] }, primaryType: 'SafeTx', domain: { chainId: 11155111, verifyingContract: SAFE },
    message: { to: TOKEN, value: '0', data: transfer(), operation: 0, safeTxGas: 0, baseGas: 0, gasPrice: 0, gasToken: ZERO_ADDRESS, refundReceiver: ZERO_ADDRESS, nonce: 3, ...m },
  });
  it('refuses permits (ERC-2612 and Permit2)', () => {
    for (const pt of ['Permit', 'PermitSingle', 'PermitBatch', 'PermitTransferFrom']) {
      expect(codes({ kind: 'typed-data', data: { types: {}, primaryType: pt, domain: domain(), message: { spender: SPENDER } } })).toEqual(['token-approval']);
    }
  });
  it('allows a plain SafeTx on the next nonce; refuses DELEGATECALL, refunds, future nonces and self-calls', () => {
    expect(run({ kind: 'typed-data', data: safeTx() }).verdict).toBe('allow');
    expect(codes({ kind: 'typed-data', data: safeTx({ operation: 1 }) })).toEqual(['delegatecall']);
    expect(codes({ kind: 'typed-data', data: safeTx({ gasPrice: '1', refundReceiver: SPENDER }) })).toEqual(['refund-fields']);
    expect(codes({ kind: 'typed-data', data: safeTx({ nonce: 9 }) })).toEqual(['nonce-ahead']);
    expect(codes({ kind: 'typed-data', data: safeTx({ to: SAFE, data: encodeCall(selectorOf('changeThreshold(uint256)'), [{ type: 'uint256', value: 1n }]) }) })).toEqual(['governance-change']);
    const approve = encodeCall('0x095ea7b3', [{ type: 'address', value: SPENDER }, { type: 'uint256', value: 1n }]);
    expect(codes({ kind: 'typed-data', data: safeTx({ data: approve }) })).toEqual(['token-approval']);
  });
  it('refuses typed data without a chain id or on another chain, and unknown types unless allowed', () => {
    const order = { types: {}, primaryType: 'Order', domain: domain(), message: { maker: FROM } };
    expect(codes({ kind: 'typed-data', data: order })).toEqual(['typed-data-not-allowed']);
    expect(codes({ kind: 'typed-data', data: order }, { ...policy, allowContractCalls: true })).toEqual([]);
    expect(codes({ kind: 'typed-data', data: { ...order, domain: { name: 'x' } } }, { ...policy, allowContractCalls: true })).toEqual(['any-chain']);
    expect(codes({ kind: 'typed-data', data: JSON.stringify({ ...order, domain: domain({ chainId: 137 }) }) }, { ...policy, allowContractCalls: true })).toEqual(['chain-not-allowed']);
    expect(codes({ kind: 'typed-data', data: { primaryType: 'X' } })).toEqual(['bad-typed-data']);
  });
});
