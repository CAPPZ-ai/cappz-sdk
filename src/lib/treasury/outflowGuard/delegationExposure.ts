/**
 * COPE node crystallized.
 * Node ID: v16-10-00-outflow-guard-evm-delegation-exposure
 * Provenance: m/44'/144'/100'/principles/cope/v1#marketplace
 * governingPrinciple: m/44'/144'/100'/principles/cope/v1
 *
 * Delegation exposure on EVM chains: which of an owner's accounts can be emptied by something other than a
 * guarded Safe, read from the chain.
 *
 * - EIP-7702 delegations: an EOA whose code is the delegation indicator 0xef0100 || address runs the delegate's
 *   code. 'delegated' only when the delegate is on the owner's known list; any other target is
 *   'delegated-unknown-target' — the drain this answers installed one with pre-signed authorizations.
 * - Funds in EOAs ('funds-in-eoa'): an EOA key can never be disabled and one EIP-7702 authorization installs
 *   code, so a balance behind an EOA cannot be guarded. Move it to a guarded Safe.
 * - Allowances (ERC-20 approve and Permit2) to spenders not on the owner's list: a spender pulls tokens later
 *   without any signature from the account.
 * - scanSetCodeAuthorizations: in a block, type-0x04 transactions carrying an authorization whose recovered
 *   authority is a watched address (the watcher's early warning; the authority need not send the transaction).
 *
 * The report is hashed (sha256 of canonical JSON) so it can be signed and compared. An incomplete read is
 * 'unknown', never reported as safe.
 */
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { canonicalJson, sha256HexOf } from '../../identity/canonical.ts';
import { addressTopic, encodeCall, normAddress, wordAt, wordToAddress, wordToBigint } from './evm/abi.ts';
import { bigintToBytes, bytesToBigint, bytesToHex, concatBytes, hexToBytes, rlpEncode } from './evm/rlp.ts';
import type { EthRpc } from './adapters/evm.ts';

/** EIP-7702 delegation indicator prefix (code = 0xef0100 || 20-byte address). */
export const DELEGATION_INDICATOR = '0xef0100';
/** Permit2's canonical deployment (same address on every chain it is deployed to). */
export const PERMIT2 = '0x000000000022d473030f116ddee9f6b43ac78ba3';
export const APPROVAL_TOPIC = '0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925';
/** Permit2 Approval(address indexed owner, address indexed token, address indexed spender, uint160 amount, uint48 expiration). */
export const PERMIT2_APPROVAL_TOPIC = '0xda9fa7c1b00402c17d0161b249b1ab8bbec047c5a52207b9c112deffd817036b';
/** Permit2 Permit(address indexed owner, address indexed token, address indexed spender, uint160 amount, uint48 expiration, uint48 nonce): what permit() emits instead of Approval. */
export const PERMIT2_PERMIT_TOPIC = '0xc6a377bfc4eb120024a8ac08eef205be16b817020812c73223e81d1bdb9708ec';
/** allowance(address,address) on ERC-20; allowance(address,address,address) on Permit2. */
export const ALLOWANCE_SELECTOR = '0xdd62ed3e';
export const PERMIT2_ALLOWANCE_SELECTOR = '0x927da105';

const HALF_N = secp256k1.Point.CURVE().n >> 1n;

export type DelegationState = 'none' | 'delegated' | 'delegated-unknown-target' | 'contract' | 'funds-in-eoa' | 'unknown';

export interface AllowanceRead { token: string; spender: string; amount: string; via: 'erc20' | 'permit2'; expiration?: number }

export interface AccountRead {
  /** 0x code ('0x' for none); null when not read. */
  code: string | null;
  nonce: number | null;
  balanceWei: string | null;
  allowances: AllowanceRead[] | null;
  /** Every read for the account finished and covered the whole range. */
  complete: boolean;
  /** 16.10.2: why the allowance scan did not finish (the endpoint refused it, the range was capped), when it did not. */
  allowanceProblem?: string;
}

export interface DelegationExposureInput {
  ledger: string;
  chainId: number;
  addresses: string[];
  /** Delegates the owner has reviewed (wallet implementations it trusts). */
  knownDelegates?: string[];
  reads: Record<string, AccountRead>;
  /** Spenders the owner allows (its own contracts, a settlement venue). Any other allowance is risky. */
  allowedSpenders?: string[];
  now: string;
}

