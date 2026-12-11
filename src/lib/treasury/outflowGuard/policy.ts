/**
 * COPE node crystallized.
 * Node ID: v16-10-00-outflow-guard-policy
 * Provenance: m/44'/144'/100'/principles/cope/v1#marketplace
 * governingPrinciple: m/44'/144'/100'/principles/cope/v1
 *
 * A vault group's policy: who owns it, how it changes, and how the guard's keys are derived.
 *
 * - The group id is the hash of its genesis owners and a salt, fixed before any leg exists, so a leg's guard key
 *   (and from it a Taproot or Cardano script address) can be known before the policy names that address.
 * - Every policy is signed by a quorum of owner keys (offline Ed25519 keys: the recovery tier). Version 1 must be
 *   signed by the genesis owners; an amendment by a quorum of the owners of the policy it amends, so a stolen
 *   online key can never loosen a policy or add an owner.
 * - Guard keys: HMAC-SHA256(guard secret, "cappz-outflow-guard/v1|<groupId>|<ledger>|<legId>"). A different group
 *   (for example one a thief makes naming the same account) gets a different guard, which the vault never lists.
 * - Control records: any one owner key may pause the guard (pausing never moves money); resuming needs a quorum
 *   and names the pause it answers. State is replayed from the records, never stored as a flag.
 */
import { ed25519 } from '@noble/curves/ed25519.js';
import { canonicalJson, fromHex, sha256HexOf, toHex, utf8 } from '../../identity/canonical.ts';
import { ledgerById, tierMatches } from './ledgers.ts';
import type { ContainmentTrigger, ControlRecord, OutflowAdapter, OutflowGroupPolicy, OwnerSet, OwnerSignature, SignedGroupPolicy } from './types.ts';
import type { LedgerFamily } from './ledgers.ts';

export const GUARD_DERIVATION_V2 = 'cappz-outflow-guard/v1';
const POLICY_DOMAIN = 'cappz-outflow-policy/v2\n';
const CONTROL_DOMAIN = 'cappz-outflow-control/v1\n';
export const DEFAULT_TRIGGERS: ContainmentTrigger[] = ['unapproved', 'delegation', 'governance-change'];
export const DEFAULT_SELF_SPENDS = 20;

const HEX32 = /^[0-9a-f]{64}$/;

export const groupIdFor = (owners: OwnerSet, salt: string): Promise<string> =>
  sha256HexOf(canonicalJson({ kind: 'cappz-outflow-group/v1', owners: normOwners(owners), salt }));

const normOwners = (o: OwnerSet): OwnerSet => ({ keys: [...o.keys].map((k) => k.toLowerCase()).sort(), quorum: o.quorum });

export const policyHashV2 = (p: OutflowGroupPolicy): Promise<string> => sha256HexOf(canonicalJson(p));

const policyMessage = (p: OutflowGroupPolicy) => utf8(POLICY_DOMAIN + canonicalJson(p));

/** One owner's signature over a policy (the owner's 32-byte Ed25519 secret key). */
export function signPolicy(p: OutflowGroupPolicy, ownerSecret: Uint8Array): OwnerSignature {
  return { key: toHex(ed25519.getPublicKey(ownerSecret)), signature: toHex(ed25519.sign(policyMessage(p), ownerSecret)) };
}

/** Distinct owner keys of `owners` with a valid signature over `message`. */
function validSigners(owners: OwnerSet, message: Uint8Array, sigs: readonly OwnerSignature[]): Set<string> {
  const keys = new Set(owners.keys.map((k) => k.toLowerCase()));
  const ok = new Set<string>();
  for (const s of sigs) {
    const k = String(s?.key ?? '').toLowerCase();
    if (!keys.has(k) || ok.has(k)) continue;
    try { if (ed25519.verify(fromHex(String(s.signature)), message, fromHex(k))) ok.add(k); } catch { /* malformed: not counted */ }
  }
  return ok;
}

