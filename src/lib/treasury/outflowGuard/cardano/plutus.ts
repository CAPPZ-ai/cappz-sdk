/**
 * COPE node crystallized.
 * Node ID: v16-10-00-outflow-guard-cardano
 * Provenance: m/44'/144'/100'/principles/cope/v1#marketplace
 * governingPrinciple: m/44'/144'/100'/principles/cope/v1
 *
 * The off-chain side of the Cardano Level B vault (a Plutus V3 validator written in Aiken, in
 * packages/cappz-cardano-validators). Both sides implement one fixed schema:
 *
 *   parameters, in order: guard B, operators [B], per_spend I, recovery [B], recovery_threshold I,
 *     recovery_delay_ms I, destinations [PaymentCredential], limits [Limit], window_ms I, max_validity_ms I,
 *     state_policy B, state_name B
 *   PaymentCredential = Constr 0 [keyhash] | Constr 1 [scripthash]   (Aiken stdlib VerificationKey | Script)
 *   Limit = Constr 0 [policy B, name B, per_tx I, per_window I]       (lovelace: empty policy and empty name)
 *   StateDatum = Constr 0 [window_start I, spent [Constr 0 [policy B, name B, amount I]], recovery_requested_at Option<I>]
 *   Option: Some = Constr 0 [x], None = Constr 1 []
 *   Redeemers: Spend = Constr 0 [], RequestRecovery = Constr 1 [], Recover = Constr 2 []
 *
 * PlutusData CBOR (conway.cddl `plutus_data`, `constr`): constructor i is tag 121+i for 0–6, 1280+(i−7) for 7–127,
 * otherwise tag 102 [i, fields]; integers beyond 64 bits are bignums (tags 2/3); byte strings longer than 64 bytes
 * are written as indefinite strings of 64-byte chunks. Non-empty lists are written indefinite-length, as the
 * Haskell and Aiken serialisers do; the decoder accepts every valid form, and the guard compares datums by value
 * (the validator decodes the datum before comparing, so encoding is not part of the rule).
 *
 * Slot ↔ POSIX time uses one table per network (the Shelley-era origin: slot, time, 1-second slots), the same
 * constants every Cardano off-chain library uses; the ledger converts a validity interval to POSIX milliseconds the
 * same way before a Plutus script sees it.
 */
import { fromHex, toHex } from '../../../identity/canonical.ts';
import { cborDecode, cborEncode, type CborIn, type CborItem } from './cbor.ts';

export type PlutusData =
  | { constr: number; fields: PlutusData[] }
  | { map: Array<[PlutusData, PlutusData]> }
  | { list: PlutusData[] }
  | { int: bigint }
  | { bytes: Uint8Array };

const U64 = 0x10000000000000000n;

function bigBytes(n: bigint): Uint8Array {
  const out: number[] = [];
  while (n > 0n) { out.unshift(Number(n & 0xffn)); n >>= 8n; }
  return Uint8Array.from(out.length ? out : [0]);
}
const chunked = (b: Uint8Array): CborIn => {
  if (b.length <= 64) return b;
  const parts: Uint8Array[] = [];
  for (let i = 0; i < b.length; i += 64) parts.push(b.subarray(i, i + 64));
  return { indefBytes: parts };
};
const list = (xs: CborIn[]): CborIn => (xs.length ? { indef: xs } : []);

function toCborIn(d: PlutusData): CborIn {
  if ('constr' in d) {
    const f = list(d.fields.map(toCborIn));
    if (d.constr >= 0 && d.constr <= 6) return { tag: 121 + d.constr, value: f };
    if (d.constr >= 7 && d.constr <= 127) return { tag: 1280 + d.constr - 7, value: f };
    return { tag: 102, value: [d.constr, f] };
  }
  if ('map' in d) return { map: d.map.map(([k, v]) => [toCborIn(k), toCborIn(v)]) };
  if ('list' in d) return list(d.list.map(toCborIn));
  if ('int' in d) {
    if (d.int >= 0n) return d.int < U64 ? d.int : { tag: 2, value: chunked(bigBytes(d.int)) };
    return -1n - d.int < U64 ? d.int : { tag: 3, value: chunked(bigBytes(-1n - d.int)) };
  }
  return chunked(d.bytes);
}

