/**
 * COPE node crystallized.
 * Node ID: v16-10-00-outflow-guard-evm-signing-filter
 * Provenance: m/44'/144'/100'/principles/cope/v1#marketplace
 * governingPrinciple: m/44'/144'/100'/principles/cope/v1
 *
 * A signing filter a custodian puts in front of its own HSM or MPC signer for EVM keys: given exactly what the
 * signer is asked to sign, allow or refuse it, with every reason. Stateless and pure.
 *
 * What it refuses, and why:
 * - EIP-7702 delegation in any form: a 0x04 set-code transaction or a bare authorization. One authorization
 *   installs code on the account that can move everything it holds, now and later — a governance change, never a
 *   routine withdrawal (`delegation`). An authorization with chain id 0 is valid on every EVM chain at once
 *   (`any-chain`); so is a legacy transaction without an EIP-155 chain id, and typed data without one.
 * - Nonces other than the account's next one (`nonce-ahead`, `nonce-stale`) when the caller knows it: pre-signing
 *   future nonces is how a drain is staged — the incident this answers used 50 pre-signed authorizations.
 * - Chains not on the list (`chain-not-allowed`).
 * - Blind 32-byte hashes (`blind-hash`): a hash could be an authorization digest keccak(0x05 || rlp([chainId,
 *   address, nonce])), a SafeTx hash or a transaction hash. Never sign what you cannot decode.
 * - Disguises: a "personal message" whose bytes are 0x05 || rlp([chainId, address, nonce])
 *   (`authorization-digest-disguised`), an unsigned transaction (`transaction-disguised`) or an EIP-712 preimage
 *   0x1901 || domain || struct (`typed-data-disguised`). They matter on signers that hash the message raw.
 * - Allowances: ERC-20 approve / increaseAllowance / permit, setApprovalForAll, Permit2 approve / permit, and
 *   typed-data Permit / Permit2 messages (`token-approval`): whoever gets one pulls tokens later, unsigned.
 * - Safe SafeTx typed data with DELEGATECALL (`delegatecall`) or gas-refund fields (`refund-fields`), or a call
 *   from the Safe to itself (`governance-change`).
 * - Contract calls whose selector is not allowed, contract creation and unknown typed data, unless the policy
 *   allows contract calls (`call-not-allowed`, `contract-creation`, `typed-data-not-allowed`). By default the
 *   only allowed selector is ERC-20 transfer(address,uint256).
 *
 * Trust boundary: this helps only when it runs in a separate trust domain from the host that asks for
 * signatures — inside HSM firmware or a co-signer on other infrastructure. On the same host as a compromised
 * signing service it is advisory: the attacker can call the key without it.
 */
import { normAddress, parseUint, wordAt, wordToAddress, wordToBigint, ZERO_ADDRESS } from './evm/abi.ts';
import { bytesToHex, hexToBytes, rlpBytes, rlpDecode, rlpInt, rlpList, type RlpItem } from './evm/rlp.ts';
import { decodeExecTransaction, SAFE_SELECTORS } from './evm/safe.ts';
import type { GuardReason } from './types.ts';

export interface SigningFilterPolicy {
  allowedChainIds: number[];
  /** The next nonce of accounts the caller tracks (address → nonce). Unknown accounts skip the nonce check. */
  accountNonces?: Record<string, number>;
  /** Allow contract calls with any selector, contract creation and unknown typed data. Default false. */
  allowContractCalls?: boolean;
  /** Selectors (0x + 8 hex) allowed when contract calls are not. Default: ERC-20 transfer only. */
  allowedSelectors?: string[];
}

export type SigningRequest =
  | { kind: 'transaction'; raw: string; from?: string }
  | { kind: 'typed-data'; data: unknown }
  | { kind: 'authorization'; chainId: number | string; address: string; nonce: number | string; authority?: string }
  | { kind: 'personal-message'; message: string }
  | { kind: 'raw-hash'; hash: string };

export interface SigningVerdict { verdict: 'allow' | 'refuse'; reasons: GuardReason[]; decoded: Record<string, unknown> }