export function ownersProblem(o: unknown, what = 'owners'): string | null {
  const x = o as OwnerSet | undefined;
  if (!x || !Array.isArray(x.keys) || x.keys.length < 1 || x.keys.length > 10) return `${what}.keys: 1 to 10 Ed25519 public keys (hex).`;
  if (x.keys.some((k) => typeof k !== 'string' || !HEX32.test(k.toLowerCase()))) return `${what}.keys: each is a 32-byte Ed25519 public key in hex.`;
  if (new Set(x.keys.map((k) => k.toLowerCase())).size !== x.keys.length) return `${what}.keys: a key appears twice.`;
  if (!Number.isInteger(x.quorum) || x.quorum < 1 || x.quorum > x.keys.length) return `${what}.quorum: 1 to ${x.keys.length}.`;
  return null;
}

export interface PolicyCheckOptions {
  adapters: Partial<Record<LedgerFamily, OutflowAdapter>>;
  /** Where the guard is paid: test networks only for testnet/devnet, value networks only for mainnet. */
  paymentNetwork?: 'mainnet' | 'testnet' | 'devnet';
  now?: string;
}

const LEG_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;

/** Why a policy cannot be used (shape, ledgers, legs, limits, rates), or null. Signatures are checked separately. */
export async function groupPolicyProblem(p: unknown, o: PolicyCheckOptions): Promise<string | null> {
  const x = p as OutflowGroupPolicy | undefined;
  if (!x || typeof x !== 'object' || x.kind !== 'cappz-outflow-policy/v2') return 'policy.kind must be cappz-outflow-policy/v2.';
  if (!x.genesis || typeof x.genesis.salt !== 'string' || x.genesis.salt.length < 8 || x.genesis.salt.length > 128) return 'policy.genesis.salt: 8 to 128 characters (random).';
  const g = ownersProblem(x.genesis.owners, 'policy.genesis.owners'); if (g) return g;
  if (x.groupId !== await groupIdFor(x.genesis.owners, x.genesis.salt)) return 'policy.groupId must be groupIdFor(genesis.owners, genesis.salt).';
  const ow = ownersProblem(x.owners, 'policy.owners'); if (ow) return ow;
  if (!Number.isInteger(x.version) || x.version < 1) return 'policy.version: 1 for the first policy, +1 per amendment.';
  if (x.version === 1 && (x.amends !== undefined || canonicalJson(normOwners(x.owners)) !== canonicalJson(normOwners(x.genesis.owners)))) return 'policy version 1 has no amends and its owners are the genesis owners.';
  if (x.version > 1 && (typeof x.amends !== 'string' || !HEX32.test(x.amends))) return 'policy.amends: the policyHash of the policy this amends.';
  if (!Number.isFinite(x.windowHours) || x.windowHours < 1 || x.windowHours > 720) return 'policy.windowHours: 1 to 720.';
  if (!Array.isArray(x.legs) || x.legs.length < 1 || x.legs.length > 32) return 'policy.legs: 1 to 32 guarded accounts.';
  const ids = new Set<string>(); const accounts = new Set<string>();
  for (const leg of x.legs) {
    if (!leg || typeof leg.id !== 'string' || !LEG_ID.test(leg.id)) return `policy.legs: id ${String(leg?.id)} must be 1–40 of a-z, 0-9, '-'.`;
    if (ids.has(leg.id)) return `policy.legs: id ${leg.id} appears twice.`;
    ids.add(leg.id);
    const ledger = ledgerById(String(leg.ledger ?? ''));
    if (!ledger) return `leg ${leg.id}: unknown ledger ${String(leg.ledger)}.`;
    if (leg.ledger !== ledger.id) return `leg ${leg.id}: write the ledger as ${ledger.id}.`;
    if (o.paymentNetwork && !tierMatches(o.paymentNetwork, ledger)) return `leg ${leg.id}: ${ledger.label} is a ${ledger.tier === 'test' ? 'test' : 'value'} network; this guard is paid on the XRPL ${o.paymentNetwork} and guards ${o.paymentNetwork === 'mainnet' ? 'value' : 'test'} networks only.`;
    const adapter = o.adapters[ledger.family];
    if (!adapter) return `leg ${leg.id}: ${ledger.family} legs are not offered here.`;
    const key = `${ledger.id}|${leg.account}`;
    if (accounts.has(key)) return `leg ${leg.id}: the same account is guarded twice.`;
    accounts.add(key);
    if (!Array.isArray(leg.destinations) || leg.destinations.length > 50) return `leg ${leg.id}: destinations: up to 50.`;
    for (const d of leg.destinations) {
      if (!d || typeof d.address !== 'string' || !d.address) return `leg ${leg.id}: each destination needs an address.`;
      if (d.address === leg.account) return `leg ${leg.id}: the vault is not a destination (self-spends are always allowed, capped).`;
      if (typeof d.label !== 'string' || !d.label.trim() || d.label.length > 80) return `leg ${leg.id}: each destination needs a label of at most 80 characters.`;
      if (d.tag !== undefined && (typeof d.tag !== 'string' || !/^\d{1,10}$/.test(d.tag))) return `leg ${leg.id}: a destination tag is a whole number as a string.`;
    }
    if (!Array.isArray(leg.limits) || leg.limits.length > 20) return `leg ${leg.id}: limits: up to 20 assets.`;
    const seen = new Set<string>();
    for (const l of leg.limits) {
      if (!l || typeof l.asset !== 'string' || !l.asset) return `leg ${leg.id}: each limit names an asset.`;
      if (seen.has(l.asset)) return `leg ${leg.id}: ${l.asset} appears twice.`;
      seen.add(l.asset);
      let a: bigint, w: bigint;
      try { a = adapter.units(l.asset, String(l.perTx)); w = adapter.units(l.asset, String(l.perWindow)); } catch (e) { return `leg ${leg.id}: ${l.asset}: ${(e as Error).message}`; }
      if (a <= 0n || w <= 0n) return `leg ${leg.id}: ${l.asset} limits must be positive.`;
      if (a > w) return `leg ${leg.id}: ${l.asset} perTx is larger than perWindow.`;
    }
    try { if (adapter.units('native', String(leg.maxFee)) <= 0n) return `leg ${leg.id}: maxFee must be positive.`; } catch (e) { return `leg ${leg.id}: maxFee: ${(e as Error).message}`; }
    if (!Number.isInteger(leg.maxValidityAhead) || leg.maxValidityAhead < 1 || leg.maxValidityAhead > 100_000) return `leg ${leg.id}: maxValidityAhead: 1 to 100000 (the ledger's own measure).`;
    if (!leg.setup || typeof leg.setup !== 'object') return `leg ${leg.id}: setup is required (the ledger's signer facts).`;
    const lp = adapter.legProblem(leg, ledger); if (lp) return `leg ${leg.id}: ${lp}`;
  }
  if (x.combined !== undefined) {
    const c = x.combined;
    if (!c || typeof c.unit !== 'string' || !c.unit) return 'policy.combined.unit names the reference unit.';
    try { if (decimalScaled(c.perWindow) <= 0n) return 'policy.combined.perWindow must be positive.'; } catch { return 'policy.combined.perWindow is a decimal.'; }
    if (!Array.isArray(c.rates) || c.rates.length > 200) return 'policy.combined.rates: up to 200.';
    for (const r of c.rates) {
      if (!r || typeof r.asset !== 'string' || !/^[a-z]+\/[a-z0-9-]+:.+$/.test(r.asset)) return `policy.combined.rates: asset ${String(r?.asset)} is <ledger id>:<asset>.`;
      try { if (decimalScaled(r.price) <= 0n) return `policy.combined.rates: ${r.asset} price must be positive.`; } catch { return `policy.combined.rates: ${r.asset} price is a decimal.`; }
      if (!Number.isInteger(r.decimals) || r.decimals < 0 || r.decimals > 30) return `policy.combined.rates: ${r.asset} decimals 0–30.`;
    }
    if (!Number.isFinite(Date.parse(c.ratesExpireAt))) return 'policy.combined.ratesExpireAt is an ISO time.';
    for (const leg of x.legs) for (const l of leg.limits) {
      if (!c.rates.some((r) => r.asset === `${leg.ledger}:${l.asset}`)) return `policy.combined.rates: no rate for ${leg.ledger}:${l.asset}; every limited asset needs one when a combined budget is set.`;
    }
  }
  const ct = x.containment;
  if (!ct || !Array.isArray(ct.triggers) || ct.triggers.some((t) => !['unapproved', 'delegation', 'governance-change', 'gap'].includes(t))) return 'policy.containment.triggers: any of unapproved, delegation, governance-change, gap.';
  if (ct.webhook !== undefined) { try { if (new URL(ct.webhook).protocol !== 'https:') return 'policy.containment.webhook must be https.'; } catch { return 'policy.containment.webhook must be a URL.'; } }
  if (ct.selfSpendsPerWindow !== undefined && (!Number.isInteger(ct.selfSpendsPerWindow) || ct.selfSpendsPerWindow < 0 || ct.selfSpendsPerWindow > 1000)) return 'policy.containment.selfSpendsPerWindow: 0 to 1000.';
  if (x.label !== undefined && (typeof x.label !== 'string' || x.label.length > 100)) return 'policy.label: at most 100 characters.';
  return null;
}

