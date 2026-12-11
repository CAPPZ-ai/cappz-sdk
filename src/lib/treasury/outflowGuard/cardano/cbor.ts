/**
 * COPE node crystallized.
 * Node ID: v16-10-00-outflow-guard-cardano
 * Provenance: m/44'/144'/100'/principles/cope/v1#marketplace
 * governingPrinciple: m/44'/144'/100'/principles/cope/v1
 *
 * A minimal CBOR (RFC 8949) reader and writer for Cardano transactions. The reader keeps every item's exact byte
 * range, because the guard signs blake2b-256 of the body bytes AS GIVEN: a re-encoding could differ from what is
 * submitted (definite vs indefinite lengths, set tags, non-shortest integers), and then the txid the guard signed
 * would not be the transaction on the ledger. The identity codec (src/lib/identity/cbor.ts) is strict for WebAuthn
 * and refuses tags and indefinite lengths, both of which Cardano uses, and it returns values without spans.
 *
 * The reader accepts what the ledger accepts (tags, indefinite lengths, 64-bit integers as bigint) and refuses
 * truncation, trailing bytes, deep nesting and reserved encodings: attacker bytes decode or throw.
 */

export type CborItem =
  | { kind: 'uint'; value: bigint; start: number; end: number }
  | { kind: 'nint'; value: bigint; start: number; end: number }
  | { kind: 'bytes'; bytes: Uint8Array; indefinite: boolean; start: number; end: number }
  | { kind: 'text'; text: string; start: number; end: number }
  | { kind: 'array'; items: CborItem[]; indefinite: boolean; start: number; end: number }
  | { kind: 'map'; entries: Array<[CborItem, CborItem]>; indefinite: boolean; start: number; end: number }
  | { kind: 'tag'; tag: bigint; item: CborItem; start: number; end: number }
  | { kind: 'simple'; value: number; start: number; end: number }
  | { kind: 'float'; value: number; start: number; end: number };

const MAX_DEPTH = 64;
const MAX_ITEMS = 1 << 20;

class Reader {
  at = 0;
  count = 0;
  constructor(readonly b: Uint8Array) {}
  need(n: number) { if (n < 0 || this.at + n > this.b.length) throw new Error('cbor: truncated'); }
  byte() { this.need(1); return this.b[this.at++]; }
  take(n: number) { this.need(n); const out = this.b.subarray(this.at, this.at + n); this.at += n; return out; }
}

function arg(r: Reader, info: number): bigint {
  if (info < 24) return BigInt(info);
  const n = info === 24 ? 1 : info === 25 ? 2 : info === 26 ? 4 : info === 27 ? 8 : -1;
  if (n < 0) throw new Error(`cbor: reserved additional info ${info}`);
  let v = 0n;
  for (const x of r.take(n)) v = (v << 8n) | BigInt(x);
  return v;
}

const len = (v: bigint): number => { if (v > BigInt(MAX_ITEMS)) throw new Error('cbor: length too large'); return Number(v); };

function item(r: Reader, depth: number): CborItem {
  if (depth > MAX_DEPTH) throw new Error('cbor: nested too deep');
  if (++r.count > MAX_ITEMS) throw new Error('cbor: too many items');
  const start = r.at;
  const ib = r.byte();
  const major = ib >> 5; const info = ib & 31;
  const indefinite = info === 31;
  if (indefinite && (major === 0 || major === 1 || major === 6)) throw new Error('cbor: indefinite length on a non-container');
  switch (major) {
    case 0: return { kind: 'uint', value: arg(r, info), start, end: r.at };
    case 1: return { kind: 'nint', value: -1n - arg(r, info), start, end: r.at };
    case 2: case 3: {
      let bytes: Uint8Array;
      if (indefinite) {
        const parts: Uint8Array[] = [];
        for (;;) {
          if (r.b[r.at] === 0xff) { r.at++; break; }
          const c = item(r, depth + 1);
          if ((major === 2 && c.kind !== 'bytes') || (major === 3 && c.kind !== 'text') || (c as { indefinite?: boolean }).indefinite) throw new Error('cbor: bad chunk in an indefinite string');
          parts.push(c.kind === 'bytes' ? c.bytes : new TextEncoder().encode((c as { text: string }).text));
        }
        bytes = concat(parts);
      } else bytes = r.take(len(arg(r, info))).slice();
      if (major === 2) return { kind: 'bytes', bytes, indefinite, start, end: r.at };
      return { kind: 'text', text: new TextDecoder('utf-8', { fatal: true }).decode(bytes), start, end: r.at };
    }
    case 4: {
      const items: CborItem[] = [];
      if (indefinite) { while (r.b[r.at] !== 0xff) { r.need(1); items.push(item(r, depth + 1)); } r.at++; }
      else { const n = len(arg(r, info)); for (let i = 0; i < n; i++) items.push(item(r, depth + 1)); }
      return { kind: 'array', items, indefinite, start, end: r.at };
    }
    case 5: {
      const entries: Array<[CborItem, CborItem]> = [];
      if (indefinite) { while (r.b[r.at] !== 0xff) { r.need(1); entries.push([item(r, depth + 1), item(r, depth + 1)]); } r.at++; }
      else { const n = len(arg(r, info)); for (let i = 0; i < n; i++) entries.push([item(r, depth + 1), item(r, depth + 1)]); }
      return { kind: 'map', entries, indefinite, start, end: r.at };
    }
    case 6: { const tag = arg(r, info); return { kind: 'tag', tag, item: item(r, depth + 1), start, end: r.at }; }
    default: {
      if (info < 24) return { kind: 'simple', value: info, start, end: r.at };
      if (info === 24) { const v = r.byte(); if (v < 32) throw new Error('cbor: bad simple value'); return { kind: 'simple', value: v, start, end: r.at }; }
      if (info === 25) { const x = r.take(2); return { kind: 'float', value: half((x[0] << 8) | x[1]), start, end: r.at }; }
      if (info === 26) { const x = r.take(4); return { kind: 'float', value: new DataView(x.buffer, x.byteOffset, 4).getFloat32(0), start, end: r.at }; }
      if (info === 27) { const x = r.take(8); return { kind: 'float', value: new DataView(x.buffer, x.byteOffset, 8).getFloat64(0), start, end: r.at }; }
      throw new Error('cbor: unexpected break or reserved simple value');
    }
  }
}

