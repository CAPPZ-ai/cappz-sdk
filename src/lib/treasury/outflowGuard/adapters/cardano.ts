/**
 * COPE node crystallized.
 * Node ID: v16-10-00-outflow-guard-cardano
 * Provenance: m/44'/144'/100'/principles/cope/v1#marketplace
 * governingPrinciple: m/44'/144'/100'/principles/cope/v1
 *
 * Cardano leg of the multi-chain outflow guard.
 *
 * Level A — a native-script vault at an enterprise script address (no stake part, so no stake certificates,
 * withdrawals or DRep delegation to steal): any [ all [ guard, atLeast k operators ], atLeast t recovery keys ].
 * The guard is load-bearing when the leg's account is exactly that script's address with this guard's key hash.
 *
 * Level B — a Plutus V3 validator (packages/cappz-cardano-validators) that also enforces the caps on-chain, with a
 * thread-token state UTxO carrying the window's totals. The guard checks that every routine spend leaves the state
 * datum the validator will demand, so the ledger's own count stays true even if the guard's records are lost.
 *
 * What the guard signs: blake2b-256 of the transaction body bytes exactly as given (the txid), never a
 * re-encoding. It co-signs only bodies that spend the vault's own unspent outputs, none already in a live approval
 * (a UTxO can be spent once, so inputs are the replay protection), carry a TTL at most maxValidityAhead slots out,
 * and touch nothing but payments: certificates, withdrawals, mint, votes, proposals, treasury and donation fields
 * are refused, as are datums or reference scripts on outputs to others. Level B additionally allows the script
 * fields (script data hash, collateral from outside the vault, collateral return, total collateral) and requires
 * the guard among required signers. The witness set is ignored: the guard's signature covers the body only.
 *
 * setup: Level A { level: 'A', operators, perSpend, recovery, recoveryThreshold } (key hashes);
 *        Level B { level: 'B', scriptCbor, params, stateToken: { policy, name } }.
 */
import { ed25519 } from '@noble/curves/ed25519.js';
import { fromHex, toHex } from '../../../identity/canonical.ts';
import {
  blake2b224, cardanoNativeVault, levelAProblem, parseAddress, plutusV3ScriptHash, shelleyFromBytes, type CardanoLevelASetup,
} from '../cardano/address.ts';
import { cborDecode, cborEncode } from '../cardano/cbor.ts';
import {
  assetParts, nextStateDatum, paramsProblem, plutusDataEqual, plutusDataFromCbor, slotToPosixMs, stateDatumFromData,
  stateDatumToData, plutusDataCbor, type CardanoValidatorParams, type PlutusData, type StateDatum,
} from '../cardano/plutus.ts';
import { decodeUnsigned, type DecodedBody, type DecodedOutput } from '../cardano/tx.ts';
import type { LedgerDef } from '../ledgers.ts';
import type {
  GuardReason, LedgerContext, LedgerReader, OutflowAdapter, OutflowApprovalV2, OutflowLeg, OutflowOutput, ParsedOutflow, SetupCheck,
  SetupFinding, ValidatedOutflow,
} from '../types.ts';

export { cardanoNativeVault } from '../cardano/address.ts';

/** One unspent output of the vault, as the reader reports it. */
export interface CardanoUtxo {
  txHash: string;
  index: number;
  lovelace: string;
  /** `<policyHex>.<assetNameHex>` → quantity. */
  assets: Record<string, string>;
  /** Inline datum CBOR (hex), when the output carries one. */
  datum?: string | null;
}

export interface CardanoLevelBSetup { level: 'B'; scriptCbor: string; params: CardanoValidatorParams; stateToken: { policy: string; name: string } }
export type CardanoLegSetup = CardanoLevelASetup | CardanoLevelBSetup;