export type PolicyAcceptance =
  | { ok: true; policyHash: string; signers: string[] }
  | { ok: false; code: 'malformed' | 'bad-quorum' | 'wrong-group' | 'not-a-successor' | 'rollback'; message: string };

/**
 * Whether `next` may become the group's policy, given the current head (null for none yet). Version 1 needs the
 * genesis owners' quorum; an amendment needs `amends` = head's hash, version = head + 1, and a quorum of the
 * HEAD's owners. Re-sending the head itself is accepted (renewal).
 */
export async function acceptPolicy(next: SignedGroupPolicy, head: OutflowGroupPolicy | null, o: PolicyCheckOptions): Promise<PolicyAcceptance> {
  const problem = await groupPolicyProblem(next?.policy, o);
  if (problem) return { ok: false, code: 'malformed', message: problem };
  const p = next.policy;
  const hash = await policyHashV2(p);
  const msg = policyMessage(p);
  if (head) {
    if (head.groupId !== p.groupId) return { ok: false, code: 'wrong-group', message: 'The policy belongs to another group.' };
    const headHash = await policyHashV2(head);
    if (hash === headHash) {
      const s = validSigners(head.owners, msg, next.signatures ?? []);
      return s.size >= head.owners.quorum ? { ok: true, policyHash: hash, signers: [...s] } : { ok: false, code: 'bad-quorum', message: `Signed by ${s.size} of the owners; ${head.owners.quorum} needed.` };
    }
    if (p.version <= head.version) return { ok: false, code: 'rollback', message: `Version ${p.version} is not newer than the current version ${head.version}.` };
    if (p.version !== head.version + 1 || p.amends !== headHash) return { ok: false, code: 'not-a-successor', message: `An amendment must be version ${head.version + 1} and amend ${headHash}.` };
    const s = validSigners(head.owners, msg, next.signatures ?? []);
    if (s.size < head.owners.quorum) return { ok: false, code: 'bad-quorum', message: `An amendment needs ${head.owners.quorum} signatures from the current owners; it has ${s.size}.` };
    return { ok: true, policyHash: hash, signers: [...s] };
  }
  if (p.version !== 1) return { ok: false, code: 'not-a-successor', message: 'This node knows no earlier policy for the group: send version 1 first (or the chain of amendments in order).' };
  const s = validSigners(p.genesis.owners, msg, next.signatures ?? []);
  if (s.size < p.genesis.owners.quorum) return { ok: false, code: 'bad-quorum', message: `Version 1 needs ${p.genesis.owners.quorum} signatures from the genesis owners; it has ${s.size}.` };
  return { ok: true, policyHash: hash, signers: [...s] };
}

