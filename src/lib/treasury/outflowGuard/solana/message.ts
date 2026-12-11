/**
 * COPE node crystallized.
 * Node ID: v16-10-00-outflow-guard-solana
 * Provenance: m/44'/144'/100'/principles/cope/v1#marketplace
 * governingPrinciple: m/44'/144'/100'/principles/cope/v1
 *
 * The Solana transaction message, byte for byte: what every signer signs. Legacy and v0 layouts:
 *
 *   [0x80|version]?  (v0 only; a legacy message starts with numRequiredSignatures, always < 0x80)
 *   header: numRequiredSignatures u8, numReadonlySigned u8, numReadonlyUnsigned u8
 *   accountKeys: shortvec × 32 bytes
 *   recentBlockhash: 32 bytes
 *   instructions: shortvec × { programIdIndex u8, accounts shortvec × u8, data shortvec × u8 }
 *   addressTableLookups (v0 only): shortvec × { table 32 bytes, writable shortvec × u8, readonly shortvec × u8 }
 *
 * The parser is strict: trailing bytes, out-of-range indices, duplicate keys or an unknown version throw, so the
 * guard never approves bytes it read differently from the runtime. The encoder exists for tests and for callers
 * that build the guard's input; it writes exactly what the parser reads.
 */
import { base58Decode, base58Encode, pubkeyBytes } from './base58.ts';

export const SYSTEM_PROGRAM = '11111111111111111111111111111111';
export const COMPUTE_BUDGET_PROGRAM = 'ComputeBudget111111111111111111111111111111';
export const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const TOKEN_2022_PROGRAM = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
export const WRAPPED_SOL_MINT = 'So11111111111111111111111111111111111111112';

export interface CompiledInstruction { programIdIndex: number; accounts: number[]; data: Uint8Array }
export interface AddressTableLookup { table: string; writable: number[]; readonly: number[] }
export interface SolMessage {
  version: 'legacy' | 0;
  header: { numRequiredSignatures: number; numReadonlySigned: number; numReadonlyUnsigned: number };
  accountKeys: string[];
  recentBlockhash: string;
  instructions: CompiledInstruction[];
  addressTableLookups: AddressTableLookup[];
}

// ── shortvec (compact-u16): 7 bits per byte, little-endian, at most 3 bytes ──

export function encodeShortVec(n: number): number[] {
  if (!Number.isInteger(n) || n < 0 || n > 0xffff) throw new Error(`shortvec: ${n} out of range.`);
  const out: number[] = [];
  let v = n;
  for (;;) {
    const b = v & 0x7f; v >>= 7;
    if (v === 0) { out.push(b); return out; }
    out.push(b | 0x80);
  }
}

class Reader {
  o = 0;
  constructor(readonly b: Uint8Array) {}
  u8(): number { if (this.o >= this.b.length) throw new Error('message: unexpected end.'); return this.b[this.o++]; }
  bytes(n: number): Uint8Array { if (this.o + n > this.b.length) throw new Error('message: unexpected end.'); const s = this.b.slice(this.o, this.o + n); this.o += n; return s; }
  shortVec(): number {
    // Mirrors the runtime: at most 3 bytes, no redundant (alias) encodings, value ≤ u16::MAX.
    let v = 0;
    for (let i = 0; i < 3; i++) {
      const b = this.u8();
      v |= (b & 0x7f) << (7 * i);
      if ((b & 0x80) === 0) {
        if (i > 0 && b === 0) throw new Error('message: non-canonical shortvec.');
        if (v > 0xffff) throw new Error('message: shortvec overflow.');
        return v;
      }
    }
    throw new Error('message: shortvec too long.');
  }
  key(): string { return base58Encode(this.bytes(32)); }
  done(): boolean { return this.o === this.b.length; }
}

/** Parse message bytes. Throws on anything the runtime would not read the same way. */
export function parseMessage(bytes: Uint8Array): SolMessage {
  const r = new Reader(bytes);
  let version: SolMessage['version'] = 'legacy';
  const first = bytes[0];
  if (first === undefined) throw new Error('message: empty.');
  if (first & 0x80) {
    const v = first & 0x7f;
    if (v !== 0) throw new Error(`message: version ${v} is not supported.`);
    version = 0; r.u8();
  }
  const header = { numRequiredSignatures: r.u8(), numReadonlySigned: r.u8(), numReadonlyUnsigned: r.u8() };
  const nKeys = r.shortVec();
  const accountKeys: string[] = [];
  for (let i = 0; i < nKeys; i++) accountKeys.push(r.key());
  if (new Set(accountKeys).size !== accountKeys.length) throw new Error('message: an account key appears twice.');
  if (header.numRequiredSignatures < 1 || header.numRequiredSignatures > nKeys) throw new Error('message: the header asks for more signatures than there are keys.');
  if (header.numReadonlySigned >= header.numRequiredSignatures) throw new Error('message: the fee payer must be a writable signer.');
  if (header.numReadonlyUnsigned > nKeys - header.numRequiredSignatures) throw new Error('message: header readonly count out of range.');
  const recentBlockhash = r.key();
  const nIx = r.shortVec();
  const instructions: CompiledInstruction[] = [];
  for (let i = 0; i < nIx; i++) {
    const programIdIndex = r.u8();
    const na = r.shortVec(); const accounts: number[] = [];
    for (let j = 0; j < na; j++) accounts.push(r.u8());
    const data = r.bytes(r.shortVec());
    instructions.push({ programIdIndex, accounts, data });
  }
  const addressTableLookups: AddressTableLookup[] = [];
  if (version === 0) {
    const nl = r.shortVec();
    for (let i = 0; i < nl; i++) {
      const table = r.key();
      const w: number[] = []; const nw = r.shortVec(); for (let j = 0; j < nw; j++) w.push(r.u8());
      const ro: number[] = []; const nr = r.shortVec(); for (let j = 0; j < nr; j++) ro.push(r.u8());
      addressTableLookups.push({ table, writable: w, readonly: ro });
    }
  }
  if (!r.done()) throw new Error('message: trailing bytes after the message.');
  // Indices may reach into looked-up addresses (v0); the caller refuses lookups, but bound them anyway.
  const total = nKeys + addressTableLookups.reduce((n, l) => n + l.writable.length + l.readonly.length, 0);
  for (const ix of instructions) {
    if (ix.programIdIndex >= nKeys) throw new Error('message: a program id must be a static account key.');
    if (ix.accounts.some((a) => a >= total)) throw new Error('message: an instruction names an account index out of range.');
  }
  return { version, header, accountKeys, recentBlockhash, instructions, addressTableLookups };
}