function half(h: number): number {
  const e = (h >> 10) & 31; const f = h & 1023; const s = h & 0x8000 ? -1 : 1;
  if (e === 0) return s * 2 ** -14 * (f / 1024);
  if (e === 31) return f ? NaN : s * Infinity;
  return s * 2 ** (e - 15) * (1 + f / 1024);
}

/** Decode exactly one item covering all of `bytes`; trailing bytes are an error. */
export function cborDecode(bytes: Uint8Array): CborItem {
  const r = new Reader(bytes);
  const it = item(r, 0);
  if (r.at !== bytes.length) throw new Error('cbor: trailing bytes');
  return it;
}

/** The exact encoded bytes of an item, as they were in the input. */
export const cborSpan = (bytes: Uint8Array, it: CborItem): Uint8Array => bytes.subarray(it.start, it.end);

/** Strip one set tag (258), which Conway allows on sets of inputs and similar. */
export const untagSet = (it: CborItem): CborItem => (it.kind === 'tag' && it.tag === 258n ? it.item : it);

// ── Writer ───────────────────────────────────────────────────────────────────

/** What the writer encodes. Arrays are definite unless wrapped in { indef }; maps keep the given entry order. */
export type CborIn =
  | number | bigint | Uint8Array | string | boolean | null | undefined
  | CborIn[]
  | { indef: CborIn[] }
  | { map: Array<[CborIn, CborIn]> }
  | { tag: number | bigint; value: CborIn }
  | { raw: Uint8Array }
  | { indefBytes: Uint8Array[] };

function head(major: number, v: bigint, out: number[]) {
  if (v < 0n) throw new Error('cbor: negative length');
  const m = major << 5;
  if (v < 24n) out.push(m | Number(v));
  else if (v < 0x100n) out.push(m | 24, Number(v));
  else if (v < 0x10000n) out.push(m | 25, Number(v >> 8n), Number(v & 0xffn));
  else if (v < 0x100000000n) out.push(m | 26, ...[24n, 16n, 8n, 0n].map((s) => Number((v >> s) & 0xffn)));
  else if (v < 0x10000000000000000n) out.push(m | 27, ...[56n, 48n, 40n, 32n, 24n, 16n, 8n, 0n].map((s) => Number((v >> s) & 0xffn)));
  else throw new Error('cbor: integer beyond 64 bits (use a bignum tag)');
}

function write(x: CborIn, out: number[]) {
  if (typeof x === 'number' || typeof x === 'bigint') {
    if (typeof x === 'number' && !Number.isSafeInteger(x)) throw new Error('cbor: only safe integers as numbers');
    const v = BigInt(x);
    if (v >= 0n) head(0, v, out); else head(1, -1n - v, out);
  } else if (x instanceof Uint8Array) { head(2, BigInt(x.length), out); for (const b of x) out.push(b); }
  else if (typeof x === 'string') { const b = new TextEncoder().encode(x); head(3, BigInt(b.length), out); for (const c of b) out.push(c); }
  else if (x === false) out.push(0xf4);
  else if (x === true) out.push(0xf5);
  else if (x === null) out.push(0xf6);
  else if (x === undefined) out.push(0xf7);
  else if (Array.isArray(x)) { head(4, BigInt(x.length), out); for (const i of x) write(i, out); }
  else if ('indef' in x) { out.push(0x9f); for (const i of x.indef) write(i, out); out.push(0xff); }
  else if ('map' in x) { head(5, BigInt(x.map.length), out); for (const [k, v] of x.map) { write(k, out); write(v, out); } }
  else if ('tag' in x) { head(6, BigInt(x.tag), out); write(x.value, out); }
  else if ('raw' in x) { for (const b of x.raw) out.push(b); }
  else if ('indefBytes' in x) { out.push(0x5f); for (const c of x.indefBytes) write(c, out); out.push(0xff); }
  else throw new Error('cbor: cannot encode value');
}

export function cborEncode(x: CborIn): Uint8Array { const out: number[] = []; write(x, out); return Uint8Array.from(out); }

export function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0; for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
