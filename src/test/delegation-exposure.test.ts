// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import {
  ALLOWANCE_SELECTOR, APPROVAL_TOPIC, delegateOf, delegationExposure, PERMIT2, PERMIT2_ALLOWANCE_SELECTOR, PERMIT2_APPROVAL_TOPIC, PERMIT2_PERMIT_TOPIC,
  readDelegationExposure, recoverAuthority, scanSetCodeAuthorizations, signAuthorization, type AccountRead,
} from '../lib/treasury/outflowGuard/delegationExposure';
import { addressOfPublicKey, type EthRpc } from '../lib/treasury/outflowGuard/adapters/evm';
import { addressTopic, selectorOf, topicOf } from '../lib/treasury/outflowGuard/evm/abi';
import { bigintToFixed, bytesToHex, concatBytes } from '../lib/treasury/outflowGuard/evm/rlp';

const NOW = '2026-12-10T12:00:00.000Z';
const A = (b: string) => `0x${b.repeat(20)}`;
const GOOD_IMPL = A('a1'); const BAD_IMPL = A('b1'); const TOKEN = A('aa'); const SPENDER = A('ee'); const OWN_SPENDER = A('5e');
const read = (o: Partial<AccountRead> = {}): AccountRead => ({ code: '0x', nonce: 3, balanceWei: '0', allowances: [], complete: true, ...o });

