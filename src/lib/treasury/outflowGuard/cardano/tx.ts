/**
 * COPE node crystallized.
 * Node ID: v16-10-00-outflow-guard-cardano
 * Provenance: m/44'/144'/100'/principles/cope/v1#marketplace
 * governingPrinciple: m/44'/144'/100'/principles/cope/v1
 *
 * Decoding a Conway transaction body into what the guard judges. Keys per conway.cddl `transaction_body`:
 * 0 inputs, 1 outputs, 2 fee, 3 ttl, 4 certificates, 5 withdrawals, 7 auxiliary data hash, 8 validity start,
 * 9 mint, 11 script data hash, 13 collateral, 14 required signers, 15 network id, 16 collateral return,
 * 17 total collateral, 18 reference inputs, 19 voting procedures, 20 proposal procedures, 21 treasury, 22 donation
 * (6, protocol updates, existed before Conway). Outputs come in the legacy array form [address, value, ?datum_hash]
 * or the post-Alonzo map form {0 address, 1 value, ?2 datum_option, ?3 script_ref}; a value is a coin or
 * [coin, {policy => {name => quantity}}].
 *
 * The txid is blake2b-256 of the body's bytes exactly as they appear in the input; nothing is re-encoded.
 * Anything that is not the shape the CDDL allows throws, and the adapter turns that into a refusal.
 */
import { toHex, fromHex } from '../../../identity/canonical.ts';
import { addressText, blake2b256 } from './address.ts';
import { cborDecode, cborSpan, untagSet, type CborItem } from './cbor.ts';

export interface DecodedOutput {
  address: string;
  addressBytes: Uint8Array;
  lovelace: bigint;
  /** `<policyHex>.<assetNameHex>` → quantity. */
  assets: Map<string, bigint>;
  datum: null | { kind: 'hash'; hash: string } | { kind: 'inline'; cbor: Uint8Array };
  scriptRef: boolean;
}

export interface DecodedBody {
  txid: string;
  bodyBytes: Uint8Array;
  /** Body keys present, in order. */
  keys: number[];
  inputs: string[];
  outputs: DecodedOutput[];
  fee: bigint;
  ttl: number | null;
  validityStart: number | null;
  collateral: string[];
  requiredSigners: string[];
  networkId: number | null;
  collateralReturn: DecodedOutput | null;
}

export interface DecodedTx { body: DecodedBody; isValid: boolean | null }

const fail = (m: string): never => { throw new Error(m); };
const uint = (it: CborItem, what: string): bigint => (it.kind === 'uint' ? it.value : fail(`${what}: expected an unsigned integer`));
const bytesOf = (it: CborItem, what: string, size?: number): Uint8Array => {
  if (it.kind !== 'bytes') return fail(`${what}: expected bytes`);
  if (size !== undefined && it.bytes.length !== size) return fail(`${what}: expected ${size} bytes`);
  return it.bytes;
};
const arrayOf = (it: CborItem, what: string): CborItem[] => (it.kind === 'array' ? it.items : fail(`${what}: expected an array`));
const slotOf = (it: CborItem, what: string): number => { const v = uint(it, what); if (v > BigInt(Number.MAX_SAFE_INTEGER)) fail(`${what}: slot out of range`); return Number(v); };

function inputsOf(it: CborItem, what: string): string[] {
  const out = arrayOf(untagSet(it), what).map((i) => {
    const x = arrayOf(i, what);
    if (x.length !== 2) fail(`${what}: an input is [txid, index]`);
    return `${toHex(bytesOf(x[0], `${what} txid`, 32))}#${uint(x[1], `${what} index`)}`;
  });
  if (new Set(out).size !== out.length) fail(`${what}: an input appears twice`);
  return out;
}

function valueOf(it: CborItem): { lovelace: bigint; assets: Map<string, bigint> } {
  if (it.kind === 'uint') return { lovelace: it.value, assets: new Map() };
  const x = arrayOf(it, 'value');
  if (x.length !== 2) fail('value: [coin, multiasset]');
  const assets = new Map<string, bigint>();
  if (x[1].kind !== 'map') fail('value: multiasset must be a map');
  for (const [p, names] of (x[1] as Extract<CborItem, { kind: 'map' }>).entries) {
    const policy = toHex(bytesOf(p, 'policy id', 28));
    if (names.kind !== 'map') fail('value: assets of a policy must be a map');
    for (const [n, q] of (names as Extract<CborItem, { kind: 'map' }>).entries) {
      const name = bytesOf(n, 'asset name');
      if (name.length > 32) fail('asset name: at most 32 bytes');
      const key = `${policy}.${toHex(name)}`;
      if (assets.has(key)) fail(`value: ${key} appears twice`);
      assets.set(key, uint(q, 'asset quantity'));
    }
  }
  return { lovelace: uint(x[0], 'coin'), assets };
}