// ── Guard keys ───────────────────────────────────────────────────────────────

/** The 32-byte seed of a leg's guard key. The adapter turns it into the ledger's key type. */
export async function guardSeed(secretHex: string, groupId: string, ledger: string, legId: string): Promise<Uint8Array> {
  if (!HEX32.test(secretHex.toLowerCase())) throw new Error('The guard secret must be 64 hex characters (32 random bytes).');
  const key = await crypto.subtle.importKey('raw', fromHex(secretHex) as BufferSource, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, utf8(`${GUARD_DERIVATION_V2}|${groupId}|${ledger}|${legId}`) as BufferSource));
}

// ── Control records ──────────────────────────────────────────────────────────

const controlBody = (r: ControlRecord) => { const { signatures: _s, ...b } = r; return b; };
const controlMessage = (r: ControlRecord) => utf8(CONTROL_DOMAIN + canonicalJson(controlBody(r)));
export const controlHash = (r: ControlRecord): Promise<string> => sha256HexOf(canonicalJson(controlBody(r)));

export function signControl(r: ControlRecord, ownerSecret: Uint8Array): OwnerSignature {
  return { key: toHex(ed25519.getPublicKey(ownerSecret)), signature: toHex(ed25519.sign(controlMessage(r), ownerSecret)) };
}