export const plutusDataCbor = (d: PlutusData): Uint8Array => cborEncode(toCborIn(d));

export function plutusDataFromItem(it: CborItem): PlutusData {
  switch (it.kind) {
    case 'uint': case 'nint': return { int: it.value };
    case 'bytes': return { bytes: it.bytes };
    case 'array': return { list: it.items.map(plutusDataFromItem) };
    case 'map': return { map: it.entries.map(([k, v]) => [plutusDataFromItem(k), plutusDataFromItem(v)]) };
    case 'tag': {
      const t = it.tag;
      if (t === 2n || t === 3n) {
        if (it.item.kind !== 'bytes') throw new Error('plutus data: bignum without bytes');
        let n = 0n; for (const b of it.item.bytes) n = (n << 8n) | BigInt(b);
        return { int: t === 2n ? n : -1n - n };
      }
      const fieldsOf = (x: CborItem) => { if (x.kind !== 'array') throw new Error('plutus data: constructor fields must be a list'); return x.items.map(plutusDataFromItem); };
      if (t >= 121n && t <= 127n) return { constr: Number(t - 121n), fields: fieldsOf(it.item) };
      if (t >= 1280n && t <= 1400n) return { constr: Number(t - 1280n) + 7, fields: fieldsOf(it.item) };
      if (t === 102n) {
        const x = it.item;
        if (x.kind !== 'array' || x.items.length !== 2 || x.items[0].kind !== 'uint') throw new Error('plutus data: tag 102 needs [index, fields]');
        return { constr: Number(x.items[0].value), fields: fieldsOf(x.items[1]) };
      }
      throw new Error(`plutus data: unexpected tag ${t}`);
    }
    default: throw new Error(`plutus data: unexpected ${it.kind}`);
  }
}

export const plutusDataFromCbor = (b: Uint8Array): PlutusData => plutusDataFromItem(cborDecode(b));

export function plutusDataEqual(a: PlutusData, b: PlutusData): boolean {
  if ('constr' in a) return 'constr' in b && a.constr === b.constr && a.fields.length === b.fields.length && a.fields.every((f, i) => plutusDataEqual(f, b.fields[i]));
  if ('map' in a) return 'map' in b && a.map.length === b.map.length && a.map.every(([k, v], i) => plutusDataEqual(k, b.map[i][0]) && plutusDataEqual(v, b.map[i][1]));
  if ('list' in a) return 'list' in b && a.list.length === b.list.length && a.list.every((x, i) => plutusDataEqual(x, b.list[i]));
  if ('int' in a) return 'int' in b && a.int === b.int;
  return 'bytes' in b && toHex(a.bytes) === toHex(b.bytes);
}

// ── Typed helpers ────────────────────────────────────────────────────────────

const C = (constr: number, fields: PlutusData[]): PlutusData => ({ constr, fields });
const I = (n: bigint | number | string): PlutusData => ({ int: BigInt(n) });
const B = (hex: string): PlutusData => ({ bytes: fromHex(hex) });
const L = (xs: PlutusData[]): PlutusData => ({ list: xs });

function asConstr(d: PlutusData, what: string, n?: number): { constr: number; fields: PlutusData[] } {
  if (!('constr' in d)) throw new Error(`${what}: expected a constructor`);
  if (n !== undefined && d.constr !== n) throw new Error(`${what}: expected constructor ${n}`);
  return d;
}
const asInt = (d: PlutusData, what: string): bigint => { if (!('int' in d)) throw new Error(`${what}: expected an integer`); return d.int; };
const asBytes = (d: PlutusData, what: string): string => { if (!('bytes' in d)) throw new Error(`${what}: expected bytes`); return toHex(d.bytes); };
const asList = (d: PlutusData, what: string): PlutusData[] => { if (!('list' in d)) throw new Error(`${what}: expected a list`); return d.list; };

