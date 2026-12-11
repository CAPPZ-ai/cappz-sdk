/**
 * COPE node crystallized.
 * Node ID: v16-10-00-outflow-guard-evm
 * Provenance: m/44'/144'/100'/principles/cope/v1#marketplace
 * governingPrinciple: m/44'/144'/100'/principles/cope/v1
 *
 * EVM leg of the multi-chain outflow guard, on standard Safes (v1.3.0 / v1.4.1) and no custom contract.
 *
 * The vault is a Safe whose owners are exactly {guard EOA, operators Safe, optional recovery Safe} with threshold
 * 2: guard + operators (their own k-of-n) spends; operators + recovery (recovery threshold ≥ 2) is the break-glass
 * without the guard; operators alone or the guard alone cannot. The guard signs one thing: the EIP-712 SafeTx
 * hash of a plain native transfer or an ERC-20 transfer(address,uint256), CALL only, no gas refund, on the Safe's
 * CURRENT nonce. The core then applies destinations, caps and the combined budget.
 *
 * Why the current nonce only: the incident this answers drained an Ethereum hot wallet with 50 pre-signed
 * EIP-7702 authorizations. Signatures over future nonces are the same pattern on a Safe — a stack of valid
 * transactions waiting for whoever holds them. One live approval per nonce means at most the window's caps are
 * ever pre-authorized, and a nonce burn (a self-call with no value or data) voids anything outstanding.
 *
 * EOAs cannot be guarded: an EOA key can never be disabled, and with EIP-7702 one authorization installs code
 * that moves everything. legProblem requires a Safe setup; checkSetup refuses an account without code or with a
 * delegation indicator; funds in EOAs are reported by delegationExposure.ts as 'funds-in-eoa'.
 *
 * Trust boundaries: the guard is an independent co-signer on separate infrastructure. If its key and the
 * operators' quorum are both taken, the window caps are the loss; modules (which execute without owner
 * signatures) are a blocking setup finding, and the watcher reports module executions, owner/threshold/guard/
 * fallback changes and ERC-20 transfers the vault did not sign (spent allowances) as findings.
 *
 * leg.setup: { operatorsSafe: address, recoverySafe?: address, safeVersion?: '1.3.0' | '1.4.1' }.
 */
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { toHex } from '../../../identity/canonical.ts';
import { addressTopic, encodeCall, isLowerAddress, normAddress, wordAt, wordToAddress, wordToBigint, ZERO_ADDRESS } from '../evm/abi.ts';
import { bigintToFixed, bytesToBigint, bytesToHex, hexToBytes } from '../evm/rlp.ts';
import {
  decodeExecTransaction, decodeModulesPage, decodeOwners, decodeUint, FALLBACK_HANDLER_STORAGE_SLOT, GOVERNANCE_EVENTS, GUARD_STORAGE_SLOT, normalizeSafeTx,
  SAFE_EVENTS, SAFE_SELECTORS, safeTxHash as hashSafeTx, SENTINEL, storageAddress, type SafeTx, type SafeTxInput,
} from '../evm/safe.ts';
import type { LedgerDef } from '../ledgers.ts';
import type { GuardKeyInfo, GuardReason, LedgerContext, LedgerReader, OutflowAdapter, OutflowApprovalV2, OutflowLeg, OutflowOutput, ParsedOutflow, SetupCheck, SetupFinding, ValidatedOutflow } from '../types.ts';

export interface EvmLegSetup { operatorsSafe: string; recoverySafe?: string; safeVersion?: '1.3.0' | '1.4.1' }

/** JSON-RPC to an Ethereum node, injected so the same code runs on the edge node, in Deno and in tests. */
export type EthRpc = <T>(method: string, params: unknown[]) => Promise<T>;

/** ERC-20 selectors the guard recognizes. Only `transfer` pays out; the rest hand spending power to someone else. */
export const ERC20_SELECTORS = {
  transfer: '0xa9059cbb',
  approve: '0x095ea7b3',
  increaseAllowance: '0x39509351',
  permit: '0xd505accf',
  setApprovalForAll: '0xa22cb465',
  transferFrom: '0x23b872dd',
} as const;
/** Transfer(address,address,uint256). */
export const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

