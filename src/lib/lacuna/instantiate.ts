/**
 * COPE node crystallized. Node ID: v16-06-00-lacuna-instantiate.
 * Provenance: m/44'/144'/100'/principles/cope/v1
 *
 * Instantiates lacuna (github.com/fastflair/lacuna, crate lacuna-wasm) from bytes the host obtained, after checking
 * them against the SHA-256 the host trusts (the app's provenance manifest, or the marketplace discovery document for
 * the cappz-market tool). A mismatch refuses to run rather than trusting unverified bytes. Runs in browsers and Node.
 */
import type { DecodedValue, Lacuna, LacunaVoid } from './types';

interface Exports { memory: WebAssembly.Memory; lacuna_alloc(len: number): number; lacuna_free(ptr: number, len: number): void; lacuna_call(ptr: number, len: number): number }

async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as BufferSource);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

export async function instantiateLacuna(bytes: Uint8Array, expectedSha256: string): Promise<Lacuna> {
  if (!/^[0-9a-f]{64}$/.test(expectedSha256)) throw new Error('lacuna-wasm: no trusted SHA-256 to check the module against.');
  const actual = await sha256(bytes);
  if (actual !== expectedSha256) throw new Error(`lacuna-wasm integrity check failed: expected ${expectedSha256.slice(0, 12)}…, got ${actual.slice(0, 12)}…`);
  const { instance } = (await WebAssembly.instantiate(bytes as BufferSource, {})) as unknown as WebAssembly.WebAssemblyInstantiatedSource;
  const e = instance.exports as unknown as Exports;
  const enc = new TextEncoder(); const dec = new TextDecoder();
  const call = <T,>(request: Record<string, unknown>): T => {
    const body = enc.encode(JSON.stringify(request));
    const ptr = e.lacuna_alloc(body.length);
    new Uint8Array(e.memory.buffer, ptr, body.length).set(body);
    const out = e.lacuna_call(ptr, body.length);
    e.lacuna_free(ptr, body.length);
    const len = new DataView(e.memory.buffer).getUint32(out, true);
    const text = dec.decode(new Uint8Array(e.memory.buffer, out + 4, len).slice());
    e.lacuna_free(out, len + 4);
    const res = JSON.parse(text) as { ok: boolean; result?: T; error?: string };
    if (!res.ok) throw new Error(`lacuna: ${res.error}`);
    return res.result as T;
  };
  const version = call<{ lacuna_wasm: string }>({ op: 'version' }).lacuna_wasm;
  return {
    version, sha256: actual, call,
    findVoids: (schema, entities, config) => call<LacunaVoid[]>({ op: 'find_voids', schema, entities, config }),
    encode: (axes, values) => call<number[]>({ op: 'encode_numeric', axes, values }),
    decode: (axes, vector) => call<DecodedValue[]>({ op: 'decode_numeric', axes, vector }),
    embed: (texts) => call<number[][]>({ op: 'embed', texts }),
  };
}
