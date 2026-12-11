/**
 * COPE node crystallized.
 * Node ID: v16-10-00-outflow-guard-evm-safe
 * Provenance: m/44'/144'/100'/principles/cope/v1#marketplace
 * governingPrinciple: m/44'/144'/100'/principles/cope/v1
 *
 * Safe (safe-global/safe-smart-account v1.3.0 and v1.4.1) as the EVM vault: constants, the EIP-712 SafeTx hash
 * the owners sign, and decoders for execTransaction calldata and the Safe's view functions.
 *
 * Every constant below was checked against the contracts at their release tags (Safe.sol / GnosisSafe.sol and
 * base/{OwnerManager,ModuleManager,GuardManager,FallbackManager}.sol) and is recomputed from its signature in
 * src/test/outflow-guard-evm.test.ts, so a typo fails the build instead of silently mis-hashing. The SafeTx hash
 * is also tested against a published vector (safe-eth-py test_hash_safe_multisig_tx_1_3, chain 4).
 *
 * Versions differ only in event indexing: v1.4.1 indexes ExecutionSuccess/Failure's txHash (topic1) and the
 * governance events' address; v1.3.0 puts them in data. Topic0 is the same (indexing is not in the signature),
 * so readers take the hash from topic1 when present, otherwise from the first data word.
 */
import { keccak_256 } from '@noble/hashes/sha3.js';
import { encodeWord, mustAddress, normAddress, parseUint, readAddressArray, readDynamicBytes, wordAt, wordToAddress, wordToBigint, wordToSmall, ZERO_ADDRESS } from './abi.ts';
import { bigintToFixed, bytesToHex, concatBytes, hexToBytes } from './rlp.ts';

/** keccak256("EIP712Domain(uint256 chainId,address verifyingContract)") — Safe ≥ 1.3.0. */
export const DOMAIN_SEPARATOR_TYPEHASH = '0x47e79534a245952e8b16893a336b85a3d9ea9fa8c573f3d803afb92a79469218';
/** keccak256("SafeTx(address to,uint256 value,bytes data,uint8 operation,uint256 safeTxGas,uint256 baseGas,uint256 gasPrice,address gasToken,address refundReceiver,uint256 nonce)"). */
export const SAFE_TX_TYPEHASH = '0xbb8310d486368db6bd6f849402fdd73ad53d316b5a4b2644ad6efe0f941286d8';
export const SAFE_TX_TYPE = 'SafeTx(address to,uint256 value,bytes data,uint8 operation,uint256 safeTxGas,uint256 baseGas,uint256 gasPrice,address gasToken,address refundReceiver,uint256 nonce)';

/** Start of the owners and modules linked lists. */
export const SENTINEL = '0x0000000000000000000000000000000000000001';
/** keccak256("guard_manager.guard.address"): where the Safe stores its transaction guard. */
export const GUARD_STORAGE_SLOT = '0x4a204f620c8c5ccdca3fd54d003badd85ba500436a431f0cbda4f558c93c34c8';
/** keccak256("fallback_manager.handler.address"): where the Safe stores its fallback handler. */
export const FALLBACK_HANDLER_STORAGE_SLOT = '0x6c9a6c4a39284e37ed1cf53d337577d14212a4870fb976a4366c693b939918d5';

export const SAFE_SELECTORS = {
  /** execTransaction(address,uint256,bytes,uint8,uint256,uint256,uint256,address,address,bytes) */
  execTransaction: '0x6a761202',
  /** nonce() */
  nonce: '0xaffed0e0',
  /** getOwners() */
  getOwners: '0xa0e67e2b',
  /** getThreshold() */
  getThreshold: '0xe75235b8',
  /** getModulesPaginated(address,uint256) */
  getModulesPaginated: '0xcc2f8452',
} as const;