const ASSET = /^[0-9a-f]{56}\.(?:[0-9a-f]{2}){0,32}$/;
const MAX_U64 = 0xffffffffffffffffn;
const MAX_FEE = 10_000_000n; // 10 ADA: far above any real fee, low enough that fees cannot drain a vault.
const MAX_AHEAD = 86_400; // slots (one day): an approval stays live, and counted, until its TTL.

const refOf = (u: Pick<CardanoUtxo, 'txHash' | 'index'>) => `${u.txHash.toLowerCase()}#${u.index}`;
const setupOf = (leg: OutflowLeg) => leg.setup as unknown as CardanoLegSetup;
const utxosOf = (ctx: LedgerContext | { utxos?: unknown }): CardanoUtxo[] | null => (Array.isArray(ctx.utxos) ? ctx.utxos as CardanoUtxo[] : null);

/** Body keys and why each is refused (Level B lifts the script ones). */
const FIELD: Record<number, [string, string]> = {
  4: ['stake-or-governance', 'The transaction carries certificates (stake registration, delegation, DRep or committee changes).'],
  5: ['withdrawals', 'The transaction withdraws staking rewards.'],
  6: ['update', 'The transaction carries a protocol parameter update.'],
  9: ['mint', 'The transaction mints or burns tokens.'],
  11: ['script-data', 'The transaction carries a script data hash; a native-script vault runs no Plutus script.'],
  13: ['collateral', 'The transaction names collateral inputs; a native-script vault runs no Plutus script.'],
  16: ['collateral-return', 'The transaction has a collateral return; a native-script vault runs no Plutus script.'],
  17: ['total-collateral', 'The transaction declares total collateral; a native-script vault runs no Plutus script.'],
  18: ['reference-inputs', 'The transaction has reference inputs.'],
  19: ['votes', 'The transaction casts governance votes.'],
  20: ['proposals', 'The transaction submits governance proposals.'],
  21: ['treasury', 'The transaction declares the treasury value.'],
  22: ['donation', 'The transaction donates to the treasury.'],
};
const ALLOWED_A = new Set([0, 1, 2, 3, 7, 8, 14, 15]);
const ALLOWED_B = new Set([...ALLOWED_A, 11, 13, 16, 17]);
const GOVERNANCE_KEYS: Array<[number, string]> = [[4, 'certificates'], [5, 'withdrawals'], [9, 'mint'], [19, 'votes'], [20, 'proposals']];

/** The outputs that leave the vault, one per asset (lovelace as 'native'). */
function outflowOutputs(outputs: DecodedOutput[], vault: string): OutflowOutput[] {
  const out: OutflowOutput[] = [];
  for (const o of outputs) {
    if (o.address === vault) continue;
    out.push({ destination: o.address, asset: 'native', amount: o.lovelace.toString() });
    for (const [k, q] of o.assets) out.push({ destination: o.address, asset: k, amount: q.toString() });
  }
  return out;
}

/** The applied validator's compiled code: one CBOR bytestring around the flat program (an extra wrapper is removed). */
export function compiledCodeOf(scriptCborHex: string): Uint8Array {
  let b = fromHex(scriptCborHex);
  const it = cborDecode(b);
  if (it.kind !== 'bytes') throw new Error('scriptCbor: expected a CBOR bytestring (the compiled validator)');
  // cardano-cli text envelopes wrap it twice; the hash covers the single-wrapped form (Aiken's compiledCode).
  try { const inner = cborDecode(it.bytes); if (inner.kind === 'bytes') b = it.bytes; } catch { /* already single-wrapped */ }
  return b;
}

const indexOf = (hay: Uint8Array, needle: Uint8Array): number => {
  outer: for (let i = 0; i + needle.length <= hay.length; i++) { for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer; return i; }
  return -1;
};

