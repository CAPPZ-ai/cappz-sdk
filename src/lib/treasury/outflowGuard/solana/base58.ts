/**
 * COPE node crystallized.
 * Node ID: v16-10-00-outflow-guard-solana
 * Provenance: m/44'/144'/100'/principles/cope/v1#marketplace
 * governingPrinciple: m/44'/144'/100'/principles/cope/v1
 *
 * Base58 (Bitcoin alphabet), as Solana writes keys, blockhashes and signatures. Written here rather than taken as
 * a dependency: the guard parses what it signs with code it can read end to end. Strict: an unknown character
 * throws, and pubkeyBytes insists on exactly 32 bytes, so a malformed key is an error, never a different key.
 */

const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const INDEX = new Map([...ALPHABET].map((c, i) => [c, i]));

export function base58Encode(bytes: Uint8Array): string {
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let out = '';
  while (n > 0n) { out = ALPHABET[Number(n % 58n)] + out; n /= 58n; }
  return '1'.repeat(zeros) + out;
}

export function base58Decode(s: string): Uint8Array {
  if (typeof s !== 'string') throw new Error('base58: not a string.');
  let zeros = 0;
  while (zeros < s.length && s[zeros] === '1') zeros++;
  let n = 0n;
  for (const c of s) {
    const v = INDEX.get(c);
    if (v === undefined) throw new Error(`base58: invalid character ${JSON.stringify(c)}.`);
    n = n * 58n + BigInt(v);
  }
  const body: number[] = [];
  while (n > 0n) { body.unshift(Number(n & 0xffn)); n >>= 8n; }
  return new Uint8Array([...new Array(zeros).fill(0), ...body]);
}

/** A 32-byte public key (account address) from base58; throws on anything else. */
export function pubkeyBytes(s: string): Uint8Array {
  const b = base58Decode(s);
  if (b.length !== 32) throw new Error(`${s} is not a 32-byte base58 key.`);
  return b;
}

export const isPubkey = (s: unknown): s is string => {
  if (typeof s !== 'string' || s.length < 32 || s.length > 44) return false;
  try { pubkeyBytes(s); return true; } catch { return false; }
};