const TRANSFER = '0xa9059cbb';
/** Selectors that grant spending power to someone else (ERC-20/721/1155, DAI, Permit2). */
export const APPROVAL_SELECTORS: Record<string, string> = {
  '0x095ea7b3': 'approve(address,uint256)',
  '0x39509351': 'increaseAllowance(address,uint256)',
  '0xd505accf': 'permit(address,address,uint256,uint256,uint8,bytes32,bytes32)',
  '0x8fcbaf0c': 'permit(address,address,uint256,uint256,bool,uint8,bytes32,bytes32) (DAI)',
  '0xa22cb465': 'setApprovalForAll(address,bool)',
  '0x87517c45': 'Permit2 approve(address,address,uint160,uint48)',
  '0x2b67b570': 'Permit2 permit(address,PermitSingle,bytes)',
  '0x2a2d80d1': 'Permit2 permit(address,PermitBatch,bytes)',
};
/** EIP-7702 MAGIC prefix of an authorization digest. */
export const AUTHORIZATION_MAGIC = 0x05;
/** EIP-7702 SET_CODE_TX_TYPE. */
export const SET_CODE_TX_TYPE = 0x04;

const lowerKeys = (r: Record<string, number> | undefined) => new Map(Object.entries(r ?? {}).map(([k, v]) => [k.toLowerCase(), v]));

// ── Transactions ────────────────────────────────────────────────────────────

export interface DecodedTx {
  type: number; chainId: bigint | null; nonce: bigint; to: string | null; value: bigint; data: Uint8Array;
  authorizations?: Array<{ chainId: bigint; address: string; nonce: bigint; yParity: number; r: bigint; s: bigint }>;
}

const addrField = (item: RlpItem | undefined, what: string): string | null => {
  const b = rlpBytes(item, what);
  if (b.length === 0) return null;
  if (b.length !== 20) throw new Error(`${what}: an address is 20 bytes`);
  return bytesToHex(b);
};

/** Decode an UNSIGNED transaction (legacy, 0x01, 0x02, 0x04); throws on anything else or a signed one. */
export function decodeUnsignedTx(raw: Uint8Array): DecodedTx {
  if (!raw.length) throw new Error('empty transaction');
  const t = raw[0];
  if (t >= 0xc0) {
    const f = rlpList(rlpDecode(raw), 'legacy transaction');
    if (f.length !== 6 && f.length !== 9) throw new Error(`a legacy unsigned transaction has 6 or 9 fields, not ${f.length}`);
    let chainId: bigint | null = null;
    if (f.length === 9) {
      if (rlpBytes(f[7]).length || rlpBytes(f[8]).length) throw new Error('the transaction is already signed (r, s set); send it unsigned');
      chainId = rlpInt(f[6], 'chainId');
    }
    return { type: 0, chainId, nonce: rlpInt(f[0], 'nonce'), to: addrField(f[3], 'to'), value: rlpInt(f[4], 'value'), data: rlpBytes(f[5], 'data') };
  }
  const body = rlpList(rlpDecode(raw.slice(1)), 'typed transaction');
  const expect = (n: number) => { if (body.length !== n) throw new Error(`a type-${t} unsigned transaction has ${n} fields, not ${body.length} (signed or malformed)`); };
  if (t === 0x01) {
    expect(8);
    return { type: 1, chainId: rlpInt(body[0], 'chainId'), nonce: rlpInt(body[1], 'nonce'), to: addrField(body[4], 'to'), value: rlpInt(body[5], 'value'), data: rlpBytes(body[6], 'data') };
  }
  if (t === 0x02) {
    expect(9);
    return { type: 2, chainId: rlpInt(body[0], 'chainId'), nonce: rlpInt(body[1], 'nonce'), to: addrField(body[5], 'to'), value: rlpInt(body[6], 'value'), data: rlpBytes(body[7], 'data') };
  }
  if (t === SET_CODE_TX_TYPE) {
    expect(10);
    const auths = rlpList(body[9], 'authorization_list').map((a, i) => {
      const x = rlpList(a, `authorization ${i}`);
      if (x.length !== 6) throw new Error(`authorization ${i}: [chain_id, address, nonce, y_parity, r, s]`);
      return { chainId: rlpInt(x[0], 'auth chainId'), address: addrField(x[1], 'auth address') ?? '', nonce: rlpInt(x[2], 'auth nonce'), yParity: Number(rlpInt(x[3], 'yParity')), r: rlpInt(x[4], 'r'), s: rlpInt(x[5], 's') };
    });
    return { type: 4, chainId: rlpInt(body[0], 'chainId'), nonce: rlpInt(body[1], 'nonce'), to: addrField(body[5], 'to'), value: rlpInt(body[6], 'value'), data: rlpBytes(body[7], 'data'), authorizations: auths };
  }
  throw new Error(`transaction type 0x${t.toString(16).padStart(2, '0')} is not supported`);
}