export const cardanoAdapter: OutflowAdapter = {
  family: 'cardano',
  units(asset, value) {
    if (asset !== 'native' && !ASSET.test(asset)) throw new Error(`asset ${asset} must be native or <policyIdHex>.<assetNameHex>`);
    if (!/^\d+$/.test(String(value))) throw new Error(`${value} is not a whole number of ${asset === 'native' ? 'lovelace' : 'token units'}`);
    const n = BigInt(value);
    if (n > MAX_U64) throw new Error(`${value} is larger than a ledger quantity can be`);
    return n;
  },
  legProblem(leg, ledger) {
    if (ledger.networkId !== 0 && ledger.networkId !== 1) return 'the ledger has no Cardano network id.';
    const s = setupOf(leg);
    const acct = parseAddress(leg.account, ledger.networkId);
    if (!acct) return `account must be a Shelley address of ${ledger.label} (bech32 ${ledger.networkId === 1 ? 'addr1…' : 'addr_test1…'}).`;
    for (const d of leg.destinations) {
      if (!parseAddress(d.address, ledger.networkId)) return `destination ${d.address} is not a Shelley address of ${ledger.label}.`;
      if (d.tag !== undefined) return 'Cardano has no destination tags.';
    }
    for (const l of leg.limits) if (l.asset !== 'native' && !ASSET.test(l.asset)) return `asset ${l.asset} must be native or <policyIdHex>.<assetNameHex>.`;
    if (!/^\d+$/.test(leg.maxFee) || BigInt(leg.maxFee) > MAX_FEE) return `maxFee: lovelace, at most ${MAX_FEE}.`;
    if (leg.maxValidityAhead > MAX_AHEAD) return `maxValidityAhead: at most ${MAX_AHEAD} slots.`;
    if (s?.level === 'A') {
      if (acct.type !== 7) return 'a Level A vault is an enterprise script address (no stake part).';
      return levelAProblem(s);
    }
    if (s?.level === 'B') {
      // 16.10.3: the outflow_vault validator is unaudited; it guards test networks only until an independent audit.
      if (ledger.tier === 'value') return 'Level B (the outflow_vault Plutus validator) is unaudited and allowed on test networks only; use a Level A native-script vault on mainnet.';
      if (!acct.scriptPayment) return 'a Level B vault address has a script payment credential.';
      if (typeof s.scriptCbor !== 'string' || !/^(?:[0-9a-f]{2})+$/.test(s.scriptCbor)) return 'setup.scriptCbor: the applied validator (hex).';
      try { compiledCodeOf(s.scriptCbor); } catch (e) { return (e as Error).message; }
      const pp = paramsProblem(s.params); if (pp) return pp;
      const t = s.stateToken;
      if (!t || t.policy !== s.params.statePolicy || t.name !== s.params.stateName) return 'setup.stateToken must be the thread token named in params (statePolicy, stateName).';
      return null;
    }
    return "setup.level: 'A' (native script) or 'B' (Plutus validator).";
  },
  async guardIdentity(seed) {
    const pub = ed25519.getPublicKey(seed.slice(0, 32));
    return { id: toHex(blake2b224(pub)), publicKey: toHex(pub) };
  },
  async parse(leg, ledger, unsigned, ctx): Promise<ParsedOutflow> {
    const reasons: GuardReason[] = [];
    const no = (code: string, message: string) => reasons.push({ code, message });
    let body: DecodedBody;
    try { body = decodeUnsigned(unsigned).body; } catch (e) {
      return { intentHash: '', account: leg.account, kind: 'outflow', outputs: [], fee: '0', replay: { kind: 'inputs', value: '' }, expires: { kind: 'slot', value: null }, reasons: [{ code: 'malformed', message: `The transaction could not be decoded: ${(e as Error).message}` }] };
    }
    const s = setupOf(leg);
    const utxos = utxosOf(ctx);
    const byRef = new Map((utxos ?? []).map((u) => [refOf(u), u]));

    // Inputs: only the vault's own unspent outputs, none already promised to a live approval.
    if (!body.inputs.length) no('no-inputs', 'The transaction spends nothing.');
    if (!utxos) no('input-not-unspent', "The vault's unspent outputs were not read, so no input can be confirmed unspent.");
    else for (const i of body.inputs) if (!byRef.has(i)) no('foreign-input', `Input ${i} is not an unspent output of the vault (someone else's, or already spent).`);
    const promised = new Set((ctx.liveApprovals ?? []).filter((a) => a.legId === leg.id && a.replay.kind === 'inputs').flatMap((a) => a.replay.value.split(',').filter(Boolean)));
    const twice = body.inputs.filter((i) => promised.has(i));
    if (twice.length) no('inputs-already-approved', `Input${twice.length > 1 ? 's' : ''} ${twice.join(', ')} ${twice.length > 1 ? 'are' : 'is'} already in a live approval; one UTxO can be spent once, so the guard signs it once.`);

    // Fields: payments only.
    const allowed = s?.level === 'B' ? ALLOWED_B : ALLOWED_A;
    for (const k of body.keys) {
      if (allowed.has(k)) continue;
      const [code, message] = FIELD[k] ?? ['unknown-field', `The transaction body has field ${k}, which the guard does not know.`];
      no(code, message);
    }
    if (body.networkId !== null && body.networkId !== ledger.networkId) no('wrong-network', `The body names network ${body.networkId}; ${ledger.label} is ${ledger.networkId}.`);
    if (body.ttl === null) no('no-expiry', 'The transaction has no TTL (key 3), so a signed copy would stay valid forever.');
    else if (body.ttl > ctx.height + leg.maxValidityAhead) no('expiry-too-far', `The TTL is slot ${body.ttl}, more than ${leg.maxValidityAhead} slots after the current slot ${ctx.height}.`);

    // Outputs: change back to the vault, or payments; no datums or scripts handed to others.
    for (const o of body.outputs) if (o.address !== leg.account && (o.datum || o.scriptRef)) no('output-datum', `The output to ${o.address} carries a ${o.datum ? 'datum' : 'reference script'}.`);
    const outputs = outflowOutputs(body.outputs, leg.account);
    const self = body.outputs.length > 0 && outputs.length === 0;

    if (s?.level === 'B') reasons.push(...levelBReasons(leg, ledger, body, byRef));

    const replay = [...body.inputs].sort().join(',');
    return {
      intentHash: body.txid, account: leg.account, kind: self ? 'self' : 'outflow', outputs, fee: body.fee.toString(),
      replay: { kind: 'inputs', value: replay }, expires: { kind: 'slot', value: body.ttl }, reasons,
      facts: { txid: body.txid, level: s?.level ?? null, inputs: body.inputs, ttl: body.ttl, validityStart: body.validityStart, requiredSigners: body.requiredSigners },
    };
  },
  async cosign(_leg, _ledger, unsigned, parsed, seed) {
    const body = decodeUnsigned(unsigned).body;
    if (body.txid !== parsed.intentHash) throw new Error('The transaction changed between the decision and the signature.');
    const sk = seed.slice(0, 32);
    const pub = ed25519.getPublicKey(sk);
    const signature = ed25519.sign(fromHex(body.txid), sk);
    return { vkeyWitness: toHex(cborEncode([pub, signature])), publicKey: toHex(pub), signature: toHex(signature), txid: body.txid };
  },
  checkSetup(leg, ledger, guard, facts): SetupCheck {
    const s = setupOf(leg);
    const f: SetupFinding[] = [];
    const factsOut = facts && typeof facts === 'object' ? facts as Record<string, unknown> : undefined;
    if (!factsOut) f.push({ code: 'unread', blocking: false, message: "The vault's unspent outputs could not be read." });
    if (s?.level === 'A') {
      let vault: { address: string; scriptHash: string } | null = null;
      try { vault = cardanoNativeVault(s, guard.id, ledger); } catch (e) { f.push({ code: 'bad-setup', blocking: true, message: (e as Error).message }); }
      if (vault && vault.address !== leg.account) f.push({ code: 'address-mismatch', blocking: true, message: `The vault address for these operators, recovery keys and this guard is ${vault.address}, not ${leg.account}: funds at ${leg.account} are not held by a script that needs the guard.` });
      if ([...s.operators, ...s.recovery].includes(guard.id)) f.push({ code: 'guard-reused', blocking: true, message: 'The guard key hash is also an operator or recovery key, so the routine branch does not need two independent parties.' });
      const blocking = f.some((x) => x.blocking);
      return { state: blocking ? 'guard-bypassable' : 'guard-load-bearing', findings: f, ...(factsOut ? { facts: factsOut } : {}) };
    }
    if (s?.level === 'B') {
      let notSetUp = false;
      try {
        const hash = plutusV3ScriptHash(compiledCodeOf(s.scriptCbor));
        const acct = parseAddress(leg.account, ledger.networkId ?? -1);
        if (!acct || !acct.scriptPayment || acct.payment !== hash) f.push({ code: 'address-mismatch', blocking: true, message: `The account's payment credential is not the applied validator (script hash ${hash}).` });
        // Partial check only: the applied script must contain the guard key hash bytes. Proving that the declared
        // params are exactly what was applied needs evaluating the unapplied validator from the blueprint with
        // them, which is not done here; 'params-declared' below states that residual trust.
        if (indexOf(compiledCodeOf(s.scriptCbor), fromHex(guard.id)) < 0) f.push({ code: 'params-unverified', blocking: true, message: 'The applied validator does not contain this guard key hash, so it was not applied with this guard.' });
      } catch (e) { f.push({ code: 'bad-script', blocking: true, message: (e as Error).message }); }
      if (s.params.guard !== guard.id) f.push({ code: 'params-guard-mismatch', blocking: true, message: `The declared params name guard ${s.params.guard}; this guard is ${guard.id}.` });
      if ([...s.params.operators, ...s.params.recovery].includes(guard.id)) f.push({ code: 'guard-reused', blocking: true, message: 'The guard key hash is also an operator or recovery key.' });
      const token = `${s.stateToken.policy}.${s.stateToken.name}`;
      const states = (utxosOf(factsOut ?? {}) ?? []).filter((u) => BigInt(u.assets?.[token] ?? '0') > 0n);
      if (states.length !== 1) { notSetUp = true; f.push({ code: 'no-state-utxo', blocking: true, message: states.length ? `${states.length} UTxOs hold the thread token ${token}; exactly one must.` : `No UTxO at the vault holds the thread token ${token}, so the validator has no state to enforce caps with.` }); }
      else { try { stateDatumFromData(plutusDataFromCbor(fromHex(String(states[0].datum ?? '')))); } catch { notSetUp = true; f.push({ code: 'no-state-utxo', blocking: true, message: 'The state UTxO has no readable inline StateDatum.' }); } }
      const creds = new Set(s.params.destinations.map((d) => `${d.kind}:${d.hash}`));
      const stray = leg.destinations.filter((d) => { const a = parseAddress(d.address, ledger.networkId ?? -1); return !a || !creds.has(`${a.scriptPayment ? 'script' : 'key'}:${a.payment}`); });
      if (stray.length) f.push({ code: 'params-differ', blocking: false, message: `Destinations the validator will refuse (not in params.destinations): ${stray.map((d) => d.label).join(', ')}.` });
      f.push({ code: 'params-declared', blocking: false, message: 'The validator parameters are taken as declared by the owners: only the script hash, the address and the presence of the guard key hash are checked, not that the operators, caps and destinations applied match these params.' });
      const blocking = f.filter((x) => x.blocking);
      return { state: !blocking.length ? 'guard-load-bearing' : notSetUp && blocking.every((x) => x.code === 'no-state-utxo') ? 'not-set-up' : 'guard-bypassable', findings: f, ...(factsOut ? { facts: factsOut } : {}) };
    }
    return { state: 'unknown', findings: [{ code: 'bad-setup', blocking: true, message: "setup.level must be 'A' or 'B'." }] };
  },
  approvalLive(a: OutflowApprovalV2, ctx: LedgerContext) {
    if (a.expires.value === null || ctx.height > a.expires.value) return false;
    const utxos = utxosOf(ctx);
    if (!utxos) return true;
    const open = new Set(utxos.map(refOf));
    return a.replay.value.split(',').filter(Boolean).every((i) => open.has(i));
  },
};

