/**
 * COPE node crystallized.
 * Node ID: v16-10-00-outflow-guard-evm-abi
 * Provenance: m/44'/144'/100'/principles/cope/v1#marketplace
 * governingPrinciple: m/44'/144'/100'/principles/cope/v1
 *
 * The few Solidity ABI pieces the EVM leg needs: addresses (EIP-55 checked when mixed case, lowercase out),
 * selectors and event topics from their signatures, 32-byte words, and the dynamic `bytes` / `address[]` heads.
 * Decoders are strict (an address word with high bytes set, an offset past the end, padding that is not zero) so
 * the guard never reads calldata more generously than the contract that executes it.
 */
import { keccak_256 } from '@noble/hashes/sha3.js';
import { bigintToFixed, bytesToBigint, bytesToHex, concatBytes, hexToBytes } from './rlp.ts';

export const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
const ADDR = /^0x[0-9a-fA-F]{40}$/;

export const keccakHex = (b: Uint8Array): string => bytesToHex(keccak_256(b));
const utf8 = (s: string) => new TextEncoder().encode(s);

/** EIP-55 mixed-case checksum of an address. */
export function toChecksumAddress(a: string): string {
  const lower = a.toLowerCase().slice(2);
  const h = bytesToHex(keccak_256(utf8(lower))).slice(2);
  return `0x${[...lower].map((c, i) => (parseInt(h[i], 16) >= 8 ? c.toUpperCase() : c)).join('')}`;
}

/** Lowercase 0x address, or null when malformed (a mixed-case address must carry a valid EIP-55 checksum). */
export function normAddress(a: unknown): string | null {
  if (typeof a !== 'string' || !ADDR.test(a)) return null;
  const body = a.slice(2);
  const mixed = body !== body.toLowerCase() && body !== body.toUpperCase();
  if (mixed && toChecksumAddress(a) !== a) return null;
  return a.toLowerCase();
}

export function mustAddress(a: unknown, what = 'address'): string {
  const n = normAddress(a);
  if (!n) throw new Error(`${what}: not an EVM address (0x + 40 hex, EIP-55 checksum if mixed case)`);
  return n;
}

/** Lowercase 0x address strictly in lowercase (policy fields: the core compares strings). */
export const isLowerAddress = (a: unknown): a is string => typeof a === 'string' && /^0x[0-9a-f]{40}$/.test(a);

/** 4-byte selector, `0x` + 8 hex. */
export const selectorOf = (signature: string): string => bytesToHex(keccak_256(utf8(signature)).slice(0, 4));
/** Event topic0, `0x` + 64 hex. */
export const topicOf = (signature: string): string => keccakHex(utf8(signature));

/** Decimal or 0x-hex non-negative integer → bigint; throws otherwise. */
export function parseUint(v: unknown, what = 'integer', max = (1n << 256n) - 1n): bigint {
  let n: bigint;
  if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) n = BigInt(v);
  else if (typeof v === 'bigint' && v >= 0n) n = v;
  else if (typeof v === 'string' && /^\d+$/.test(v)) n = BigInt(v);
  else if (typeof v === 'string' && /^0x[0-9a-fA-F]+$/.test(v)) n = BigInt(v);
  else throw new Error(`${what}: not a non-negative integer (decimal or 0x hex)`);
  if (n > max) throw new Error(`${what}: too large`);
  return n;
}

// ── Encoding ────────────────────────────────────────────────────────────────

export type AbiArg = { type: 'address'; value: string } | { type: 'uint256'; value: bigint } | { type: 'bytes32'; value: Uint8Array };

export function encodeWord(a: AbiArg): Uint8Array {
  if (a.type === 'address') return bigintToFixed(BigInt(mustAddress(a.value)), 32);
  if (a.type === 'uint256') return bigintToFixed(a.value, 32);
  if (a.value.length !== 32) throw new Error('bytes32 must be 32 bytes');
  return a.value;
}

/** Static-argument calldata: selector || words. */
export const encodeCall = (selector: string, args: AbiArg[] = []): string => bytesToHex(concatBytes(hexToBytes(selector), ...args.map(encodeWord)));

/** A 32-byte topic for an address (indexed parameter). */
export const addressTopic = (a: string): string => bytesToHex(bigintToFixed(BigInt(mustAddress(a)), 32));

// ── Decoding ────────────────────────────────────────────────────────────────

/** Word `i` (32 bytes) of `data`; throws when short. */
export function wordAt(data: Uint8Array, byteOffset: number): Uint8Array {
  if (byteOffset < 0 || byteOffset + 32 > data.length) throw new Error('ABI data too short');
  return data.slice(byteOffset, byteOffset + 32);
}

export const wordToBigint = (w: Uint8Array): bigint => bytesToBigint(w);

/** An address word: the 12 high bytes must be zero (a dirty word is refused, not truncated). */
export function wordToAddress(w: Uint8Array): string {
  if (w.length !== 32 || w.slice(0, 12).some((x) => x !== 0)) throw new Error('ABI address word has high bytes set');
  return bytesToHex(w.slice(12));
}

/** A small integer word (offsets, lengths, enums): refuses anything that does not fit a safe number. */
export function wordToSmall(w: Uint8Array, max = 2 ** 32): number {
  const n = bytesToBigint(w);
  if (n > BigInt(max)) throw new Error('ABI offset or length out of range');
  return Number(n);
}

/** Dynamic `bytes` whose head offset is at `headOffset` (relative to `base`). Padding must be zero. */
export function readDynamicBytes(data: Uint8Array, base: number, headOffset: number): Uint8Array {
  const off = wordToSmall(wordAt(data, base + headOffset));
  const at = base + off;
  const len = wordToSmall(wordAt(data, at));
  const start = at + 32;
  if (start + len > data.length) throw new Error('ABI bytes run past the end');
  const padded = Math.ceil(len / 32) * 32;
  if (start + padded > data.length) throw new Error('ABI bytes padding missing');
  if (data.slice(start + len, start + padded).some((x) => x !== 0)) throw new Error('ABI bytes padding is not zero');
  return data.slice(start, start + len);
}

/** Dynamic `address[]` whose head offset is at `headOffset` (relative to `base`). */
export function readAddressArray(data: Uint8Array, base: number, headOffset: number, maxLen = 1000): string[] {
  const off = wordToSmall(wordAt(data, base + headOffset));
  const at = base + off;
  const len = wordToSmall(wordAt(data, at));
  if (len > maxLen) throw new Error('ABI array too long');
  const out: string[] = [];
  for (let i = 0; i < len; i++) out.push(wordToAddress(wordAt(data, at + 32 + i * 32)));
  return out;
}
