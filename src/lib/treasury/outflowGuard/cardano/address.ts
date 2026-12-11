/**
 * COPE node crystallized.
 * Node ID: v16-10-00-outflow-guard-cardano
 * Provenance: m/44'/144'/100'/principles/cope/v1#marketplace
 * governingPrinciple: m/44'/144'/100'/principles/cope/v1
 *
 * Cardano addresses, hashes and the Level A native-script vault.
 *
 * - Addresses (CIP-19): one header byte (type in bits 7–4, network id in bits 3–0: 0 test, 1 main) and a payload.
 *   Shelley types 0–7 carry a 28-byte payment credential (odd types = script hash) and a stake part (types 0–3:
 *   28 bytes, 4–5: a pointer, 6–7: none). Bech32 as in BIP-173 but WITHOUT the 90-character limit (CIP-19), hrp
 *   `addr` on mainnet and `addr_test` on test networks (CIP-5).
 * - Script hash = blake2b-224(language tag || script bytes): tag 0x00 + native script CBOR, 0x03 + the Plutus V3
 *   script (the CBOR bytestring holding the flat program, Aiken's `compiledCode`) — conway.cddl `script_hash`.
 * - Native scripts (conway.cddl `native_script`): [0, keyhash] sig, [1, [..]] all, [2, [..]] any,
 *   [3, n, [..]] at least n, [4, slot] invalid before, [5, slot] invalid hereafter. Definite-length arrays at every
 *   size, as the ledger and cardano-api encode them (a different encoding is a different hash).
 *
 * The Level A vault: any [ all [ sig(guard), atLeast k [ sig(op…) ] ], atLeast t [ sig(rec…) ] ]. Native scripts
 * only know absolute slots, so recovery has no relative delay here; a delay needs Level B.
 */
import { blake2b } from '@noble/hashes/blake2.js';
import { fromHex, toHex } from '../../../identity/canonical.ts';
import { cborEncode, concat, type CborIn } from './cbor.ts';

export const blake2b224 = (b: Uint8Array): Uint8Array => blake2b(b, { dkLen: 28 });
export const blake2b256 = (b: Uint8Array): Uint8Array => blake2b(b, { dkLen: 32 });

// ── Bech32 (BIP-173, no length limit) ────────────────────────────────────────

const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];

function polymod(values: number[]): number {
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= GEN[i];
  }
  return chk >>> 0;
}
const hrpExpand = (hrp: string) => [...[...hrp].map((c) => c.charCodeAt(0) >> 5), 0, ...[...hrp].map((c) => c.charCodeAt(0) & 31)];

function convertBits(data: ArrayLike<number>, from: number, to: number, pad: boolean): number[] {
  let acc = 0; let bits = 0; const out: number[] = []; const maxv = (1 << to) - 1;
  for (let i = 0; i < data.length; i++) {
    const v = data[i];
    if (v < 0 || v >> from) throw new Error('bech32: bad value');
    acc = (acc << from) | v; bits += from;
    while (bits >= to) { bits -= to; out.push((acc >> bits) & maxv); }
  }
  if (pad) { if (bits) out.push((acc << (to - bits)) & maxv); }
  else if (bits >= from || ((acc << (to - bits)) & maxv)) throw new Error('bech32: bad padding');
  return out;
}

export function bech32Encode(hrp: string, bytes: Uint8Array): string {
  const data = convertBits(bytes, 8, 5, true);
  const pm = polymod([...hrpExpand(hrp), ...data, 0, 0, 0, 0, 0, 0]) ^ 1;
  const checksum = [0, 1, 2, 3, 4, 5].map((i) => (pm >> (5 * (5 - i))) & 31);
  return `${hrp}1${[...data, ...checksum].map((d) => CHARSET[d]).join('')}`;
}

export function bech32Decode(s: string): { hrp: string; bytes: Uint8Array } {
  if (s !== s.toLowerCase() && s !== s.toUpperCase()) throw new Error('bech32: mixed case');
  const str = s.toLowerCase();
  const pos = str.lastIndexOf('1');
  if (pos < 1 || pos + 7 > str.length) throw new Error('bech32: no separator or checksum');
  const hrp = str.slice(0, pos);
  for (const c of hrp) if (c.charCodeAt(0) < 33 || c.charCodeAt(0) > 126) throw new Error('bech32: bad hrp');
  const data: number[] = [];
  for (const c of str.slice(pos + 1)) { const d = CHARSET.indexOf(c); if (d < 0) throw new Error('bech32: bad character'); data.push(d); }
  if (polymod([...hrpExpand(hrp), ...data]) !== 1) throw new Error('bech32: bad checksum');
  return { hrp, bytes: Uint8Array.from(convertBits(data.slice(0, -6), 5, 8, false)) };
}

// ── Addresses ────────────────────────────────────────────────────────────────

export const addressHrp = (networkId: number): string => (networkId === 1 ? 'addr' : 'addr_test');

export interface ShelleyAddress {
  type: number;
  networkId: number;
  /** The payment credential: a key hash or (scriptPayment) a script hash, hex. */
  payment: string;
  scriptPayment: boolean;
  bytes: Uint8Array;
}

/** Parse raw Shelley address bytes (types 0–7); null for Byron, reward or malformed addresses. */
export function shelleyFromBytes(b: Uint8Array): ShelleyAddress | null {
  if (b.length < 29) return null;
  const type = b[0] >> 4; const networkId = b[0] & 15;
  if (type > 7) return null;
  if (type <= 3 && b.length !== 57) return null;
  if (type >= 6 && b.length !== 29) return null;
  if ((type === 4 || type === 5) && !pointerOk(b.subarray(29))) return null;
  return { type, networkId, payment: toHex(b.subarray(1, 29)), scriptPayment: (type & 1) === 1, bytes: b };
}