/** Level B: the state UTxO moves forward with exactly the totals the validator will compute. */
function levelBReasons(leg: OutflowLeg, ledger: LedgerDef, body: DecodedBody, byRef: Map<string, CardanoUtxo>): GuardReason[] {
  const reasons: GuardReason[] = [];
  const no = (code: string, message: string) => reasons.push({ code, message });
  const s = setupOf(leg) as CardanoLevelBSetup;
  const p = s.params;
  const token = `${s.stateToken.policy}.${s.stateToken.name}`;
  if (!body.requiredSigners.includes(p.guard)) no('guard-not-required', 'The guard key hash is not among required signers (key 14), so the validator cannot see its signature.');
  for (const c of body.collateral) if (byRef.has(c)) no('collateral-from-vault', `Collateral ${c} is a vault output; collateral comes from the operator's own wallet.`);
  if (body.collateralReturn && body.collateralReturn.address === leg.account) no('collateral-return', 'The collateral return goes to the vault; it goes back to whoever paid the collateral.');
  if (body.validityStart === null) { no('no-validity-start', 'The transaction has no validity start (key 8); the validator needs a bounded validity range.'); return reasons; }
  const lowerMs = slotToPosixMs(ledger.id, body.validityStart);
  if (body.ttl !== null && slotToPosixMs(ledger.id, body.ttl) - lowerMs > BigInt(p.maxValidityMs)) no('validity-too-long', `The validity range is ${slotToPosixMs(ledger.id, body.ttl) - lowerMs} ms; the validator allows ${p.maxValidityMs}.`);

  const stateIns = body.inputs.filter((i) => BigInt(byRef.get(i)?.assets?.[token] ?? '0') > 0n);
  const stateOuts = body.outputs.filter((o) => o.address === leg.account && (o.assets.get(token) ?? 0n) > 0n);
  if (stateIns.length !== 1) { no('state-datum', `The transaction must spend exactly one state UTxO (thread token ${token}); it spends ${stateIns.length}.`); return reasons; }
  for (const o of body.outputs) if (o.address === leg.account && o.datum?.kind === 'hash') no('output-datum', 'An output to the vault carries a datum hash; the validator refuses those.');
  for (const o of body.outputs) {
    if (o.address === leg.account) continue;
    const a = shelleyFromBytes(o.addressBytes);
    if (!a || !p.destinations.some((d) => d.hash === a.payment && (d.kind === 'script') === a.scriptPayment)) no('destination-not-in-params', `The output to ${o.address} pays a credential the validator's destinations do not list.`);
  }
  if (stateOuts.length !== 1 || stateOuts[0].datum?.kind !== 'inline' || stateOuts[0].assets.get(token) !== 1n) { no('state-datum', 'The transaction must recreate exactly one state UTxO at the vault, with exactly one thread token and an inline datum.'); return reasons; }
  let prev: StateDatum; let next: PlutusData;
  try { prev = stateDatumFromData(plutusDataFromCbor(fromHex(String(byRef.get(stateIns[0])!.datum ?? '')))); } catch (e) { no('state-datum', `The current state datum could not be read: ${(e as Error).message}`); return reasons; }
  try { next = plutusDataFromCbor(stateOuts[0].datum.cbor); stateDatumFromData(next); } catch (e) { no('state-datum', `The new state datum is not a StateDatum: ${(e as Error).message}`); return reasons; }

  // Net outflow per asset as the validator computes it: script inputs minus script outputs, thread token excluded.
  const net = new Map<string, bigint>();
  const add = (k: string, v: bigint) => { if (k !== token) net.set(k, (net.get(k) ?? 0n) + v); };
  for (const i of body.inputs) { const u = byRef.get(i); if (!u) continue; add('native', BigInt(u.lovelace)); for (const [k, q] of Object.entries(u.assets ?? {})) add(k, BigInt(q)); }
  for (const o of body.outputs) { if (o.address !== leg.account) continue; add('native', -o.lovelace); for (const [k, q] of o.assets) add(k, -q); }
  const expected = nextStateDatum(prev, net, lowerMs, p);
  // Exact Data equality: the validator demands the canonical datum (one entry per limit, in limit order, zeros kept).
  if (!plutusDataEqual(stateDatumToData(expected), next)) {
    no('state-datum', `The new state datum does not carry the window the validator will compute (expected ${toHex(plutusDataCbor(stateDatumToData(expected)))}).`);
  }
  for (const [k] of net) if (k !== 'native') { const { policy } = assetParts(k); if (!/^[0-9a-f]{56}$/.test(policy)) no('malformed', `Unreadable asset ${k}.`); }
  return reasons;
}