const APPROVALS = new Set<string>([ERC20_SELECTORS.approve, ERC20_SELECTORS.increaseAllowance, ERC20_SELECTORS.permit, ERC20_SELECTORS.setApprovalForAll]);
const UINT256_MAX = (1n << 256n) - 1n;
const N = secp256k1.Point.CURVE().n;

// ── Guard key ────────────────────────────────────────────────────────────────

/** The guard's secp256k1 secret: the 32-byte seed reduced mod n (zero is refused, never replaced). */
function guardSecret(seed: Uint8Array): Uint8Array {
  if (seed.length !== 32) throw new Error('The guard seed must be 32 bytes.');
  const d = bytesToBigint(seed) % N;
  if (d === 0n) throw new Error('The guard seed reduces to zero mod n; derive another.');
  return bigintToFixed(d, 32);
}

/** Lowercase 0x address of an uncompressed (65-byte) or compressed public key. */
export function addressOfPublicKey(pub: Uint8Array): string {
  const full = pub.length === 65 ? pub : secp256k1.Point.fromBytes(pub).toBytes(false);
  return bytesToHex(keccak_256(full.slice(1)).slice(12));
}

/** Address that signed a 32-byte digest with a 65-byte r||s||v signature (v 27/28 or 0/1). */
export function recoverSigner(digest: Uint8Array, signature65: Uint8Array): string {
  if (signature65.length !== 65) throw new Error('signature must be 65 bytes');
  const v = signature65[64];
  const rec = v >= 27 ? v - 27 : v;
  if (rec !== 0 && rec !== 1) throw new Error('bad recovery id');
  const sig = new secp256k1.Signature(bytesToBigint(signature65.slice(0, 32)), bytesToBigint(signature65.slice(32, 64)), rec);
  return addressOfPublicKey(sig.recoverPublicKey(digest).toBytes(false));
}

// ── Parsing ─────────────────────────────────────────────────────────────────

const noData = (t: SafeTx) => t.data.length === 0;

/** What one SafeTx does, as the guard reads it: outputs, self, and structural refusals. */
function classify(t: SafeTx, vault: string): { kind: 'outflow' | 'self'; outputs: OutflowOutput[]; reasons: GuardReason[] } {
  const reasons: GuardReason[] = [];
  const no = (code: string, message: string) => reasons.push({ code, message });
  const outputs: OutflowOutput[] = [];
  if (t.operation !== 0) no('delegatecall', `operation ${t.operation} is not CALL: a DELEGATECALL runs foreign code with the vault's own storage and balance, so it can rewrite owners or move everything. Only operation 0 is co-signed.`);
  if (t.gasPrice !== 0n || t.baseGas !== 0n || t.gasToken !== ZERO_ADDRESS || t.refundReceiver !== ZERO_ADDRESS) {
    no('refund-fields', 'gasPrice and baseGas must be 0 and gasToken and refundReceiver the zero address: a Safe gas refund is paid out of the vault to the refund receiver, outside every destination and cap.');
  }
  if (t.to === vault) {
    if (t.value === 0n && noData(t)) return { kind: 'self', outputs, reasons };
    if (!noData(t)) no('governance-change', 'A call from the vault to itself changes its owners, threshold, modules, transaction guard or fallback handler. That is a governance change for the recovery quorum, never a routine withdrawal.');
    else no('call-not-allowed', 'A call from the vault to itself is co-signed only as a nonce burn: value 0 and no data.');
    return { kind: 'outflow', outputs, reasons };
  }
  if (noData(t)) {
    if (t.value > 0n) outputs.push({ destination: t.to, asset: 'native', amount: t.value.toString() });
    return { kind: 'outflow', outputs, reasons };
  }
  if (t.value > 0n) no('call-not-allowed', 'Native value together with calldata is a contract call that can do anything with the coins; send coins with no data, or tokens with transfer() and no value.');
  if (t.data.length < 4) { no('bad-calldata', `Calldata of ${t.data.length} bytes has no 4-byte selector.`); return { kind: 'outflow', outputs, reasons }; }
  const sel = bytesToHex(t.data.slice(0, 4));
  if (sel === ERC20_SELECTORS.transfer) {
    if (t.data.length !== 4 + 64) { no('bad-calldata', `transfer(address,uint256) calldata must be exactly 68 bytes; it is ${t.data.length}. Extra or missing bytes are read differently by different tokens.`); return { kind: 'outflow', outputs, reasons }; }
    try {
      const to = wordToAddress(wordAt(t.data, 4));
      const amount = wordToBigint(wordAt(t.data, 36));
      outputs.push({ destination: to, asset: t.to, amount: amount.toString() });
    } catch (e) { no('bad-calldata', `transfer(address,uint256) calldata is malformed: ${(e as Error).message}.`); }
  } else if (APPROVALS.has(sel)) {
    no('token-approval', `Selector ${sel} grants an allowance or operator rights: whoever receives it can pull tokens later without the guard. Pay with transfer() instead.`);
  } else if (sel === ERC20_SELECTORS.transferFrom) {
    no('call-not-allowed', 'transferFrom spends someone else\'s allowance; the vault pays only with transfer() from its own balance.');
  } else {
    no('call-not-allowed', `Selector ${sel} on ${t.to} is not a native or ERC-20 transfer. The guard co-signs only payments it can read completely.`);
  }
  return { kind: 'outflow', outputs, reasons };
}