/** `native` for lovelace (empty policy and name), otherwise `<policyHex>.<assetNameHex>`. */
export const assetKeyOf = (policy: string, name: string): string => (policy === '' && name === '' ? 'native' : `${policy}.${name}`);
export function assetParts(key: string): { policy: string; name: string } {
  if (key === 'native') return { policy: '', name: '' };
  const [policy, name = ''] = key.split('.');
  return { policy, name };
}

export interface StateEntry { policy: string; name: string; amount: bigint }
export interface StateDatum { windowStart: bigint; spent: StateEntry[]; recoveryRequestedAt: bigint | null }

export const stateDatumToData = (s: StateDatum): PlutusData => C(0, [
  I(s.windowStart),
  L(s.spent.map((e) => C(0, [B(e.policy), B(e.name), I(e.amount)]))),
  s.recoveryRequestedAt === null ? C(1, []) : C(0, [I(s.recoveryRequestedAt)]),
]);

export function stateDatumFromData(d: PlutusData): StateDatum {
  const c = asConstr(d, 'StateDatum', 0);
  if (c.fields.length !== 3) throw new Error('StateDatum: three fields');
  const spent = asList(c.fields[1], 'StateDatum.spent').map((e) => {
    const x = asConstr(e, 'spent entry', 0);
    if (x.fields.length !== 3) throw new Error('spent entry: three fields');
    return { policy: asBytes(x.fields[0], 'policy'), name: asBytes(x.fields[1], 'name'), amount: asInt(x.fields[2], 'amount') };
  });
  const o = asConstr(c.fields[2], 'recovery_requested_at');
  let rec: bigint | null;
  if (o.constr === 1 && o.fields.length === 0) rec = null;
  else if (o.constr === 0 && o.fields.length === 1) rec = asInt(o.fields[0], 'recovery_requested_at');
  else throw new Error('recovery_requested_at: Some [x] or None []');
  return { windowStart: asInt(c.fields[0], 'window_start'), spent, recoveryRequestedAt: rec };
}

export interface ValidatorLimit { policy: string; name: string; perTx: string; perWindow: string }
export interface ValidatorDestination { kind: 'key' | 'script'; hash: string }

/** The validator's parameters as JSON (leg.setup.params), in schema order when encoded. */
export interface CardanoValidatorParams {
  guard: string;
  operators: string[];
  perSpend: number;
  recovery: string[];
  recoveryThreshold: number;
  recoveryDelayMs: number;
  destinations: ValidatorDestination[];
  limits: ValidatorLimit[];
  windowMs: number;
  maxValidityMs: number;
  statePolicy: string;
  stateName: string;
}

const KEYHASH = /^[0-9a-f]{56}$/;
const HEX = /^(?:[0-9a-f]{2})*$/;
const DIGITS = /^\d+$/;