export const SAFE_EVENTS = {
  /** ExecutionSuccess(bytes32,uint256) */
  ExecutionSuccess: '0x442e715f626346e8c54381002da614f62bee8d27386535b2521ec8540898556e',
  /** ExecutionFailure(bytes32,uint256) */
  ExecutionFailure: '0x23428b18acfb3ea64b08dc0c1d296ea9c09702c09083ca5272e64d115b687d23',
  /** ExecutionFromModuleSuccess(address) */
  ExecutionFromModuleSuccess: '0x6895c13664aa4f67288b25d7a21d7aaa34916e355fb9b6fae0a139a9085becb8',
  /** ExecutionFromModuleFailure(address) */
  ExecutionFromModuleFailure: '0xacd2c8702804128fdb0db2bb49f6d127dd0181c13fd45dbfe16de0930e2bd375',
  /** AddedOwner(address) */
  AddedOwner: '0x9465fa0c962cc76958e6373a993326400c1c94f8be2fe3a952adfa7f60b2ea26',
  /** RemovedOwner(address) */
  RemovedOwner: '0xf8d49fc529812e9a7c5c50e69c20f0dccc0db8fa95c98bc58cc9a4f1c1299eaf',
  /** ChangedThreshold(uint256) */
  ChangedThreshold: '0x610f7ff2b304ae8903c3de74c60c6ab1f7d6226b3f52c5161905bb5ad4039c93',
  /** EnabledModule(address) */
  EnabledModule: '0xecdf3a3effea5783a3c4c2140e677577666428d44ed9d474a0b3a4c9943f8440',
  /** DisabledModule(address) */
  DisabledModule: '0xaab4fa2b463f581b2b32cb3b7e3b704b9ce37cc209b5fb4d77e593ace4054276',
  /** ChangedGuard(address) */
  ChangedGuard: '0x1151116914515bc0891ff9047a6cb32cf902546f83066499bcf8ba33d2353fa2',
  /** ChangedFallbackHandler(address) */
  ChangedFallbackHandler: '0x5ac6c46c93c8d0e53714ba3b53db3e7c046da994313d7ed0d192028bc7c228b0',
} as const;

export const GOVERNANCE_EVENTS: Record<string, string> = {
  [SAFE_EVENTS.AddedOwner]: 'AddedOwner', [SAFE_EVENTS.RemovedOwner]: 'RemovedOwner', [SAFE_EVENTS.ChangedThreshold]: 'ChangedThreshold',
  [SAFE_EVENTS.EnabledModule]: 'EnabledModule', [SAFE_EVENTS.DisabledModule]: 'DisabledModule', [SAFE_EVENTS.ChangedGuard]: 'ChangedGuard',
  [SAFE_EVENTS.ChangedFallbackHandler]: 'ChangedFallbackHandler',
};

/** A SafeTx as owners sign it. Numbers are bigints; addresses lowercase. */
export interface SafeTx {
  to: string; value: bigint; data: Uint8Array; operation: number; safeTxGas: bigint; baseGas: bigint; gasPrice: bigint; gasToken: string; refundReceiver: string; nonce: bigint;
}

/** The wire form: numbers as decimal strings or 0x hex, data as 0x hex. */
export interface SafeTxInput {
  to: string; value: string | number; data: string; operation: string | number; safeTxGas: string | number; baseGas: string | number; gasPrice: string | number; gasToken: string; refundReceiver: string; nonce: string | number;
}

/** Normalize a SafeTx from its wire form; throws naming the first malformed field. */
export function normalizeSafeTx(x: unknown): SafeTx {
  const t = x as Partial<SafeTxInput> | null;
  if (!t || typeof t !== 'object') throw new Error('safeTx must be an object');
  const data = t.data === undefined || t.data === '' ? new Uint8Array(0) : hexToBytes(String(t.data));
  return {
    to: mustAddress(t.to, 'safeTx.to'),
    value: parseUint(t.value, 'safeTx.value'),
    data,
    operation: Number(parseUint(t.operation, 'safeTx.operation', 255n)),
    safeTxGas: parseUint(t.safeTxGas, 'safeTx.safeTxGas'),
    baseGas: parseUint(t.baseGas, 'safeTx.baseGas'),
    gasPrice: parseUint(t.gasPrice, 'safeTx.gasPrice'),
    gasToken: mustAddress(t.gasToken, 'safeTx.gasToken'),
    refundReceiver: mustAddress(t.refundReceiver, 'safeTx.refundReceiver'),
    nonce: parseUint(t.nonce, 'safeTx.nonce'),
  };
}

/** The wire form of a normalized SafeTx (decimal strings, 0x data). */
export const safeTxToInput = (t: SafeTx): SafeTxInput => ({
  to: t.to, value: t.value.toString(), data: bytesToHex(t.data), operation: t.operation, safeTxGas: t.safeTxGas.toString(), baseGas: t.baseGas.toString(),
  gasPrice: t.gasPrice.toString(), gasToken: t.gasToken, refundReceiver: t.refundReceiver, nonce: t.nonce.toString(),
});