const ctxNonce = (ctx: LedgerContext): number | null => {
  const n = Number(ctx.nonce);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
};

// ── Setup ───────────────────────────────────────────────────────────────────

/** What the reader reads about the vault Safe and its owner Safes. */
export interface EvmSetupFacts {
  owners: string[]; threshold: number; nonce: number; modules: string[]; txGuard: string | null; fallbackHandler: string | null;
  operators: { owners: string[]; threshold: number } | null;
  recovery: { owners: string[]; threshold: number } | null;
  /** false = no code at the address (an EOA). */
  code?: boolean;
  /** Set when the account's code is an EIP-7702 delegation indicator: an EOA, whatever the code answers. */
  delegatedTo?: string | null;
}

export const evmAdapter: OutflowAdapter = {
  family: 'evm',
  units(_asset, value) {
    if (!/^\d+$/.test(String(value))) throw new Error(`${String(value)} is not a whole number of base units (wei or token units).`);
    const n = BigInt(value);
    if (n > UINT256_MAX) throw new Error(`${String(value)} does not fit in uint256.`);
    return n;
  },
  legProblem(leg, ledger) {
    if (!ledger.chainId) return 'the ledger has no chain id.';
    if (!isLowerAddress(leg.account)) return 'account must be the vault Safe\'s address in lowercase 0x-hex.';
    for (const d of leg.destinations) {
      if (!isLowerAddress(d.address)) return `destination ${d.address} must be a lowercase 0x-hex address.`;
      if (d.tag !== undefined) return `destination ${d.address}: EVM transfers carry no destination tag.`;
    }
    for (const l of leg.limits) if (l.asset !== 'native' && !isLowerAddress(l.asset)) return `asset ${l.asset} must be native or an ERC-20 contract address in lowercase 0x-hex.`;
    const s = leg.setup as unknown as Partial<EvmLegSetup>;
    // An EOA leg has no operators Safe: refused here, and on-chain again by checkSetup (no code / a delegation indicator).
    if (!isLowerAddress(s.operatorsSafe)) return 'setup.operatorsSafe: the operators Safe\'s address in lowercase 0x-hex. An EOA cannot be guarded: its key can never be disabled and EIP-7702 lets one signature install code that moves everything.';
    if (s.operatorsSafe === leg.account) return 'setup.operatorsSafe cannot be the vault itself.';
    if (s.recoverySafe !== undefined) {
      if (!isLowerAddress(s.recoverySafe)) return 'setup.recoverySafe: a lowercase 0x-hex Safe address, or omit it.';
      if (s.recoverySafe === leg.account || s.recoverySafe === s.operatorsSafe) return 'setup.recoverySafe must differ from the vault and the operators Safe.';
    }
    if (s.safeVersion !== undefined && s.safeVersion !== '1.3.0' && s.safeVersion !== '1.4.1') return 'setup.safeVersion: 1.3.0 or 1.4.1.';
    if (!/^\d+$/.test(String(leg.maxFee))) return 'maxFee: wei, a whole number.';
    return null;
  },
  async guardIdentity(seed): Promise<GuardKeyInfo> {
    const sk = guardSecret(seed);
    const pub = secp256k1.getPublicKey(sk, false);
    return { id: addressOfPublicKey(pub), publicKey: toHex(secp256k1.getPublicKey(sk, true)) };
  },
  async parse(leg, ledger, unsigned, ctx): Promise<ParsedOutflow> {
    const reasons: GuardReason[] = [];
    const base = { account: leg.account, fee: '0', expires: { kind: 'never' as const, value: null } };
    let t: SafeTx;
    try { t = normalizeSafeTx((unsigned as { safeTx?: unknown } | null)?.safeTx); } catch (e) {
      return { ...base, intentHash: '', kind: 'outflow', outputs: [], replay: { kind: 'nonce', value: '' }, reasons: [{ code: 'bad-safe-tx', message: `The request must be { safeTx: { to, value, data, operation, safeTxGas, baseGas, gasPrice, gasToken, refundReceiver, nonce } }: ${(e as Error).message}.` }] };
    }
    const intentHash = hashSafeTx(ledger.chainId!, leg.account, t);
    const c = classify(t, leg.account);
    reasons.push(...c.reasons);
    const nonce = ctxNonce(ctx);
    if (nonce === null) reasons.push({ code: 'no-nonce', message: 'The vault Safe\'s current nonce could not be read, so the guard cannot tell a next transaction from a pre-signed future one.' });
    else if (t.nonce !== BigInt(nonce)) {
      reasons.push({ code: 'nonce-gap', message: `The SafeTx uses nonce ${t.nonce}; the vault's current nonce is ${nonce}. The guard signs only the current nonce: signatures over future nonces are a stack of valid transactions waiting for whoever holds them — the pre-signed pattern of the EIP-7702 drain.` });
    }
    return {
      ...base, intentHash, kind: c.kind, outputs: c.outputs, replay: { kind: 'nonce', value: t.nonce.toString() }, reasons,
      facts: { safeTxHash: intentHash, nonce: t.nonce.toString(), to: t.to, operation: t.operation },
    };
  },
  /**
   * The guard's owner signature: ECDSA over the raw safeTxHash (Safe's v = 27/28 type, not eth_sign-prefixed,
   * which would be v + 4). Whoever assembles execTransaction must concatenate owner signatures sorted by owner
   * address ascending, or the Safe rejects them (GS026).
   */
  async cosign(leg, ledger, unsigned, parsed, seed) {
    const t = normalizeSafeTx((unsigned as { safeTx?: unknown }).safeTx);
    const h = hashSafeTx(ledger.chainId!, leg.account, t);
    if (h !== parsed.intentHash) throw new Error('The SafeTx changed between parse and cosign.');
    const sk = guardSecret(seed);
    const rec = secp256k1.sign(hexToBytes(h), sk, { prehash: false, format: 'recovered' });
    const sig = new Uint8Array(65);
    sig.set(rec.slice(1, 65), 0);
    sig[64] = 27 + rec[0];
    return { signature: bytesToHex(sig), signer: addressOfPublicKey(secp256k1.getPublicKey(sk, false)), safeTxHash: `0x${h}` };
  },
  checkSetup(leg, _ledger, guard, facts): SetupCheck {
    const f = facts as EvmSetupFacts | null | undefined;
    if (!f || !Array.isArray(f.owners)) return { state: 'unknown', findings: [{ code: 'unread', blocking: true, message: 'The vault Safe could not be read.' }] };
    const s = leg.setup as unknown as EvmLegSetup;
    const out: SetupFinding[] = [];
    const add = (code: string, blocking: boolean, message: string) => out.push({ code, blocking, message });
    const factsOut = { owners: f.owners, threshold: f.threshold, nonce: f.nonce, modules: f.modules, txGuard: f.txGuard, fallbackHandler: f.fallbackHandler };
    if (f.delegatedTo) return { state: 'not-set-up', facts: factsOut, findings: [{ code: 'delegated-eoa', blocking: true, message: `The account is an EOA with an EIP-7702 delegation to ${f.delegatedTo}: its own key still signs anything, so no co-signer can be load-bearing. Move the funds to a Safe.` }] };
    if (f.code === false) return { state: 'not-set-up', facts: factsOut, findings: [{ code: 'not-a-contract', blocking: true, message: 'The account has no code: it is an EOA (or not deployed). An EOA key cannot be disabled, and EIP-7702 lets one authorization install code, so an EOA cannot be guarded. Deploy a Safe and move the funds.' }] };
    const owners = f.owners.map((a) => a.toLowerCase());
    const guardId = guard.id.toLowerCase();
    const allowed = new Set([guardId, s.operatorsSafe, ...(s.recoverySafe ? [s.recoverySafe] : [])]);
    if (!owners.includes(guardId)) return { state: 'not-set-up', facts: factsOut, findings: [{ code: 'guard-not-owner', blocking: true, message: `The guard ${guardId} is not an owner of the vault Safe.` }] };
    if (!owners.includes(s.operatorsSafe)) add('operators-not-owner', true, `The operators Safe ${s.operatorsSafe} is not an owner of the vault Safe.`);
    for (const o of owners) if (!allowed.has(o)) add('unexpected-owner', true, `${o} is an owner but neither the guard, the operators Safe nor the recovery Safe: with it a quorum can form without the guard.`);
    if (f.threshold !== 2) add('threshold', true, `The threshold is ${f.threshold}; it must be 2 (guard + operators to spend, operators + recovery to break glass).`);
    if (f.modules.length) add('module-enabled', true, `Modules are enabled (${f.modules.join(', ')}): a module executes transactions without any owner signature, so the guard is bypassed. Disable them.`);
    if (!f.operators) add('operators-unread', true, `The operators Safe ${s.operatorsSafe} could not be read as a Safe: unknown is never safe.`);
    else if (f.operators.owners.map((a) => a.toLowerCase()).includes(guardId)) add('operators-contain-guard', true, 'The guard is an owner of the operators Safe: the guard key alone could then supply both vault signatures.');
    if (!s.recoverySafe) add('no-recovery-path', false, 'No recovery Safe: if the guard is lost or refuses wrongly, funds stay locked until the guard is restored.');
    else if (!owners.includes(s.recoverySafe)) add('recovery-not-owner', false, `The recovery Safe ${s.recoverySafe} is not an owner of the vault Safe: there is no break-glass path without the guard.`);
    else if (!f.recovery) add('recovery-unread', true, `The recovery Safe ${s.recoverySafe} could not be read as a Safe; with the operators it can spend without the guard, so it must be known.`);
    else {
      const rOwners = f.recovery.owners.map((a) => a.toLowerCase());
      if (f.recovery.threshold < 2) add('recovery-threshold', true, `The recovery Safe's threshold is ${f.recovery.threshold}; it must be at least 2, or one recovery key plus the operators spends without the guard.`);
      if (rOwners.includes(guardId)) add('recovery-contains-guard', true, 'The guard is an owner of the recovery Safe.');
      const ops = new Set((f.operators?.owners ?? []).map((a) => a.toLowerCase()));
      const shared = rOwners.filter((o) => ops.has(o));
      if (shared.length) add('recovery-contains-operator', true, `Operator key(s) ${shared.join(', ')} also sign for the recovery Safe: the operators could then spend without the guard.`);
    }
    if (f.txGuard) add('tx-guard-set', false, `A Safe transaction guard is set (${f.txGuard}). It can only add restrictions — but a faulty one can also block every transaction, including recovery.`);
    // Only unread owner Safes: not known to be bypassable, and never reported as load-bearing.
    const blocking = out.filter((x) => x.blocking);
    const state = !blocking.length ? 'guard-load-bearing' : blocking.every((x) => x.code.endsWith('-unread')) ? 'unknown' : 'guard-bypassable';
    return { state, findings: out, facts: factsOut };
  },
  approvalLive(a: OutflowApprovalV2, ctx: LedgerContext) {
    const n = ctxNonce(ctx);
    // Without a nonce reading the approval may still execute: count it.
    return n === null ? true : Number(a.replay.value) >= n;
  },
};