// ── Reader (Koios-compatible API) ────────────────────────────────────────────

/** `path` is relative to the API root (e.g. `/tip`); with a body the call is a POST. */
export type KoiosHttp = (path: string, body?: unknown) => Promise<unknown>;

interface KoiosUtxo { tx_hash: string; tx_index: number; address?: string; value: string; asset_list?: Array<{ policy_id: string; asset_name: string | null; quantity: string }> | null; inline_datum?: { bytes?: string } | null }
interface KoiosTip { abs_slot: number; block_height?: number; block_no?: number; block_time: number }
interface KoiosAddrTx { tx_hash: string; block_height: number; block_time: number }
interface KoiosTxInfo { tx_hash: string; inputs?: Array<{ payment_addr?: { bech32?: string } }> }
interface KoiosTxCbor { tx_hash: string; block_height: number; tx_timestamp: number; cbor: string; valid_contract?: boolean }

const iso = (secs: number) => new Date(Number(secs) * 1000).toISOString();
const chunks = <T>(xs: T[], n: number): T[][] => { const out: T[][] = []; for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n)); return out; };

export function utxoFromKoios(r: KoiosUtxo): CardanoUtxo {
  const assets: Record<string, string> = {};
  for (const a of r.asset_list ?? []) { const k = `${a.policy_id}.${a.asset_name ?? ''}`; assets[k] = (BigInt(assets[k] ?? '0') + BigInt(a.quantity)).toString(); }
  return { txHash: r.tx_hash, index: Number(r.tx_index), lovelace: String(r.value), assets, datum: r.inline_datum?.bytes ?? null };
}