export function decodeOutput(it: CborItem): DecodedOutput {
  let addr: CborItem; let val: CborItem; let datum: DecodedOutput['datum'] = null; let scriptRef = false;
  if (it.kind === 'array') {
    if (it.items.length < 2 || it.items.length > 3) fail('output: [address, value, ?datum_hash]');
    [addr, val] = it.items;
    if (it.items[2]) datum = { kind: 'hash', hash: toHex(bytesOf(it.items[2], 'datum hash', 32)) };
  } else if (it.kind === 'map') {
    const m = new Map<number, CborItem>();
    for (const [k, v] of it.entries) {
      const key = Number(uint(k, 'output key'));
      if (m.has(key)) fail('output: a key appears twice');
      if (key > 3) fail(`output: unknown key ${key}`);
      m.set(key, v);
    }
    if (!m.has(0) || !m.has(1)) fail('output: address and value are required');
    addr = m.get(0)!; val = m.get(1)!;
    const d = m.get(2);
    if (d) {
      const x = arrayOf(d, 'datum option');
      if (x.length !== 2) fail('datum option: [0, hash] or [1, data]');
      const k = uint(x[0], 'datum option');
      if (k === 0n) datum = { kind: 'hash', hash: toHex(bytesOf(x[1], 'datum hash', 32)) };
      else if (k === 1n) {
        if (x[1].kind !== 'tag' || x[1].tag !== 24n) fail('inline datum: #6.24(bytes)');
        datum = { kind: 'inline', cbor: bytesOf((x[1] as Extract<CborItem, { kind: 'tag' }>).item, 'inline datum') };
      } else fail('datum option: unknown kind');
    }
    scriptRef = m.has(3);
  } else return fail('output: expected an array or a map');
  const addressBytes = bytesOf(addr, 'address');
  if (!addressBytes.length) fail('address: empty');
  const v = valueOf(val);
  return { address: addressText(addressBytes), addressBytes, lovelace: v.lovelace, assets: v.assets, datum, scriptRef };
}

/** Decode a body from its own bytes (the item spans `bytes` exactly). */
export function decodeBody(bytes: Uint8Array, item: CborItem = cborDecode(bytes)): DecodedBody {
  if (item.kind !== 'map') fail('transaction body: expected a map');
  const m = new Map<number, CborItem>();
  const keys: number[] = [];
  for (const [k, v] of (item as Extract<CborItem, { kind: 'map' }>).entries) {
    const key = Number(uint(k, 'body key'));
    if (m.has(key)) fail(`transaction body: key ${key} appears twice`);
    m.set(key, v); keys.push(key);
  }
  for (const k of [0, 1, 2]) if (!m.has(k)) fail(`transaction body: key ${k} is required`);
  const signers = m.get(14);
  const bodyBytes = cborSpan(bytes, item);
  return {
    txid: toHex(blake2b256(bodyBytes)),
    bodyBytes,
    keys,
    inputs: inputsOf(m.get(0)!, 'inputs'),
    outputs: arrayOf(m.get(1)!, 'outputs').map(decodeOutput),
    fee: uint(m.get(2)!, 'fee'),
    ttl: m.has(3) ? slotOf(m.get(3)!, 'ttl') : null,
    validityStart: m.has(8) ? slotOf(m.get(8)!, 'validity start') : null,
    collateral: m.has(13) ? inputsOf(m.get(13)!, 'collateral') : [],
    requiredSigners: signers ? arrayOf(untagSet(signers), 'required signers').map((s) => toHex(bytesOf(s, 'required signer', 28))) : [],
    networkId: m.has(15) ? Number(uint(m.get(15)!, 'network id')) : null,
    collateralReturn: m.has(16) ? decodeOutput(m.get(16)!) : null,
  };
}

/**
 * Decode `{ tx: hex }` (a full transaction [body, witness_set, isValid, auxiliary_data]) or `{ body: hex }`.
 * The body bytes are the span of the body item inside what was given.
 */
export function decodeUnsigned(unsigned: unknown): DecodedTx {
  const u = unsigned as { tx?: unknown; body?: unknown } | null;
  const hex = typeof u?.tx === 'string' ? u.tx : typeof u?.body === 'string' ? u.body : fail('unsigned: { tx: hex } or { body: hex }');
  if (!/^(?:[0-9a-fA-F]{2})+$/.test(hex)) fail('unsigned: not hex');
  const bytes = fromHex(hex.toLowerCase());
  const top = cborDecode(bytes);
  if (typeof u?.tx === 'string') {
    const parts = arrayOf(top, 'transaction');
    if (parts.length !== 4) fail('transaction: [body, witness_set, isValid, auxiliary_data]');
    const flag = parts[2];
    if (flag.kind !== 'simple' || (flag.value !== 20 && flag.value !== 21)) fail('transaction: isValid must be a boolean');
    return { body: decodeBody(bytes, parts[0]), isValid: (flag as { value: number }).value === 21 };
  }
  return { body: decodeBody(bytes, top), isValid: null };
}