export interface DelegationAccount {
  address: string; state: DelegationState; delegate: string | null; nonce: number | null; balanceWei: string | null;
  riskyAllowances: AllowanceRead[]; reasons: string[];
}

export type DelegationPosture = 'clear' | 'exposed' | 'unknown';

export interface DelegationExposureReport {
  kind: 'cappz-delegation-exposure/v1'; ledger: string; chainId: number; at: string; accounts: DelegationAccount[]; posture: DelegationPosture; reportHash: string;
}

/** The delegate named by an EIP-7702 delegation indicator, or null when the code is not one. */
export function delegateOf(code: string | null | undefined): string | null {
  const c = String(code ?? '').toLowerCase();
  return c.startsWith(DELEGATION_INDICATOR) && c.length === 2 + 46 && /^0x[0-9a-f]+$/.test(c) ? `0x${c.slice(8)}` : null;
}

export async function delegationExposure(input: DelegationExposureInput): Promise<DelegationExposureReport> {
  const known = new Set((input.knownDelegates ?? []).map((a) => a.toLowerCase()));
  const allowed = new Set((input.allowedSpenders ?? []).map((a) => a.toLowerCase()));
  const reads = new Map(Object.entries(input.reads).map(([k, v]) => [k.toLowerCase(), v]));
  const nowSec = Math.floor(Date.parse(input.now) / 1000);
  const accounts: DelegationAccount[] = [];
  for (const raw of input.addresses) {
    const address = normAddress(raw) ?? raw.toLowerCase();
    const r = reads.get(address);
    const reasons: string[] = [];
    const risky = (r?.allowances ?? []).filter((a) => !allowed.has(a.spender.toLowerCase()) && BigInt(a.amount) > 0n && !(a.via === 'permit2' && a.expiration !== undefined && a.expiration !== 0 && a.expiration < nowSec));
    for (const a of risky) reasons.push(`${a.spender} may spend ${a.amount} of ${a.token} (${a.via === 'permit2' ? 'Permit2' : 'ERC-20 allowance'}) without any signature from this account.`);
    const base = { address, nonce: r?.nonce ?? null, balanceWei: r?.balanceWei ?? null, riskyAllowances: risky };
    if (!r || r.code === null || r.nonce === null || r.balanceWei === null) {
      accounts.push({ ...base, state: 'unknown', delegate: delegateOf(r?.code), reasons: ['The account could not be read: not known to be safe.', ...reasons] });
      continue;
    }
    // 16.10.2: delegation and funds are read on their own; a refused or capped allowance scan withholds only "clear".
    const allowancesKnown = r.allowances !== null && r.complete;
    if (!allowancesKnown) reasons.push(`Token allowances were not fully read (${r.allowanceProblem ?? 'the read was incomplete'}): spenders may exist that this report does not show.`);
    const code = r.code.toLowerCase();
    const delegate = delegateOf(code);
    const balance = BigInt(r.balanceWei);
    let state: DelegationState;
    if (delegate) {
      state = known.has(delegate) ? 'delegated' : 'delegated-unknown-target';
      reasons.unshift(state === 'delegated'
        ? `EIP-7702 delegation to ${delegate}, a known delegate. The EOA key can still sign anything, including a new delegation.`
        : `EIP-7702 delegation to ${delegate}, which is not on the known list: whoever controls that code can move everything this account holds.`);
      if (state === 'delegated' && balance > 0n) reasons.push(`${balance} wei sits behind an EOA key that cannot be disabled.`);
    } else if (code !== '0x' && code !== '') {
      state = 'contract';
    } else if (balance > 0n) {
      state = 'funds-in-eoa';
      reasons.unshift(`${balance} wei in an EOA: its key can never be disabled and one EIP-7702 authorization installs code, so it cannot be guarded. Move it to a guarded Safe.`);
    } else state = 'none';
    if (!allowancesKnown && (state === 'none' || state === 'contract')) { accounts.push({ ...base, state: 'unknown', delegate, reasons: ['Nothing exposed was found, but the read was incomplete: not known to be safe.', ...reasons] }); continue; }
    accounts.push({ ...base, state, delegate, reasons });
  }
  const exposed = accounts.some((a) => a.state === 'delegated-unknown-target' || a.state === 'funds-in-eoa' || a.riskyAllowances.length || (a.state === 'delegated' && BigInt(a.balanceWei ?? '0') > 0n));
  const posture: DelegationPosture = exposed ? 'exposed' : accounts.some((a) => a.state === 'unknown') ? 'unknown' : 'clear';
  const body = { kind: 'cappz-delegation-exposure/v1' as const, ledger: input.ledger, chainId: input.chainId, at: input.now, accounts, posture };
  return { ...body, reportHash: await sha256HexOf(canonicalJson(body)) };
}