/** The unsigned nonce burn: a self-call with no value or data. Executing it voids every outstanding SafeTx on that nonce. */
export function evmSelfSpend(leg: OutflowLeg, nonce: number | string): { safeTx: SafeTxInput } {
  return { safeTx: { to: leg.account, value: '0', data: '0x', operation: 0, safeTxGas: '0', baseGas: '0', gasPrice: '0', gasToken: ZERO_ADDRESS, refundReceiver: ZERO_ADDRESS, nonce: String(nonce) } };
}

/** The EIP-712 SafeTx hash the owners sign (lowercase hex, no 0x). */
export function safeTxHash(chainId: number, safe: string, safeTx: SafeTxInput | SafeTx): string { return hashSafeTx(chainId, safe, safeTx); }

// ── Reader ──────────────────────────────────────────────────────────────────

export interface EvmReaderOptions {
  /** Most blocks one outflows() call scans; beyond it the read is incomplete (complete = false). */
  maxBlocks?: number;
  /** Blocks per eth_getLogs request (default and maximum 2000). */
  chunk?: number;
}

interface RpcLog { address: string; topics: string[]; data: string; blockNumber: string; transactionHash: string; logIndex: string; removed?: boolean }

const hexNum = (h: unknown): number => Number(BigInt(String(h)));
const qty = (n: number) => `0x${n.toString(16)}`;
/** EIP-7702 delegation indicator 0xef0100 || address. */
const DELEGATION_PREFIX = '0xef0100';