/** A transaction that spends vault inputs → a validated outflow (body parsed by the same decoder the guard signs with). */
export function cardanoValidatedFrom(leg: OutflowLeg, row: KoiosTxCbor): ValidatedOutflow {
  const { body, isValid } = decodeUnsigned({ tx: row.cbor });
  if (body.txid !== row.tx_hash.toLowerCase()) throw new Error(`Transaction ${row.tx_hash}: its body hashes to ${body.txid}.`);
  const outputs = outflowOutputs(body.outputs, leg.account);
  const gov = GOVERNANCE_KEYS.filter(([k]) => body.keys.includes(k)).map(([, n]) => n);
  return {
    legId: leg.id, txid: body.txid, height: Number(row.block_height), at: iso(row.tx_timestamp), intentHash: body.txid,
    success: isValid ?? row.valid_contract ?? true, outputs, fee: body.fee.toString(),
    ...(body.outputs.length > 0 && outputs.length === 0 ? { self: true } : {}),
    ...(gov.length ? { governance: gov.join(', ') } : {}),
  };
}

/**
 * Reader over a Koios-compatible REST API (open source, self-hostable): GET /tip, POST /address_utxos,
 * /address_txs, /tx_info and /tx_cbor. context.height is the current ABSOLUTE SLOT (what TTLs are measured in);
 * outflows() takes and returns BLOCK heights (what /address_txs filters on). Which transactions spend from the
 * vault is read from /tx_info with inputs (the spent outputs' addresses), because a body names inputs only by
 * reference; their bodies then come from /tx_cbor and are parsed exactly as the guard parses what it signs.
 */