/** Why declared parameters cannot be used, or null. */
export function paramsProblem(p: Partial<CardanoValidatorParams> | undefined): string | null {
  if (!p || typeof p !== 'object') return 'setup.params: the validator parameters are required.';
  if (typeof p.guard !== 'string' || !KEYHASH.test(p.guard)) return 'params.guard: the guard key hash (28 bytes, hex).';
  if (!Array.isArray(p.operators) || p.operators.length < 1 || p.operators.length > 10 || p.operators.some((k) => !KEYHASH.test(String(k)))) return 'params.operators: 1 to 10 key hashes.';
  if (!Number.isInteger(p.perSpend) || p.perSpend! < 1 || p.perSpend! > p.operators.length) return `params.perSpend: 1 to ${p.operators.length}.`;
  if (!Array.isArray(p.recovery) || p.recovery.length < 2 || p.recovery.length > 10 || p.recovery.some((k) => !KEYHASH.test(String(k)))) return 'params.recovery: 2 to 10 key hashes.';
  if (!Number.isInteger(p.recoveryThreshold) || p.recoveryThreshold! < 2 || p.recoveryThreshold! > p.recovery.length) return `params.recoveryThreshold: 2 to ${p.recovery.length}.`;
  if (!Number.isSafeInteger(p.recoveryDelayMs) || p.recoveryDelayMs! < 0) return 'params.recoveryDelayMs: milliseconds.';
  if (!Array.isArray(p.destinations) || p.destinations.some((d) => !d || (d.kind !== 'key' && d.kind !== 'script') || !KEYHASH.test(String(d.hash)))) return 'params.destinations: { kind: key|script, hash } payment credentials.';
  if (!Array.isArray(p.limits) || p.limits.some((l) => !l || !HEX.test(String(l.policy)) || !HEX.test(String(l.name)) || !DIGITS.test(String(l.perTx)) || !DIGITS.test(String(l.perWindow)))) return 'params.limits: { policy, name, perTx, perWindow } (hex, hex, integers).';
  if (!Number.isSafeInteger(p.windowMs) || p.windowMs! <= 0) return 'params.windowMs: positive milliseconds.';
  if (!Number.isSafeInteger(p.maxValidityMs) || p.maxValidityMs! <= 0) return 'params.maxValidityMs: positive milliseconds.';
  if (typeof p.statePolicy !== 'string' || !KEYHASH.test(p.statePolicy) || typeof p.stateName !== 'string' || !HEX.test(p.stateName) || p.stateName.length > 64) return 'params.statePolicy / stateName: the thread token (policy id, asset name hex).';
  return null;
}

/** The twelve parameters as PlutusData, in the validator's order (each is applied with `aiken blueprint apply`). */
export function paramsToData(p: CardanoValidatorParams): PlutusData[] {
  return [
    B(p.guard),
    L(p.operators.map(B)),
    I(p.perSpend),
    L(p.recovery.map(B)),
    I(p.recoveryThreshold),
    I(p.recoveryDelayMs),
    L(p.destinations.map((d) => C(d.kind === 'key' ? 0 : 1, [B(d.hash)]))),
    L(p.limits.map((l) => C(0, [B(l.policy), B(l.name), I(l.perTx), I(l.perWindow)]))),
    I(p.windowMs),
    I(p.maxValidityMs),
    B(p.statePolicy),
    B(p.stateName),
  ];
}

/** CBOR hex of each parameter, ready for `aiken blueprint apply`. */
export const paramsCborHex = (p: CardanoValidatorParams): string[] => paramsToData(p).map((d) => toHex(plutusDataCbor(d)));

export function paramsFromData(ds: PlutusData[]): CardanoValidatorParams {
  if (ds.length !== 12) throw new Error('params: twelve parameters');
  const n = (d: PlutusData, w: string) => { const v = asInt(d, w); if (v > BigInt(Number.MAX_SAFE_INTEGER) || v < 0n) throw new Error(`${w}: out of range`); return Number(v); };
  return {
    guard: asBytes(ds[0], 'guard'),
    operators: asList(ds[1], 'operators').map((d) => asBytes(d, 'operator')),
    perSpend: n(ds[2], 'per_spend'),
    recovery: asList(ds[3], 'recovery').map((d) => asBytes(d, 'recovery')),
    recoveryThreshold: n(ds[4], 'recovery_threshold'),
    recoveryDelayMs: n(ds[5], 'recovery_delay_ms'),
    destinations: asList(ds[6], 'destinations').map((d) => { const c = asConstr(d, 'destination'); if (c.constr > 1 || c.fields.length !== 1) throw new Error('destination: Constr 0|1 [hash]'); return { kind: c.constr === 0 ? 'key' as const : 'script' as const, hash: asBytes(c.fields[0], 'destination hash') }; }),
    limits: asList(ds[7], 'limits').map((d) => { const c = asConstr(d, 'limit', 0); if (c.fields.length !== 4) throw new Error('limit: four fields'); return { policy: asBytes(c.fields[0], 'policy'), name: asBytes(c.fields[1], 'name'), perTx: asInt(c.fields[2], 'per_tx').toString(), perWindow: asInt(c.fields[3], 'per_window').toString() }; }),
    windowMs: n(ds[8], 'window_ms'),
    maxValidityMs: n(ds[9], 'max_validity_ms'),
    statePolicy: asBytes(ds[10], 'state_policy'),
    stateName: asBytes(ds[11], 'state_name'),
  };
}