describe('delegation exposure — the report', () => {
  it('classifies delegations, contracts, funds in EOAs, risky allowances and incomplete reads', async () => {
    const r = await delegationExposure({
      ledger: 'evm/1', chainId: 1, now: NOW, knownDelegates: [GOOD_IMPL], allowedSpenders: [OWN_SPENDER],
      addresses: [A('01'), A('02'), A('03'), A('04'), A('05'), A('06')],
      reads: {
        [A('01')]: read({ code: `0xef0100${GOOD_IMPL.slice(2)}` }),
        [A('02')]: read({ code: `0xEF0100${BAD_IMPL.slice(2).toUpperCase()}`, balanceWei: '5' }),
        [A('03')]: read({ code: '0x6080604052', balanceWei: '10' }),
        [A('04')]: read({ balanceWei: '1000000000000000000' }),
        [A('05')]: read({ allowances: [{ token: TOKEN, spender: SPENDER, amount: '1', via: 'erc20' }, { token: TOKEN, spender: OWN_SPENDER, amount: '9', via: 'erc20' }] }),
        [A('06')]: read({ complete: false }),
      },
    });
    expect(r.kind).toBe('cappz-delegation-exposure/v1');
    expect(r.accounts.map((a) => a.state)).toEqual(['delegated', 'delegated-unknown-target', 'contract', 'funds-in-eoa', 'none', 'unknown']);
    expect(r.accounts[1].delegate).toBe(BAD_IMPL);
    expect(r.accounts[3].reasons[0]).toMatch(/cannot be guarded/);
    expect(r.accounts[4].riskyAllowances).toEqual([{ token: TOKEN, spender: SPENDER, amount: '1', via: 'erc20' }]);
    expect(r.accounts[5].reasons[0]).toMatch(/not known to be safe/);
    expect(r.posture).toBe('exposed');
    expect(r.reportHash).toMatch(/^[0-9a-f]{64}$/);
  });
  it('clear only when everything was read and nothing is exposed; an incomplete read is unknown', async () => {
    const base = { ledger: 'evm/1', chainId: 1, now: NOW, addresses: [A('01')], knownDelegates: [GOOD_IMPL] };
    const clear = await delegationExposure({ ...base, reads: { [A('01')]: read({ code: `0xef0100${GOOD_IMPL.slice(2)}` }) } });
    expect(clear.posture).toBe('clear');
    expect((await delegationExposure({ ...base, reads: {} })).posture).toBe('unknown');
    const again = await delegationExposure({ ...base, reads: { [A('01')]: read({ code: `0xef0100${GOOD_IMPL.slice(2)}` }) } });
    expect(again.reportHash).toBe(clear.reportHash);
  });
  it('16.10.2: a refused allowance scan keeps the delegation and funds findings and withholds only clear', async () => {
    const r = await delegationExposure({
      ledger: 'evm/11155111', chainId: 11155111, now: NOW, knownDelegates: [GOOD_IMPL],
      addresses: [A('01'), A('02'), A('03')],
      reads: {
        [A('01')]: read({ code: `0xef0100${BAD_IMPL.slice(2)}`, allowances: null, complete: false, allowanceProblem: 'the endpoint refused the approval scan' }),
        [A('02')]: read({ balanceWei: '7', allowances: null, complete: false, allowanceProblem: 'the endpoint refused the approval scan' }),
        [A('03')]: read({ allowances: null, complete: false, allowanceProblem: 'the endpoint refused the approval scan' }),
      },
    });
    expect(r.accounts.map((a) => a.state)).toEqual(['delegated-unknown-target', 'funds-in-eoa', 'unknown']);
    expect(r.accounts[0].reasons.some((x) => /endpoint refused/.test(x))).toBe(true);
    expect(r.accounts[2].reasons[0]).toMatch(/not known to be safe/);
    expect(r.posture).toBe('exposed');
    const quiet = await delegationExposure({ ledger: 'evm/1', chainId: 1, now: NOW, addresses: [A('03')], reads: { [A('03')]: read({ allowances: null, complete: false }) } });
    expect(quiet.posture).toBe('unknown');
  });
  it('16.10.2: the reader keeps code, nonce and balance when the approval scan is refused, and scans by token when given tokens', async () => {
    const calls: Array<Record<string, unknown>> = [];
    const rpc = async (method: string, params: unknown[]): Promise<never> => {
      if (method === 'eth_blockNumber') return '0x2710' as never;
      if (method === 'eth_getCode') return '0x' as never;
      if (method === 'eth_getTransactionCount') return '0x3' as never;
      if (method === 'eth_getBalance') return '0x10' as never;
      if (method === 'eth_getLogs') {
        const f = params[0] as Record<string, unknown>; calls.push(f);
        if (!f.address) throw new Error('Please specify an address in your request');
        return [] as never;
      }
      throw new Error(method);
    };
    const refused = await readDelegationExposure(rpc as never, { addresses: [A('04')], fromBlock: 9000, toBlock: 10000 });
    expect(refused[A('04')]).toMatchObject({ code: '0x', nonce: 3, balanceWei: '16', allowances: null, complete: false });
    expect(refused[A('04')].allowanceProblem).toMatch(/specify an address/);
    calls.length = 0;
    const byToken = await readDelegationExposure(rpc as never, { addresses: [A('04')], fromBlock: 9000, toBlock: 10000, tokens: [TOKEN] });
    expect(byToken[A('04')]).toMatchObject({ allowances: [], complete: true });
    expect(calls.every((c) => c.address !== undefined)).toBe(true);
  });
  it('an expired Permit2 allowance is not risky; a live one is', async () => {
    const exp = Math.floor(Date.parse(NOW) / 1000);
    const r = await delegationExposure({ ledger: 'evm/1', chainId: 1, now: NOW, addresses: [A('01')], reads: { [A('01')]: read({ allowances: [
      { token: TOKEN, spender: SPENDER, amount: '5', via: 'permit2', expiration: exp - 1 },
      { token: TOKEN, spender: A('e2'), amount: '5', via: 'permit2', expiration: exp + 3600 },
    ] }) } });
    expect(r.accounts[0].riskyAllowances.map((a) => a.spender)).toEqual([A('e2')]);
  });
  it('the delegation indicator is exactly 0xef0100 followed by 20 bytes (EIP-7702)', () => {
    expect(delegateOf(`0xef0100${'ab'.repeat(20)}`)).toBe(A('ab'));
    expect(delegateOf(`0xef0100${'ab'.repeat(19)}`)).toBeNull();
    expect(delegateOf('0x6080')).toBeNull();
  });
});