// ── The filter ──────────────────────────────────────────────────────────────

export function evaluateSigningRequest(policy: SigningFilterPolicy, request: SigningRequest): SigningVerdict {
  const reasons: GuardReason[] = [];
  const decoded: Record<string, unknown> = { kind: request?.kind ?? null };
  const no = (code: string, message: string) => { if (!reasons.some((r) => r.code === code && r.message === message)) reasons.push({ code, message }); };
  const nonces = lowerKeys(policy.accountNonces);
  const allowedChains = new Set(policy.allowedChainIds.map(Number));
  const chain = (id: bigint | number | null, what: string) => {
    if (id === null) { no('any-chain', `${what} carries no chain id, so its signature is valid on every EVM chain.`); return; }
    if (BigInt(id) === 0n) { no('any-chain', `${what} uses chain id 0, which is valid on every EVM chain at once.`); return; }
    if (!allowedChains.has(Number(id))) no('chain-not-allowed', `${what} is for chain ${id}, which the policy does not allow (${[...allowedChains].join(', ') || 'none'}).`);
  };
  const nonce = (account: string | undefined, n: bigint, what: string) => {
    const a = account ? normAddress(account) : null;
    if (!a || !nonces.has(a)) return;
    const next = BigInt(nonces.get(a)!);
    if (n > next) no('nonce-ahead', `${what} uses nonce ${n}; ${a}'s next nonce is ${next}. Signing future nonces stages transactions for later — the pre-signed pattern behind the EIP-7702 drain.`);
    else if (n < next) no('nonce-stale', `${what} uses nonce ${n}, already used by ${a} (next is ${next}); it cannot execute and is not signed.`);
  };
  const calldata = (data: Uint8Array, to: string | null, what: string) => {
    if (!data.length) return;
    if (data.length < 4) { no('bad-calldata', `${what} has ${data.length} bytes of calldata and no selector.`); return; }
    const sel = bytesToHex(data.slice(0, 4));
    decoded.selector = sel;
    if (APPROVAL_SELECTORS[sel]) { no('token-approval', `${what} calls ${APPROVAL_SELECTORS[sel]}: it grants spending power that can be used later without any signature from this key.`); return; }
    if (sel === TRANSFER && data.length === 68) {
      try { decoded.transfer = { token: to, recipient: wordToAddress(wordAt(data, 4)), amount: wordToBigint(wordAt(data, 36)).toString() }; } catch (e) { no('bad-calldata', `${what}: transfer calldata is malformed (${(e as Error).message}).`); }
    }
    if (policy.allowContractCalls) return;
    const allowed = new Set((policy.allowedSelectors ?? [TRANSFER]).map((s) => s.toLowerCase()));
    if (!allowed.has(sel)) no('call-not-allowed', `${what} calls selector ${sel}, which the policy does not allow.`);
    else if (sel === TRANSFER && data.length !== 68) no('bad-calldata', `${what}: transfer(address,uint256) calldata must be exactly 68 bytes.`);
  };
  /** SafeTx rules shared by typed data and execTransaction calldata. */
  const safeTx = (t: { to: string; operation: number; gasPrice: bigint; baseGas: bigint; gasToken: string; refundReceiver: string; data: Uint8Array; value: bigint }, safe: string | null, what: string) => {
    if (t.operation !== 0) no('delegatecall', `${what} uses operation ${t.operation} (DELEGATECALL): foreign code runs with the Safe's storage and balance and can rewrite its owners or move everything.`);
    if (t.gasPrice !== 0n || t.baseGas !== 0n || t.gasToken !== ZERO_ADDRESS || t.refundReceiver !== ZERO_ADDRESS) no('refund-fields', `${what} sets gas-refund fields: the refund is paid out of the Safe to the refund receiver, outside any destination list.`);
    if (safe && t.to === safe && t.data.length) no('governance-change', `${what} calls the Safe itself: an owner, threshold, module, guard or fallback-handler change.`);
    else calldata(t.data, t.to, `${what}'s inner call`);
  };

  try {
    switch (request?.kind) {
      case 'transaction': {
        let tx: DecodedTx;
        try { tx = decodeUnsignedTx(hexToBytes(request.raw)); } catch (e) { no('bad-transaction', `The transaction could not be decoded exactly: ${(e as Error).message}.`); break; }
        Object.assign(decoded, { type: tx.type, chainId: tx.chainId?.toString() ?? null, nonce: tx.nonce.toString(), to: tx.to, value: tx.value.toString(), dataBytes: tx.data.length });
        chain(tx.chainId, 'The transaction');
        nonce(request.from, tx.nonce, 'The transaction');
        if (tx.type === 4) {
          decoded.authorizations = (tx.authorizations ?? []).map((a) => ({ chainId: a.chainId.toString(), address: a.address, nonce: a.nonce.toString() }));
          no('delegation', 'A set-code (type 0x04, EIP-7702) transaction installs a delegation: the authorizing account then runs the delegate\'s code, which can move everything it holds. That is a governance change, never a routine withdrawal.');
          for (const a of tx.authorizations ?? []) if (a.chainId === 0n) no('any-chain', `An authorization to ${a.address} uses chain id 0: valid on every EVM chain at once.`);
        }
        if (tx.to === null) { if (!policy.allowContractCalls) no('contract-creation', 'The transaction deploys a contract; the policy does not allow contract calls.'); break; }
        if (tx.data.length >= 4 && bytesToHex(tx.data.slice(0, 4)) === SAFE_SELECTORS.execTransaction) {
          try { const c = decodeExecTransaction(tx.data); decoded.safeTx = { to: c.tx.to, value: c.tx.value.toString(), operation: c.tx.operation }; safeTx(c.tx, tx.to, 'The Safe transaction'); } catch (e) { no('bad-calldata', `execTransaction calldata is malformed: ${(e as Error).message}.`); }
          if (!policy.allowContractCalls && !(policy.allowedSelectors ?? []).map((s) => s.toLowerCase()).includes(SAFE_SELECTORS.execTransaction)) no('call-not-allowed', 'The transaction calls a Safe\'s execTransaction, which the policy does not allow.');
        } else calldata(tx.data, tx.to, 'The transaction');
        break;
      }
      case 'authorization': {
        const chainId = parseUint(request.chainId, 'chainId');
        const n = parseUint(request.nonce, 'nonce', (1n << 64n) - 2n);
        const address = normAddress(request.address);
        Object.assign(decoded, { chainId: chainId.toString(), address, nonce: n.toString(), authority: request.authority ? normAddress(request.authority) : null });
        if (!address) no('bad-authorization', 'The authorization names no valid delegate address.');
        no('delegation', `An EIP-7702 authorization lets ${address ?? 'the delegate'} run its code as this account — it can move everything the account holds, now and later. That is a governance change, never a routine withdrawal.`);
        chain(chainId, 'The authorization');
        nonce(request.authority, n, 'The authorization');
        break;
      }
      case 'typed-data': {
        const d = (typeof request.data === 'string' ? JSON.parse(request.data) : request.data) as { types?: Record<string, unknown>; primaryType?: string; domain?: Record<string, unknown>; message?: Record<string, unknown> } | null;
        if (!d || typeof d !== 'object' || typeof d.primaryType !== 'string' || !d.types || !d.domain || !d.message) { no('bad-typed-data', 'Typed data must carry types, primaryType, domain and message (EIP-712).'); break; }
        const pt = d.primaryType;
        const domainChain = d.domain.chainId === undefined ? null : parseUint(d.domain.chainId as string, 'domain.chainId');
        const verifying = d.domain.verifyingContract === undefined ? null : normAddress(d.domain.verifyingContract);
        Object.assign(decoded, { primaryType: pt, domain: { name: d.domain.name ?? null, chainId: domainChain?.toString() ?? null, verifyingContract: verifying } });
        chain(domainChain, `Typed data ${pt}`);
        if (/^Permit/.test(pt)) no('token-approval', `Typed data ${pt} is a permit: signing it grants an allowance (ERC-2612, DAI or Permit2) that ${String(d.message.spender ?? 'the spender')} can use later without this key.`);
        else if (pt === 'SafeTx') {
          const m = d.message;
          const t = {
            to: normAddress(m.to) ?? '', value: parseUint(m.value ?? 0, 'value'), data: hexToBytes(String(m.data ?? '0x')), operation: Number(parseUint(m.operation ?? 0, 'operation', 255n)),
            gasPrice: parseUint(m.gasPrice ?? 0, 'gasPrice'), baseGas: parseUint(m.baseGas ?? 0, 'baseGas'), gasToken: normAddress(m.gasToken ?? ZERO_ADDRESS) ?? '', refundReceiver: normAddress(m.refundReceiver ?? ZERO_ADDRESS) ?? '',
          };
          const n = parseUint(m.nonce ?? m._nonce, 'nonce');
          decoded.safeTx = { to: t.to, value: t.value.toString(), operation: t.operation, nonce: n.toString() };
          if (!t.to || !t.gasToken || !t.refundReceiver) no('bad-typed-data', 'SafeTx addresses are malformed.');
          safeTx(t, verifying, 'The SafeTx');
          nonce(verifying ?? undefined, n, 'The SafeTx');
        } else if (!policy.allowContractCalls) no('typed-data-not-allowed', `Typed data ${pt} is not a type this policy understands; orders and other typed messages can move assets, so they are refused unless contract calls are allowed.`);
        break;
      }
      case 'personal-message': {
        const m = String(request.message ?? '');
        const bytes = /^0x(?:[0-9a-fA-F]{2})*$/.test(m) ? hexToBytes(m) : new TextEncoder().encode(m);
        decoded.bytes = bytes.length;
        if (bytes[0] === AUTHORIZATION_MAGIC) {
          try {
            const l = rlpList(rlpDecode(bytes.slice(1)));
            if (l.length === 3 && l.every((x) => x instanceof Uint8Array)) no('authorization-digest-disguised', 'The message is 0x05 || rlp([chainId, address, nonce]) — the preimage of an EIP-7702 authorization. A signer that hashes it raw would sign a delegation.');
          } catch { /* not RLP: an ordinary message */ }
        }
        if (bytes.length === 66 && bytes[0] === 0x19 && bytes[1] === 0x01) no('typed-data-disguised', 'The message is 0x1901 || domainSeparator || structHash — an EIP-712 preimage (a permit or SafeTx could hide in it). Sign typed data as typed data.');
        if (bytes.length && (bytes[0] >= 0xc0 || bytes[0] <= 0x04)) {
          try { decodeUnsignedTx(bytes); no('transaction-disguised', 'The message is an unsigned transaction. A signer that hashes it raw would sign the transaction; send it as a transaction.'); } catch { /* not a transaction */ }
        }
        break;
      }
      case 'raw-hash': {
        decoded.hash = String(request.hash ?? '').toLowerCase();
        no('blind-hash', 'A raw 32-byte hash cannot be decoded: it could be an EIP-7702 authorization digest keccak(0x05 || rlp([chainId, address, nonce])), a SafeTx hash or a transaction hash. Never sign what you cannot decode; send the transaction, typed data or message itself.');
        break;
      }
      default:
        no('bad-request', 'The request kind must be transaction, typed-data, authorization, personal-message or raw-hash.');
    }
  } catch (e) {
    no('bad-request', `The request could not be read exactly: ${(e as Error).message}.`);
  }
  return { verdict: reasons.length ? 'refuse' : 'allow', reasons, decoded };
}
