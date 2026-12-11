/**
 * COPE node crystallized.
 * Node ID: v16-10-00-outflow-guard-evm-rlp
 * Provenance: m/44'/144'/100'/principles/cope/v1#marketplace
 * governingPrinciple: m/44'/144'/100'/principles/cope/v1
 *
 * The smallest RLP (Ethereum's Recursive Length Prefix) the EVM leg needs, plus hex and integer byte helpers.
 * Decoding is strict: non-canonical encodings (a single byte below 0x80 wrapped in a prefix, a long form for a
 * short payload, length bytes with a leading zero, trailing bytes) are refused, because a filter that reads bytes
 * differently from the client that executes them can be shown one thing and sign another.
 */

export type RlpItem = Uint8Array | RlpItem[];

const HEX = /^(?:0x)?((?:[0-9a-fA-F]{2})*)$/;

/** 0x-hex (or bare hex) → bytes; throws on odd length or a non-hex character. */
export function hexToBytes(h: string): Uint8Array {
  const m = HEX.exec(String(h).trim());
  if (!m) throw new Error(`not hex: ${String(h).slice(0, 20)}`);
  return Uint8Array.from(m[1].match(/../g) ?? [], (x) => parseInt(x, 16));
}

export const bytesToHex = (b: Uint8Array): string => `0x${Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')}`;

export function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

/** Minimal big-endian bytes of a non-negative integer (0 → empty, as RLP writes it). */
export function bigintToBytes(n: bigint): Uint8Array {
  if (n < 0n) throw new Error('negative integer');
  if (n === 0n) return new Uint8Array(0);
  let h = n.toString(16);
  if (h.length % 2) h = `0${h}`;
  return hexToBytes(h);
}

/** Fixed-width big-endian bytes (ABI words, 32-byte keys). */
export function bigintToFixed(n: bigint, width: number): Uint8Array {
  const b = bigintToBytes(n);
  if (b.length > width) throw new Error(`integer does not fit in ${width} bytes`);
  const out = new Uint8Array(width);
  out.set(b, width - b.length);
  return out;
}

export function bytesToBigint(b: Uint8Array): bigint {
  let n = 0n;
  for (const x of b) n = (n << 8n) | BigInt(x);
  return n;
}

/** An RLP integer field: canonical (no leading zero byte) or it is refused. */
export function rlpInt(item: RlpItem | undefined, what = 'integer'): bigint {
  if (!(item instanceof Uint8Array)) throw new Error(`${what}: expected a byte string`);
  if (item.length > 0 && item[0] === 0) throw new Error(`${what}: leading zero (non-canonical)`);
  if (item.length > 32) throw new Error(`${what}: longer than 32 bytes`);
  return bytesToBigint(item);
}

/** An RLP byte string field. */
export function rlpBytes(item: RlpItem | undefined, what = 'bytes'): Uint8Array {
  if (!(item instanceof Uint8Array)) throw new Error(`${what}: expected a byte string`);
  return item;
}

export function rlpList(item: RlpItem | undefined, what = 'list'): RlpItem[] {
  if (!Array.isArray(item)) throw new Error(`${what}: expected a list`);
  return item;
}

function lengthPrefix(len: number, offset: number): Uint8Array {
  if (len < 56) return Uint8Array.of(offset + len);
  const lb = bigintToBytes(BigInt(len));
  return concatBytes(Uint8Array.of(offset + 55 + lb.length), lb);
}

export function rlpEncode(item: RlpItem): Uint8Array {
  if (item instanceof Uint8Array) {
    if (item.length === 1 && item[0] < 0x80) return item;
    return concatBytes(lengthPrefix(item.length, 0x80), item);
  }
  const body = concatBytes(...item.map(rlpEncode));
  return concatBytes(lengthPrefix(body.length, 0xc0), body);
}

/** Decode exactly one item spanning all of `bytes`; throws on anything non-canonical or left over. */
export function rlpDecode(bytes: Uint8Array): RlpItem {
  const [item, end] = decodeAt(bytes, 0, 0);
  if (end !== bytes.length) throw new Error('trailing bytes after the RLP item');
  return item;
}

function readLength(b: Uint8Array, at: number, n: number): number {
  if (at + n > b.length) throw new Error('RLP length runs past the end');
  if (b[at] === 0) throw new Error('RLP length with a leading zero (non-canonical)');
  let len = 0;
  for (let i = 0; i < n; i++) len = len * 256 + b[at + i];
  if (len < 56) throw new Error('RLP long form for a short payload (non-canonical)');
  if (len > 2 ** 32) throw new Error('RLP payload too large');
  return len;
}

function decodeAt(b: Uint8Array, at: number, depth: number): [RlpItem, number] {
  if (depth > 32) throw new Error('RLP nested too deeply');
  if (at >= b.length) throw new Error('RLP item runs past the end');
  const p = b[at];
  if (p < 0x80) return [b.slice(at, at + 1), at + 1];
  if (p <= 0xb7) {
    const len = p - 0x80;
    if (at + 1 + len > b.length) throw new Error('RLP string runs past the end');
    if (len === 1 && b[at + 1] < 0x80) throw new Error('RLP single byte below 0x80 wrapped (non-canonical)');
    return [b.slice(at + 1, at + 1 + len), at + 1 + len];
  }
  if (p <= 0xbf) {
    const n = p - 0xb7;
    const len = readLength(b, at + 1, n);
    const start = at + 1 + n;
    if (start + len > b.length) throw new Error('RLP string runs past the end');
    return [b.slice(start, start + len), start + len];
  }
  let start: number; let len: number;
  if (p <= 0xf7) { len = p - 0xc0; start = at + 1; } else { const n = p - 0xf7; len = readLength(b, at + 1, n); start = at + 1 + n; }
  const end = start + len;
  if (end > b.length) throw new Error('RLP list runs past the end');
  const items: RlpItem[] = [];
  let o = start;
  while (o < end) { const [it, next] = decodeAt(b, o, depth + 1); if (next > end) throw new Error('RLP list item runs past its list'); items.push(it); o = next; }
  return [items, end];
}