describe('delegation exposure — the reader', () => {
  it('reads code, nonce, balance and confirms current ERC-20 and Permit2 allowances', async () => {
    const OWNER = A('01');
    expect(topicOf('Approval(address,address,uint256)')).toBe(APPROVAL_TOPIC);
    expect(topicOf('Approval(address,address,address,uint160,uint48)')).toBe(PERMIT2_APPROVAL_TOPIC);
    expect(topicOf('Permit(address,address,address,uint160,uint48,uint48)')).toBe(PERMIT2_PERMIT_TOPIC);
    expect(selectorOf('allowance(address,address)')).toBe(ALLOWANCE_SELECTOR);
    expect(selectorOf('allowance(address,address,address)')).toBe(PERMIT2_ALLOWANCE_SELECTOR);
    const w = (n: bigint | number) => bytesToHex(bigintToFixed(BigInt(n), 32));
    const logs = [
      { address: TOKEN, topics: [APPROVAL_TOPIC, addressTopic(OWNER), addressTopic(SPENDER)], data: w(1000), blockNumber: '0xa' },
      { address: A('ab'), topics: [APPROVAL_TOPIC, addressTopic(OWNER), addressTopic(SPENDER)], data: w(1), blockNumber: '0xb' }, // since revoked
      { address: PERMIT2, topics: [PERMIT2_PERMIT_TOPIC, addressTopic(OWNER), addressTopic(TOKEN), addressTopic(A('e2'))], data: '0x', blockNumber: '0xc' },
    ];
    const calls: string[] = [];
    const rpc = (async (method: string, params: unknown[]) => {
      calls.push(method);
      const p = params as Array<Record<string, unknown>>;
      if (method === 'eth_blockNumber') return '0xfa0';
      if (method === 'eth_getCode') return '0x';
      if (method === 'eth_getTransactionCount') return '0x7';
      if (method === 'eth_getBalance') return '0xde0b6b3a7640000';
      if (method === 'eth_getLogs') {
        const f = p[0] as { fromBlock: string; toBlock: string; address?: string; topics: Array<string | string[]> };
        return logs.filter((l) => Number(l.blockNumber) >= Number(f.fromBlock) && Number(l.blockNumber) <= Number(f.toBlock) && (!f.address || f.address === l.address) && f.topics.every((t, i) => (Array.isArray(t) ? t.includes(l.topics[i]) : t === l.topics[i])));
      }
      if (method === 'eth_call') {
        const { to, data } = p[0] as { to: string; data: string };
        if (to === TOKEN && data.startsWith(ALLOWANCE_SELECTOR)) return w(1000);
        if (data.startsWith(ALLOWANCE_SELECTOR)) return w(0);
        if (to === PERMIT2 && data.startsWith(PERMIT2_ALLOWANCE_SELECTOR)) return bytesToHex(concatBytes(bigintToFixed(50n, 32), bigintToFixed(1_900_000_000n, 32), bigintToFixed(0n, 32)));
      }
      throw new Error(`unexpected ${method}`);
    }) as EthRpc;
    const reads = await readDelegationExposure(rpc, { addresses: [OWNER], fromBlock: 0, chunk: 1000 });
    expect(reads[OWNER]).toEqual({
      code: '0x', nonce: 7, balanceWei: '1000000000000000000', complete: true,
      allowances: [{ token: TOKEN, spender: SPENDER, amount: '1000', via: 'erc20' }, { token: TOKEN, spender: A('e2'), amount: '50', via: 'permit2', expiration: 1_900_000_000 }],
    });
    expect(calls.filter((m) => m === 'eth_getLogs')).toHaveLength(10); // blocks 0–4000 in 1000-block chunks (5) × 2 queries
    const capped = await readDelegationExposure(rpc, { addresses: [OWNER], fromBlock: 0, maxBlocks: 500 });
    expect(capped[OWNER].complete).toBe(false);
    const report = await delegationExposure({ ledger: 'evm/1', chainId: 1, now: NOW, addresses: [OWNER], reads });
    expect(report.accounts[0].state).toBe('funds-in-eoa');
  });
});

describe('delegation exposure — set-code authorizations in a block', () => {
  const sk = secp256k1.utils.randomSecretKey();
  const authority = addressOfPublicKey(secp256k1.getPublicKey(sk, false));
  it('recovers the authority of an authorization signed here and finds it in a block', () => {
    const auth = signAuthorization(sk, 11155111, BAD_IMPL, 4);
    expect(recoverAuthority(auth)).toBe(authority);
    const other = signAuthorization(secp256k1.utils.randomSecretKey(), 11155111, BAD_IMPL, 0);
    const block = { transactions: [
      { type: '0x2', hash: '0x01' },
      { type: '0x4', hash: '0xAB', authorizationList: [other, auth] },
    ] };
    expect(scanSetCodeAuthorizations(block, [authority.toUpperCase().replace('0X', '0x')])).toEqual([{ txHash: '0xab', authority, delegate: BAD_IMPL, chainId: 11155111, nonce: 4 }]);
    expect(scanSetCodeAuthorizations(block, [A('99')])).toEqual([]);
  });
  it('a tampered field recovers someone else; a high-s signature is invalid under EIP-7702', () => {
    const auth = signAuthorization(sk, 1, BAD_IMPL, 4);
    expect(recoverAuthority({ ...auth, nonce: '0x5' })).not.toBe(authority);
    const n = secp256k1.Point.CURVE().n;
    const high = { ...auth, s: `0x${(n - BigInt(auth.s)).toString(16)}`, yParity: auth.yParity === '0x0' ? '0x1' : '0x0' };
    expect(recoverAuthority(high)).toBeNull();
  });
});