// ── Reader ──────────────────────────────────────────────────────────────────

interface RpcLog { address: string; topics: string[]; data: string; removed?: boolean }
const qty = (n: number) => `0x${n.toString(16)}`;
const hexNum = (h: unknown): number => Number(BigInt(String(h)));

export interface ReadExposureOptions {
  addresses: string[];
  /** First block to search for approvals (the accounts' first activity; 0 searches all history). */
  fromBlock: number;
  /** Last block (default: latest). */
  toBlock?: number;
  /** Most blocks searched; beyond it the read is incomplete. */
  maxBlocks?: number;
  /** Blocks per eth_getLogs request (default 2000). */
  chunk?: number;
  /**
   * 16.10.2: token contracts to scan for ERC-20 approvals. Given, approvals are read token by token (a log filter
   * with an address, which public endpoints serve); omitted, one scan across all tokens, which many refuse.
   */
  tokens?: string[];
}

/** Read code, nonce, balance and live allowances (ERC-20 and Permit2) for each address. */
export async function readDelegationExposure(rpc: EthRpc, o: ReadExposureOptions): Promise<Record<string, AccountRead>> {
  const chunk = Math.max(1, o.chunk ?? 2000);
  const latest = o.toBlock ?? hexNum(await rpc<string>('eth_blockNumber', []));
  const end = o.maxBlocks !== undefined ? Math.min(latest, o.fromBlock + Math.max(1, o.maxBlocks) - 1) : latest;
  const capped = end < latest;
  const tokens = (o.tokens ?? []).map((t) => normAddress(t)).filter((t): t is string => !!t);
  const out: Record<string, AccountRead> = {};
  for (const raw of o.addresses) {
    const address = normAddress(raw);
    if (!address) { out[raw.toLowerCase()] = { code: null, nonce: null, balanceWei: null, allowances: null, complete: false }; continue; }
    const read: AccountRead = { code: null, nonce: null, balanceWei: null, allowances: null, complete: false };
    out[address] = read;
    try {
      read.code = (await rpc<string>('eth_getCode', [address, 'latest'])) || '0x';
      read.nonce = hexNum(await rpc<string>('eth_getTransactionCount', [address, 'latest']));
      read.balanceWei = BigInt(await rpc<string>('eth_getBalance', [address, 'latest'])).toString();
    } catch {
      continue; // nothing known about this account: unknown
    }
    try {
      const owner = addressTopic(address);
      const erc20 = new Map<string, { token: string; spender: string }>();
      const p2 = new Map<string, { token: string; spender: string }>();
      for (let from = o.fromBlock; from <= end; from += chunk) {
        const range = { fromBlock: qty(from), toBlock: qty(Math.min(end, from + chunk - 1)) };
        for (const l of await rpc<RpcLog[]>('eth_getLogs', [{ ...range, ...(tokens.length ? { address: tokens } : {}), topics: [APPROVAL_TOPIC, owner] }])) {
          // ERC-20 Approval has 3 topics; ERC-721 indexes the token id as a 4th.
          if (l.removed || l.topics.length !== 3) continue;
          const token = l.address.toLowerCase(); const spender = wordToAddress(hexToBytes(l.topics[2]));
          erc20.set(`${token}|${spender}`, { token, spender });
        }
        for (const l of await rpc<RpcLog[]>('eth_getLogs', [{ ...range, address: PERMIT2, topics: [[PERMIT2_APPROVAL_TOPIC, PERMIT2_PERMIT_TOPIC], owner] }])) {
          if (l.removed || l.topics.length !== 4) continue;
          const token = wordToAddress(hexToBytes(l.topics[2])); const spender = wordToAddress(hexToBytes(l.topics[3]));
          p2.set(`${token}|${spender}`, { token, spender });
        }
      }
      // An event shows an allowance once existed; the current value is what can be spent now.
      const allowances: AllowanceRead[] = [];
      for (const { token, spender } of erc20.values()) {
        const ret = await rpc<string>('eth_call', [{ to: token, data: encodeCall(ALLOWANCE_SELECTOR, [{ type: 'address', value: address }, { type: 'address', value: spender }]) }, 'latest']);
        const amount = wordToBigint(wordAt(hexToBytes(ret), 0));
        if (amount > 0n) allowances.push({ token, spender, amount: amount.toString(), via: 'erc20' });
      }
      for (const { token, spender } of p2.values()) {
        const ret = hexToBytes(await rpc<string>('eth_call', [{ to: PERMIT2, data: encodeCall(PERMIT2_ALLOWANCE_SELECTOR, [{ type: 'address', value: address }, { type: 'address', value: token }, { type: 'address', value: spender }]) }, 'latest']));
        const amount = wordToBigint(wordAt(ret, 0));
        const expiration = Number(wordToBigint(wordAt(ret, 32)));
        if (amount > 0n) allowances.push({ token, spender, amount: amount.toString(), via: 'permit2', expiration });
      }
      read.allowances = allowances;
      read.complete = !capped;
      if (capped) read.allowanceProblem = `approvals searched up to block ${end} of ${latest}`;
    } catch (e) {
      read.complete = false;
      read.allowanceProblem = `the endpoint refused or failed the approval scan: ${String((e as Error)?.message ?? e).slice(0, 160)}`;
    }
  }
  return out;
}