// ── Window arithmetic (mirrors the validator) ────────────────────────────────

/**
 * The state datum a routine Spend must leave behind. The window resets when the transaction's validity lower bound
 * is at or past window_start + window_ms: the new window starts at the lower bound and counts only this outflow;
 * otherwise this outflow adds to the window's totals. `outflowsByAsset` is value from script inputs minus value back
 * to the script, per asset key, thread token excluded; a net of zero or less adds nothing. The result lists one
 * entry per declared limit, in limit order (the canonical form this side writes); a pending recovery request is
 * carried unchanged, because a routine spend neither starts nor cancels recovery.
 */
export function nextStateDatum(prev: StateDatum, outflowsByAsset: Map<string, bigint>, lowerBoundMs: bigint, params: Pick<CardanoValidatorParams, 'windowMs' | 'limits'>): StateDatum {
  const reset = lowerBoundMs >= prev.windowStart + BigInt(params.windowMs);
  const base = new Map<string, bigint>();
  if (!reset) for (const e of prev.spent) { const k = assetKeyOf(e.policy, e.name); base.set(k, (base.get(k) ?? 0n) + e.amount); }
  return {
    windowStart: reset ? lowerBoundMs : prev.windowStart,
    spent: params.limits.map((l) => {
      const k = assetKeyOf(l.policy, l.name);
      const add = outflowsByAsset.get(k) ?? 0n;
      return { policy: l.policy, name: l.name, amount: (base.get(k) ?? 0n) + (add > 0n ? add : 0n) };
    }),
    recoveryRequestedAt: prev.recoveryRequestedAt,
  };
}

/**
 * Whether two state datums mean the same window: same start, same pending recovery, same total per asset (an
 * absent entry is zero; an asset listed twice is refused as ambiguous). For reports only: the guard itself
 * requires the exact canonical datum (plutusDataEqual), because the validator does.
 */
export function stateDatumEquivalent(a: StateDatum, b: StateDatum): boolean {
  if (a.windowStart !== b.windowStart || a.recoveryRequestedAt !== b.recoveryRequestedAt) return false;
  const totals = (s: StateDatum) => {
    const m = new Map<string, bigint>();
    for (const e of s.spent) { const k = assetKeyOf(e.policy, e.name); if (m.has(k)) return null; if (e.amount !== 0n) m.set(k, e.amount); }
    return m;
  };
  const x = totals(a); const y = totals(b);
  if (!x || !y || x.size !== y.size) return false;
  for (const [k, v] of x) if (y.get(k) !== v) return false;
  return true;
}

// ── Slot ↔ time ──────────────────────────────────────────────────────────────

/** Shelley-era origin per network: slot `zeroSlot` began at `zeroTime` (POSIX ms); slots last `slotLength` ms. */
export const CARDANO_SLOT_CONFIG: Readonly<Record<string, { zeroTime: number; zeroSlot: number; slotLength: number }>> = {
  'cardano/mainnet': { zeroTime: 1_596_059_091_000, zeroSlot: 4_492_800, slotLength: 1000 },
  'cardano/preprod': { zeroTime: 1_655_769_600_000, zeroSlot: 86_400, slotLength: 1000 },
  'cardano/preview': { zeroTime: 1_666_656_000_000, zeroSlot: 0, slotLength: 1000 },
};

export function slotToPosixMs(ledgerId: string, slot: number | bigint): bigint {
  const c = CARDANO_SLOT_CONFIG[ledgerId];
  if (!c) throw new Error(`No slot configuration for ${ledgerId}.`);
  return BigInt(c.zeroTime) + (BigInt(slot) - BigInt(c.zeroSlot)) * BigInt(c.slotLength);
}