/** domainSeparator() = keccak256(abi.encode(DOMAIN_SEPARATOR_TYPEHASH, chainId, safe)). */
export function safeDomainSeparator(chainId: number | bigint, safe: string): Uint8Array {
  return keccak_256(concatBytes(hexToBytes(DOMAIN_SEPARATOR_TYPEHASH), bigintToFixed(BigInt(chainId), 32), encodeWord({ type: 'address', value: safe })));
}

/** The SafeTx struct hash (bytes are hashed, as EIP-712 encodes dynamic types). */
export function safeTxStructHash(t: SafeTx): Uint8Array {
  return keccak_256(concatBytes(
    hexToBytes(SAFE_TX_TYPEHASH),
    encodeWord({ type: 'address', value: t.to }),
    bigintToFixed(t.value, 32),
    keccak_256(t.data),
    bigintToFixed(BigInt(t.operation), 32),
    bigintToFixed(t.safeTxGas, 32),
    bigintToFixed(t.baseGas, 32),
    bigintToFixed(t.gasPrice, 32),
    encodeWord({ type: 'address', value: t.gasToken }),
    encodeWord({ type: 'address', value: t.refundReceiver }),
    bigintToFixed(t.nonce, 32),
  ));
}

/** getTransactionHash(): keccak256(0x19 || 0x01 || domainSeparator || structHash), lowercase hex without 0x. */
export function safeTxHash(chainId: number | bigint, safe: string, tx: SafeTx | SafeTxInput): string {
  const t = (tx as SafeTx).data instanceof Uint8Array ? tx as SafeTx : normalizeSafeTx(tx);
  const digest = keccak_256(concatBytes(Uint8Array.of(0x19, 0x01), safeDomainSeparator(chainId, mustAddress(safe, 'safe')), safeTxStructHash(t)));
  return bytesToHex(digest).slice(2);
}

/** Decoded execTransaction calldata: the SafeTx without its nonce (the Safe supplies it) and the packed signatures. */
export interface ExecCall { tx: Omit<SafeTx, 'nonce'>; signatures: Uint8Array }

/** Decode execTransaction calldata; throws when it is not exactly that call. */
export function decodeExecTransaction(calldata: string | Uint8Array): ExecCall {
  const b = typeof calldata === 'string' ? hexToBytes(calldata) : calldata;
  if (b.length < 4 || bytesToHex(b.slice(0, 4)) !== SAFE_SELECTORS.execTransaction) throw new Error('not execTransaction calldata');
  const op = wordToSmall(wordAt(b, 4 + 3 * 32), 255);
  return {
    tx: {
      to: wordToAddress(wordAt(b, 4)),
      value: wordToBigint(wordAt(b, 4 + 32)),
      data: readDynamicBytes(b, 4, 2 * 32),
      operation: op,
      safeTxGas: wordToBigint(wordAt(b, 4 + 4 * 32)),
      baseGas: wordToBigint(wordAt(b, 4 + 5 * 32)),
      gasPrice: wordToBigint(wordAt(b, 4 + 6 * 32)),
      gasToken: wordToAddress(wordAt(b, 4 + 7 * 32)),
      refundReceiver: wordToAddress(wordAt(b, 4 + 8 * 32)),
    },
    signatures: readDynamicBytes(b, 4, 9 * 32),
  };
}

/** getOwners() return data → lowercase addresses. */
export const decodeOwners = (ret: string): string[] => readAddressArray(hexToBytes(ret), 0, 0, 100);

/** getModulesPaginated() return data → (modules, next). */
export function decodeModulesPage(ret: string): { modules: string[]; next: string } {
  const b = hexToBytes(ret);
  return { modules: readAddressArray(b, 0, 0, 100), next: wordToAddress(wordAt(b, 32)) };
}

/** A single uint256 return word. */
export const decodeUint = (ret: string): bigint => wordToBigint(wordAt(hexToBytes(ret), 0));

/** A storage word that holds an address (guard, fallback handler) → lowercase address or null when unset. */
export function storageAddress(word: string): string | null {
  const b = hexToBytes(word);
  if (b.length === 0) return null;
  const a = wordToAddress(wordAt(b, 0));
  return a === ZERO_ADDRESS ? null : normAddress(a);
}