export function cardanoReader(http: KoiosHttp, opts: { maxTxs?: number; pageSize?: number } = {}): LedgerReader {
  const pageSize = opts.pageSize ?? 1000;
  const max = opts.maxTxs ?? 5000;
  const tip = async () => { const t = (await http('/tip')) as KoiosTip[]; if (!t?.[0]) throw new Error('The chain tip could not be read.'); return t[0]; };
  const utxos = async (addr: string) => ((await http('/address_utxos', { _addresses: [addr], _extended: true })) as KoiosUtxo[] ?? []).map(utxoFromKoios);
  return {
    async context(leg) {
      const [t, u] = await Promise.all([tip(), utxos(leg.account)]);
      return { height: Number(t.abs_slot), time: iso(t.block_time), utxos: u, blockHeight: Number(t.block_height ?? t.block_no ?? 0), cursorHeight: Number(t.block_height ?? t.block_no ?? 0) }; // cursorHeight: outflows() counts block heights
    },
    async setupFacts(leg) {
      const u = await utxos(leg.account);
      const assets: Record<string, string> = {};
      for (const x of u) for (const [k, q] of Object.entries(x.assets)) assets[k] = (BigInt(assets[k] ?? '0') + BigInt(q)).toString();
      return { utxos: u, lovelace: u.reduce((n, x) => n + BigInt(x.lovelace), 0n).toString(), assets };
    },
    async outflows(leg, sinceHeight) {
      const t = await tip();
      const rows: KoiosAddrTx[] = [];
      let complete = true;
      // Oldest first, so a cut-off read still advances without skipping anything.
      for (let offset = 0; ; offset += pageSize) {
        const page = ((await http(`/address_txs?order=block_height.asc&offset=${offset}&limit=${pageSize}`, { _addresses: [leg.account], _after_block_height: sinceHeight })) as KoiosAddrTx[]) ?? [];
        rows.push(...page.filter((r) => Number(r.block_height) > sinceHeight));
        if (page.length < pageSize) break;
        if (rows.length >= max) { complete = false; break; }
      }
      let head = Math.max(sinceHeight, Number(t.block_height ?? t.block_no ?? sinceHeight));
      let kept = rows;
      if (!complete && rows.length) {
        // The last block may be split across pages: stop before it and read it whole next time.
        const last = Number(rows[rows.length - 1].block_height);
        kept = rows.filter((r) => Number(r.block_height) < last);
        head = Math.max(sinceHeight, last - 1);
      }
      const hashes = [...new Set(kept.map((r) => r.tx_hash))];
      const spending: string[] = [];
      for (const c of chunks(hashes, 50)) {
        const info = ((await http('/tx_info', { _tx_hashes: c, _inputs: true })) as KoiosTxInfo[]) ?? [];
        for (const i of info) if ((i.inputs ?? []).some((x) => x.payment_addr?.bech32 === leg.account)) spending.push(i.tx_hash);
      }
      const txs: ValidatedOutflow[] = [];
      for (const c of chunks(spending, 50)) {
        const raw = ((await http('/tx_cbor', { _tx_hashes: c })) as KoiosTxCbor[]) ?? [];
        for (const r of raw) txs.push(cardanoValidatedFrom(leg, r));
      }
      txs.sort((a, b) => a.height - b.height);
      return { txs, head, complete };
    },
  };
}