/** Encode a message (legacy, or v0 with optional lookups). */
export function encodeMessage(m: SolMessage): Uint8Array {
  const out: number[] = [];
  if (m.version === 0) out.push(0x80);
  out.push(m.header.numRequiredSignatures, m.header.numReadonlySigned, m.header.numReadonlyUnsigned);
  out.push(...encodeShortVec(m.accountKeys.length));
  for (const k of m.accountKeys) out.push(...pubkeyBytes(k));
  out.push(...pubkeyBytes(m.recentBlockhash));
  out.push(...encodeShortVec(m.instructions.length));
  for (const ix of m.instructions) {
    out.push(ix.programIdIndex, ...encodeShortVec(ix.accounts.length), ...ix.accounts, ...encodeShortVec(ix.data.length), ...ix.data);
  }
  if (m.version === 0) {
    out.push(...encodeShortVec(m.addressTableLookups.length));
    for (const l of m.addressTableLookups) out.push(...pubkeyBytes(l.table), ...encodeShortVec(l.writable.length), ...l.writable, ...encodeShortVec(l.readonly.length), ...l.readonly);
  }
  return new Uint8Array(out);
}

/** A wire transaction: shortvec × 64-byte signatures, then the message. */
export function parseWireTransaction(bytes: Uint8Array): { signatures: string[]; messageBytes: Uint8Array; message: SolMessage } {
  const r = new Reader(bytes);
  const n = r.shortVec();
  const signatures: string[] = [];
  for (let i = 0; i < n; i++) signatures.push(base58Encode(r.bytes(64)));
  const messageBytes = bytes.slice(r.o);
  return { signatures, messageBytes, message: parseMessage(messageBytes) };
}

/** Whether account index i is a signer / writable, per the header (static keys only). */
export function isSigner(m: SolMessage, i: number): boolean { return i < m.header.numRequiredSignatures; }
export function isWritable(m: SolMessage, i: number): boolean {
  const h = m.header; const n = m.accountKeys.length;
  if (i < h.numRequiredSignatures) return i < h.numRequiredSignatures - h.numReadonlySigned;
  return i < n - h.numReadonlyUnsigned;
}

// ── Instruction data helpers ─────────────────────────────────────────────────

export const u64le = (b: Uint8Array, o: number): bigint => {
  let v = 0n;
  for (let i = 7; i >= 0; i--) v = (v << 8n) | BigInt(b[o + i]);
  return v;
};
export const u32le = (b: Uint8Array, o: number): number => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
export const le64 = (v: bigint): number[] => { const o: number[] = []; let x = v; for (let i = 0; i < 8; i++) { o.push(Number(x & 0xffn)); x >>= 8n; } return o; };
export const le32 = (v: number): number[] => [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff];

/** Inner instructions in RPC JSON carry data as base58. */
export const dataFromBase58 = (s: string): Uint8Array => base58Decode(s);

// SPL Token instruction discriminators (first data byte; spl-token interface `TokenInstruction::unpack`).
export const TOKEN_IX = {
  InitializeMint: 0, InitializeAccount: 1, InitializeMultisig: 2, Transfer: 3, Approve: 4, Revoke: 5, SetAuthority: 6, MintTo: 7, Burn: 8,
  CloseAccount: 9, FreezeAccount: 10, ThawAccount: 11, TransferChecked: 12, ApproveChecked: 13, MintToChecked: 14, BurnChecked: 15,
} as const;
// ComputeBudgetInstruction (borsh enum tag): 0 unused, 1 RequestHeapFrame, 2 SetComputeUnitLimit(u32), 3 SetComputeUnitPrice(u64 micro-lamports), 4 SetLoadedAccountsDataSizeLimit.
export const CB_IX = { RequestHeapFrame: 1, SetComputeUnitLimit: 2, SetComputeUnitPrice: 3, SetLoadedAccountsDataSizeLimit: 4 } as const;
// SystemInstruction (bincode u32 tag): 4 = AdvanceNonceAccount.
export const SYSTEM_ADVANCE_NONCE = 4;