export interface GuardState { state: 'guarding' | 'paused'; since: string | null; because: string | null; pauseHash: string | null; refused: Array<{ at: string; why: string }> }

/**
 * Replay control records in order into the guard's state. A guard pause is trusted as given (the caller passes
 * only records the node itself signed); an owner pause needs one owner signature; a resume needs a quorum of the
 * owners in force and must name the pause in force. Anything else is refused and listed.
 */
export async function replayControl(records: readonly ControlRecord[], owners: OwnerSet, groupId: string): Promise<GuardState> {
  const st: GuardState = { state: 'guarding', since: null, because: null, pauseHash: null, refused: [] };
  for (const r of records) {
    if (r.kind !== 'cappz-outflow-control/v1' || r.groupId !== groupId) { st.refused.push({ at: r.at, why: 'not a control record of this group' }); continue; }
    const signers = validSigners(owners, controlMessage(r), r.signatures ?? []);
    if (r.action === 'pause') {
      if (r.by === 'owners' && signers.size < 1) { st.refused.push({ at: r.at, why: 'an owner pause needs one owner signature' }); continue; }
      if (st.state === 'paused') continue;
      Object.assign(st, { state: 'paused', since: r.at, because: r.reason, pauseHash: await controlHash(r) });
    } else if (r.action === 'resume') {
      if (r.by !== 'owners' || signers.size < owners.quorum) { st.refused.push({ at: r.at, why: `a resume needs ${owners.quorum} owner signatures` }); continue; }
      if (st.state !== 'paused' || r.resumes !== st.pauseHash) { st.refused.push({ at: r.at, why: 'a resume must name the pause in force' }); continue; }
      Object.assign(st, { state: 'guarding', since: r.at, because: r.reason, pauseHash: null });
    }
  }
  return st;
}

// ── Decimal helper (exact, 18 places) ────────────────────────────────────────

export const DEC_SCALE = 18n;
/** An exact decimal string → integer scaled by 10^18. */
export function decimalScaled(v: string): bigint {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(String(v).trim());
  if (!m) throw new Error(`not a non-negative decimal: ${v}`);
  const frac = (m[2] ?? '').slice(0, Number(DEC_SCALE)).padEnd(Number(DEC_SCALE), '0');
  return BigInt(m[1]) * 10n ** DEC_SCALE + BigInt(frac || '0');
}
export function formatScaled(n: bigint): string {
  const s = n.toString().padStart(Number(DEC_SCALE) + 1, '0');
  return `${s.slice(0, -Number(DEC_SCALE))}.${s.slice(-Number(DEC_SCALE))}`.replace(/\.?0+$/, '');
}