const SAFE_TOPICS = [SAFE_EVENTS.ExecutionSuccess, SAFE_EVENTS.ExecutionFailure, SAFE_EVENTS.ExecutionFromModuleSuccess, SAFE_EVENTS.ExecutionFromModuleFailure, ...Object.keys(GOVERNANCE_EVENTS)];

/** An indexed (v1.4.1) or non-indexed (v1.3.0) first event argument as a word. */
function firstArg(log: RpcLog): Uint8Array {
  if (log.topics.length >= 2) return hexToBytes(log.topics[1]);
  return wordAt(hexToBytes(log.data), 0);
}
/** The trailing uint256 `payment` of ExecutionSuccess/Failure (data word 0 in v1.4.1, word 1 in v1.3.0). */
function payment(log: RpcLog): bigint {
  const d = hexToBytes(log.data);
  return wordToBigint(wordAt(d, log.topics.length >= 2 ? 0 : 32));
}

export function evmReader(rpc: EthRpc, opts: EvmReaderOptions = {}): LedgerReader {
  const chunk = Math.max(1, Math.min(opts.chunk ?? 2000, 2000));
  const call = (to: string, data: string) => rpc<string>('eth_call', [{ to, data }, 'latest']);
  const times = new Map<number, string>();
  const blockTime = async (n: number) => {
    const hit = times.get(n); if (hit) return hit;
    const b = await rpc<{ timestamp: string } | null>('eth_getBlockByNumber', [qty(n), false]);
    if (!b) throw new Error(`block ${n} not found`);
    const at = new Date(hexNum(b.timestamp) * 1000).toISOString();
    times.set(n, at);
    return at;
  };
  const readNested = async (addr: string): Promise<{ owners: string[]; threshold: number } | null> => {
    try {
      const code = await rpc<string>('eth_getCode', [addr, 'latest']);
      if (!code || code === '0x' || code.toLowerCase().startsWith(DELEGATION_PREFIX)) return null;
      return { owners: decodeOwners(await call(addr, SAFE_SELECTORS.getOwners)), threshold: Number(decodeUint(await call(addr, SAFE_SELECTORS.getThreshold))) };
    } catch { return null; }
  };
  return {
    async context(leg) {
      const head = hexNum(await rpc<string>('eth_blockNumber', []));
      const nonce = Number(decodeUint(await call(leg.account, SAFE_SELECTORS.nonce)));
      return { height: head, time: new Date().toISOString(), nonce };
    },
    async setupFacts(leg): Promise<EvmSetupFacts> {
      const s = leg.setup as unknown as EvmLegSetup;
      const code = (await rpc<string>('eth_getCode', [leg.account, 'latest'])) ?? '0x';
      const empty: EvmSetupFacts = { owners: [], threshold: 0, nonce: 0, modules: [], txGuard: null, fallbackHandler: null, operators: null, recovery: null };
      if (code === '0x') return { ...empty, code: false };
      if (code.toLowerCase().startsWith(DELEGATION_PREFIX)) return { ...empty, code: true, delegatedTo: `0x${code.slice(8, 48).toLowerCase()}` };
      const owners = decodeOwners(await call(leg.account, SAFE_SELECTORS.getOwners));
      const threshold = Number(decodeUint(await call(leg.account, SAFE_SELECTORS.getThreshold)));
      const nonce = Number(decodeUint(await call(leg.account, SAFE_SELECTORS.nonce)));
      // v1.3.0 returns `next` as the first module NOT on the page; v1.4.1 as the last one on it. Adding `next`
      // when absent and continuing from it reads every module under both.
      const modules: string[] = [];
      let start = SENTINEL;
      for (let page = 0; page < 10; page++) {
        const r = decodeModulesPage(await call(leg.account, encodeCall(SAFE_SELECTORS.getModulesPaginated, [{ type: 'address', value: start }, { type: 'uint256', value: 10n }])));
        for (const m of r.modules) if (!modules.includes(m)) modules.push(m);
        if (r.next === SENTINEL || r.next === ZERO_ADDRESS || !r.modules.length) break;
        if (!modules.includes(r.next)) modules.push(r.next);
        start = r.next;
      }
      const txGuard = storageAddress(await rpc<string>('eth_getStorageAt', [leg.account, GUARD_STORAGE_SLOT, 'latest']));
      const fallbackHandler = storageAddress(await rpc<string>('eth_getStorageAt', [leg.account, FALLBACK_HANDLER_STORAGE_SLOT, 'latest']));
      return {
        owners, threshold, nonce, modules, txGuard, fallbackHandler, code: true, delegatedTo: null,
        operators: await readNested(s.operatorsSafe), recovery: s.recoverySafe ? await readNested(s.recoverySafe) : null,
      };
    },
    async outflows(leg, sinceHeight) {
      const vault = leg.account;
      const latest = hexNum(await rpc<string>('eth_blockNumber', []));
      if (latest <= sinceHeight) return { txs: [], head: sinceHeight, complete: true };
      const end = opts.maxBlocks !== undefined ? Math.min(latest, sinceHeight + Math.max(1, opts.maxBlocks)) : latest;
      const logs: RpcLog[] = [];
      for (let from = sinceHeight + 1; from <= end; from += chunk) {
        const to = Math.min(end, from + chunk - 1);
        const range = { fromBlock: qty(from), toBlock: qty(to) };
        logs.push(...await rpc<RpcLog[]>('eth_getLogs', [{ ...range, address: vault, topics: [SAFE_TOPICS] }]));
        // ERC-20 transfers out of the vault on any token contract: catches allowances spent by someone else.
        logs.push(...await rpc<RpcLog[]>('eth_getLogs', [{ ...range, topics: [TRANSFER_TOPIC, addressTopic(vault)] }]));
      }
      const byTx = new Map<string, { block: number; first: number; safe: RpcLog[]; transfers: OutflowOutput[] }>();
      for (const l of logs) {
        if (l.removed) continue;
        const key = l.transactionHash.toLowerCase();
        const g = byTx.get(key) ?? { block: hexNum(l.blockNumber), first: hexNum(l.logIndex), safe: [], transfers: [] };
        g.first = Math.min(g.first, hexNum(l.logIndex));
        byTx.set(key, g);
        const topic0 = (l.topics[0] ?? '').toLowerCase();
        if (topic0 === TRANSFER_TOPIC) {
          // ERC-20 only (3 topics); ERC-721 Transfer indexes the token id as a 4th topic.
          if (l.topics.length !== 3 || l.topics[1].toLowerCase() !== addressTopic(vault)) continue;
          try { g.transfers.push({ destination: wordToAddress(hexToBytes(l.topics[2])), asset: l.address.toLowerCase(), amount: wordToBigint(wordAt(hexToBytes(l.data), 0)).toString() }); } catch { /* malformed log: not an ERC-20 transfer */ }
        } else if (normAddress(l.address) === vault) g.safe.push(l);
      }
      const txs: ValidatedOutflow[] = [];
      const ordered = [...byTx.entries()].sort((a, b) => a[1].block - b[1].block || a[1].first - b[1].first);
      for (const [txid, g] of ordered) {
        const at = await blockTime(g.block);
        const topic = (l: RpcLog) => l.topics[0].toLowerCase();
        g.safe.sort((a, b) => hexNum(a.logIndex) - hexNum(b.logIndex));
        const execs = g.safe.filter((l) => topic(l) === SAFE_EVENTS.ExecutionSuccess || topic(l) === SAFE_EVENTS.ExecutionFailure);
        const moduleExecs = g.safe.filter((l) => topic(l) === SAFE_EVENTS.ExecutionFromModuleSuccess || topic(l) === SAFE_EVENTS.ExecutionFromModuleFailure);
        const gov = g.safe.filter((l) => GOVERNANCE_EVENTS[topic(l)]).map((l) => {
          const name = GOVERNANCE_EVENTS[topic(l)];
          try { const w = firstArg(l); return name === 'ChangedThreshold' ? `${name} ${wordToBigint(w)}` : `${name} ${wordToAddress(w)}`; } catch { return name; }
        });
        const governance = gov.length ? gov.join('; ') : undefined;
        const base = { legId: leg.id, txid, height: g.block, at };
        let transfersUsed = false;
        if (execs.length) {
          // Native value is not in any log: read it from the top-level execTransaction calldata when the
          // transaction called the vault directly (a relayer or batch contract hides it; tokens still show).
          let call: ReturnType<typeof decodeExecTransaction> | null = null;
          try {
            const tx = await rpc<{ to: string | null; input: string } | null>('eth_getTransactionByHash', [txid]);
            if (tx && normAddress(tx.to) === vault) call = decodeExecTransaction(tx.input);
          } catch { call = null; }
          execs.forEach((l, i) => {
            const success = topic(l) === SAFE_EVENTS.ExecutionSuccess;
            const hash = bytesToHex(firstArg(l)).slice(2);
            const outputs: OutflowOutput[] = [];
            let self = false;
            if (i === 0) {
              if (call && execs.length === 1) {
                if (call.tx.to === vault && call.tx.value === 0n && call.tx.data.length === 0) self = true;
                else if (success && call.tx.value > 0n && call.tx.operation === 0 && call.tx.to !== vault) outputs.push({ destination: call.tx.to, asset: 'native', amount: call.tx.value.toString() });
              }
              if (success) outputs.push(...g.transfers);
              transfersUsed = true;
            }
            txs.push({ ...base, intentHash: hash, success, outputs, fee: payment(l).toString(), ...(self && !outputs.length ? { self: true } : {}), ...(governance && i === 0 ? { governance } : {}) });
          });
        }
        for (const l of moduleExecs) {
          let module = 'unknown module';
          try { module = wordToAddress(firstArg(l)); } catch { /* keep unknown */ }
          const success = topic(l) === SAFE_EVENTS.ExecutionFromModuleSuccess;
          txs.push({ ...base, intentHash: null, success, outputs: success && !transfersUsed ? g.transfers : [], fee: '0', governance: `module execution by ${module} (a module moves funds without any owner signature)${governance ? `; ${governance}` : ''}` });
          transfersUsed = true;
        }
        if (!execs.length && !moduleExecs.length) {
          // Governance without a Safe execution, or tokens that left without the vault signing (an allowance spent
          // through transferFrom): never matchable to an approval, so always reported.
          if (governance || g.transfers.length) txs.push({ ...base, intentHash: null, success: true, outputs: g.transfers, fee: '0', ...(governance ? { governance } : {}) });
        }
      }
      // head = the last block actually read, so a caller resuming from it never skips a block.
      return { txs, head: end, complete: end === latest };
    },
  };
}