// ── Set-code authorizations in a block ──────────────────────────────────────

/** keccak256(MAGIC 0x05 || rlp([chain_id, address, nonce])): what an EIP-7702 authorization signs. */
export function authorizationDigest(chainId: number | bigint, address: string, nonce: number | bigint): Uint8Array {
  const a = normAddress(address);
  if (!a) throw new Error('authorization address is not an EVM address');
  return keccak_256(concatBytes(Uint8Array.of(0x05), rlpEncode([bigintToBytes(BigInt(chainId)), hexToBytes(a), bigintToBytes(BigInt(nonce))])));
}

export interface RpcAuthorization { chainId: string; address: string; nonce: string; yParity?: string; v?: string; r: string; s: string }

/** The authority that signed an authorization, or null when the signature is invalid (including high s, which EIP-7702 rejects). */
export function recoverAuthority(a: RpcAuthorization): string | null {
  try {
    const rec = Number(BigInt(a.yParity ?? a.v ?? '0x0'));
    const r = BigInt(a.r); const s = BigInt(a.s);
    if ((rec !== 0 && rec !== 1) || s > HALF_N || r === 0n || s === 0n) return null;
    const pub = new secp256k1.Signature(r, s, rec).recoverPublicKey(authorizationDigest(BigInt(a.chainId), a.address, BigInt(a.nonce))).toBytes(false);
    return bytesToHex(keccak_256(pub.slice(1)).slice(12));
  } catch { return null; }
}

export interface SetCodeHit { txHash: string; authority: string; delegate: string; chainId: number; nonce: number }

/** Type-0x04 transactions in an eth_getBlockByNumber(full) result that delegate a watched address. */
export function scanSetCodeAuthorizations(block: { transactions?: unknown[] } | null, watched: string[]): SetCodeHit[] {
  const w = new Set(watched.map((a) => a.toLowerCase()));
  const hits: SetCodeHit[] = [];
  for (const t of block?.transactions ?? []) {
    const tx = t as { type?: string; hash?: string; authorizationList?: RpcAuthorization[] };
    if (typeof tx !== 'object' || tx === null || tx.type === undefined || Number(BigInt(tx.type)) !== 4) continue;
    for (const a of tx.authorizationList ?? []) {
      const authority = recoverAuthority(a);
      if (!authority || !w.has(authority)) continue;
      hits.push({ txHash: String(tx.hash ?? '').toLowerCase(), authority, delegate: String(a.address).toLowerCase(), chainId: Number(BigInt(a.chainId)), nonce: Number(BigInt(a.nonce)) });
    }
  }
  return hits;
}

/** Sign an authorization (tests and owner tooling): returns the RPC-shaped tuple. */
export function signAuthorization(secretKey: Uint8Array, chainId: number | bigint, address: string, nonce: number | bigint): RpcAuthorization {
  const sig = secp256k1.sign(authorizationDigest(chainId, address, nonce), secretKey, { prehash: false, format: 'recovered' });
  return {
    chainId: `0x${BigInt(chainId).toString(16)}`, address: normAddress(address)!, nonce: `0x${BigInt(nonce).toString(16)}`,
    yParity: `0x${sig[0].toString(16)}`, r: `0x${bytesToBigint(sig.slice(1, 33)).toString(16)}`, s: `0x${bytesToBigint(sig.slice(33, 65)).toString(16)}`,
  };
}