/** A pointer is three variable-length naturals (7 bits per byte, high bit = more) and nothing else. */
function pointerOk(p: Uint8Array): boolean {
  let i = 0;
  for (let n = 0; n < 3; n++) { let more = true; let len = 0; while (more) { if (i >= p.length || ++len > 10) return false; more = (p[i++] & 0x80) !== 0; } }
  return i === p.length;
}

/** Parse a bech32 Shelley address for a network; null when it is not one. */
export function parseAddress(addr: string, networkId: number): ShelleyAddress | null {
  try {
    const { hrp, bytes } = bech32Decode(addr);
    if (hrp !== addressHrp(networkId)) return null;
    const a = shelleyFromBytes(bytes);
    return a && a.networkId === networkId ? a : null;
  } catch { return null; }
}

/** How an output's address bytes are shown and compared: bech32 for Shelley, otherwise a typed hex form (never allowlisted). */
export function addressText(b: Uint8Array): string {
  const a = shelleyFromBytes(b);
  if (a) return bech32Encode(addressHrp(a.networkId === 1 ? 1 : 0), b);
  return (b[0] >> 4) === 8 ? `byron:${toHex(b)}` : `unknown-address:${toHex(b)}`;
}

/** Enterprise address (no stake part) of a script hash: header 0x70 | network id (CIP-19 type 7). */
export function enterpriseScriptAddress(scriptHashHex: string, networkId: number): string {
  return bech32Encode(addressHrp(networkId), concat([Uint8Array.of(0x70 | networkId), fromHex(scriptHashHex)]));
}

// ── Native scripts ───────────────────────────────────────────────────────────

export type NativeScript =
  | { sig: string }
  | { all: NativeScript[] }
  | { any: NativeScript[] }
  | { atLeast: number; of: NativeScript[] }
  | { after: number }
  | { before: number };

export function nativeScriptCbor(s: NativeScript): Uint8Array {
  const enc = (x: NativeScript): CborIn => {
    if ('sig' in x) return [0, fromHex(x.sig)];
    if ('all' in x) return [1, x.all.map(enc)];
    if ('any' in x) return [2, x.any.map(enc)];
    if ('atLeast' in x) return [3, x.atLeast, x.of.map(enc)];
    if ('after' in x) return [4, x.after];
    return [5, x.before];
  };
  return cborEncode(enc(s));
}

export const nativeScriptHash = (cbor: Uint8Array): string => toHex(blake2b224(concat([Uint8Array.of(0x00), cbor])));
export const plutusV3ScriptHash = (compiledCode: Uint8Array): string => toHex(blake2b224(concat([Uint8Array.of(0x03), compiledCode])));

export interface CardanoLevelASetup { level: 'A'; operators: string[]; perSpend: number; recovery: string[]; recoveryThreshold: number }

const KEYHASH = /^[0-9a-f]{56}$/;

/** Why a Level A setup cannot be used, or null. */
export function levelAProblem(s: Partial<CardanoLevelASetup>): string | null {
  if (!Array.isArray(s.operators) || s.operators.length < 1 || s.operators.length > 10 || s.operators.some((k) => typeof k !== 'string' || !KEYHASH.test(k))) return 'setup.operators: 1 to 10 key hashes (28 bytes, lowercase hex).';
  if (!Number.isInteger(s.perSpend) || s.perSpend! < 1 || s.perSpend! > s.operators.length) return `setup.perSpend: 1 to ${s.operators.length}.`;
  if (!Array.isArray(s.recovery) || s.recovery.length < 2 || s.recovery.length > 10 || s.recovery.some((k) => typeof k !== 'string' || !KEYHASH.test(k))) return 'setup.recovery: 2 to 10 key hashes (28 bytes, lowercase hex).';
  if (!Number.isInteger(s.recoveryThreshold) || s.recoveryThreshold! < 2 || s.recoveryThreshold! > s.recovery.length) return `setup.recoveryThreshold: 2 to ${s.recovery.length}.`;
  const all = [...s.operators, ...s.recovery];
  if (new Set(all).size !== all.length) return 'setup: a key hash appears twice among operators and recovery keys.';
  return null;
}

/** The Level A script: routine = guard + k operators; recovery = t recovery keys. */
export function cardanoNativeScript(setup: CardanoLevelASetup, guardKeyHash: string): NativeScript {
  return {
    any: [
      { all: [{ sig: guardKeyHash }, { atLeast: setup.perSpend, of: setup.operators.map((sig) => ({ sig })) }] },
      { atLeast: setup.recoveryThreshold, of: setup.recovery.map((sig) => ({ sig })) },
    ],
  };
}

/** The Level A vault for a leg: its enterprise script address, script hash and script CBOR (hex). */
export function cardanoNativeVault(setup: CardanoLevelASetup, guardKeyHash: string, ledger: { networkId?: number }): { address: string; scriptHash: string; scriptCbor: string } {
  const p = levelAProblem(setup); if (p) throw new Error(p);
  if (!KEYHASH.test(guardKeyHash)) throw new Error('guard key hash: 28 bytes, lowercase hex.');
  if (ledger.networkId !== 0 && ledger.networkId !== 1) throw new Error('A Cardano ledger has network id 0 or 1.');
  const cbor = nativeScriptCbor(cardanoNativeScript(setup, guardKeyHash));
  const scriptHash = nativeScriptHash(cbor);
  return { address: enterpriseScriptAddress(scriptHash, ledger.networkId), scriptHash, scriptCbor: toHex(cbor) };
}
