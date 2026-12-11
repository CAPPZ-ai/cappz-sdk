/**
 * COPE node crystallized.
 * Node ID: v16-10-00-outflow-guard-core
 * Provenance: m/44'/144'/100'/principles/cope/v1#marketplace
 * governingPrinciple: m/44'/144'/100'/principles/cope/v1
 *
 * The chain-neutral rules of the multi-chain outflow guard.
 *
 * evaluateGroupOutflow: given what an adapter parsed from the exact bytes to be signed, decide whether the guard
 * co-signs. Every output must go to an allowed destination; per asset the transaction's total must fit the leg's
 * per-transaction cap and, with everything already counted on that leg, its rolling-window cap; with a combined
 * budget the value across EVERY leg in the window must fit too, at rates the owners declared (expired rates
 * refuse). Self-spends (everything back to the vault) are always allowed, capped in number per window, because
 * containment (rotating inputs, burning a nonce) depends on them. A paused guard co-signs nothing.
 *
 * reconcileGroup: every transaction from a guarded account must match an approval by intent hash. Anything
 * else is unapproved (even a failed one: it carried a valid quorum signature), a governance change, or a
 * delegation; a leg whose read was incomplete is a gap, and a report with gaps is never clean.
 *
 * Trust boundaries: the worst case is the window caps — per leg, summed, and the combined cap — reported as such.
 * One decision at a time per group (the caller serializes), so two co-signs on two chains cannot both fit a
 * window that only has room for one.
 */
import { canonicalJson, sha256HexOf } from '../../identity/canonical.ts';
import { decimalScaled, DEC_SCALE, DEFAULT_SELF_SPENDS, formatScaled, policyHashV2 } from './policy.ts';
import type {
  GroupDecision, GroupReconReport, GuardReason, OutflowAdapter, OutflowApprovalV2, OutflowGroupPolicy, OutflowLeg, ParsedOutflow,
  ReconFindingV2, SpentV2, ValidatedOutflow,
} from './types.ts';

const HOUR = 3_600_000;

export interface EvaluateInput {
  policy: OutflowGroupPolicy;
  leg: OutflowLeg;
  adapter: OutflowAdapter;
  parsed: ParsedOutflow;
  /** Everything counted so far on every leg: validated outflows and live approvals (windowSpentV2). */
  spent: SpentV2[];
  now: string;
  paused?: { because: string | null; since: string | null } | null;
  /** Units of a counted outflow on any leg (its own leg's adapter); needed for the combined budget. */
  unitsOf: (s: SpentV2) => bigint;
}

/** The reference value of `units` of `<ledger>:<asset>`, scaled by 10^18; null without a rate. */
function valueOf(policy: OutflowGroupPolicy, ledger: string, asset: string, units: bigint): bigint | null {
  const r = policy.combined?.rates.find((x) => x.asset === `${ledger}:${asset}`);
  if (!r) return null;
  return (units * decimalScaled(r.price)) / 10n ** BigInt(r.decimals);
}

export async function evaluateGroupOutflow(i: EvaluateInput): Promise<GroupDecision> {
  const { policy, leg, adapter, parsed, now } = i;
  const reasons: GuardReason[] = [...parsed.reasons];
  const no = (code: string, message: string) => reasons.push({ code, message });
  const since = Date.parse(now) - policy.windowHours * HOUR;
  const inWindow = i.spent.filter((s) => Date.parse(s.at) > since);

  if (i.paused) no('guard-paused', `The guard is paused${i.paused.since ? ` since ${i.paused.since}` : ''}${i.paused.because ? ` (${i.paused.because})` : ''}; the owners' quorum must resume it.`);
  if (parsed.account !== leg.account) no('wrong-account', `The transaction spends from ${parsed.account}, not the guarded account ${leg.account}.`);

  let fee = 0n;
  try { fee = adapter.units('native', parsed.fee); } catch (e) { no('bad-fee', (e as Error).message); }
  if (fee > adapter.units('native', leg.maxFee)) no('fee-over-cap', `Fee ${parsed.fee} is over the leg's cap of ${leg.maxFee}.`);

  if (parsed.kind === 'self') {
    const cap = policy.containment.selfSpendsPerWindow ?? DEFAULT_SELF_SPENDS;
    const used = inWindow.filter((s) => s.legId === leg.id && s.self).length;
    if (used + 1 > cap) no('self-spend-cap', `${used} self-spends on this leg in the last ${policy.windowHours} h; the policy allows ${cap}.`);
    if (parsed.outputs.length) no('self-with-outputs', 'A self-spend cannot also pay out.');
  } else {
    if (!parsed.outputs.length) no('no-outputs', 'The transaction pays nothing out and is not a self-spend.');
    const perAsset = new Map<string, bigint>();
    for (const out of parsed.outputs) {
      const listed = leg.destinations.filter((d) => d.address === out.destination);
      if (!listed.length) no('destination-not-allowed', `${out.destination || 'No destination'} is not on the leg's destination list.`);
      else if (!listed.some((d) => d.tag === undefined || d.tag === out.tag)) no('destination-tag', `${out.destination} is allowed only with tag ${listed.map((d) => d.tag).join(' or ')}.`);
      let u = 0n;
      try { u = adapter.units(out.asset, out.amount); } catch (e) { no('bad-amount', (e as Error).message); continue; }
      if (u <= 0n) { no('bad-amount', `The amount ${out.amount} ${out.asset} must be positive.`); continue; }
      perAsset.set(out.asset, (perAsset.get(out.asset) ?? 0n) + u);
    }
    let combinedAdd = 0n;
    for (const [asset, u] of perAsset) {
      const limit = leg.limits.find((l) => l.asset === asset);
      if (!limit) { no('asset-not-allowed', `The leg sets no limit for ${asset}, so it is not paid out.`); continue; }
      if (u > adapter.units(asset, limit.perTx)) no('over-tx-cap', `${asset}: this transaction pays ${u} units, over the per-transaction cap of ${limit.perTx}.`);
      const used = inWindow.filter((s) => s.legId === leg.id && s.asset === asset && !s.self).reduce((n, s) => n + adapter.units(asset, s.amount), 0n);
      if (used + u > adapter.units(asset, limit.perWindow)) no('over-window-cap', `${asset}: with this transaction the leg would pay ${used + u} units in ${policy.windowHours} h, over ${limit.perWindow}.`);
      if (policy.combined) {
        const v = valueOf(policy, leg.ledger, asset, u);
        if (v === null) no('no-rate', `No declared rate for ${leg.ledger}:${asset}.`); else combinedAdd += v;
      }
    }
    if (policy.combined) {
      if (Date.parse(now) >= Date.parse(policy.combined.ratesExpireAt)) no('rates-expired', `The declared rates expired at ${policy.combined.ratesExpireAt}; the owners must amend the policy with current rates before anything but self-spends is co-signed.`);
      const usedValue = combinedUsed(policy, inWindow, i.unitsOf);
      if (usedValue === null) no('no-rate', 'An outflow already counted has no declared rate.');
      else if (usedValue + combinedAdd > decimalScaled(policy.combined.perWindow)) no('over-combined-cap', `Across every leg, ${formatScaled(usedValue + combinedAdd)} ${policy.combined.unit} would leave in ${policy.windowHours} h, over the combined cap of ${policy.combined.perWindow}.`);
    }
  }

  if (reasons.length) return { approved: false, reasons };
  return {
    approved: true,
    approval: {
      kind: 'cappz-outflow-approval/v2', groupId: policy.groupId, policyHash: await policyHashV2(policy), legId: leg.id, ledger: leg.ledger,
      intentHash: parsed.intentHash, account: leg.account, self: parsed.kind === 'self', outputs: parsed.outputs, fee: parsed.fee,
      replay: parsed.replay, expires: parsed.expires, issuedAt: now,
    },
  };
}

/** Reference value already counted in the window across every leg, or null if some counted asset has no rate. */
export function combinedUsed(policy: OutflowGroupPolicy, inWindow: SpentV2[], units: (s: SpentV2) => bigint): bigint | null {
  let n = 0n;
  for (const s of inWindow) {
    if (s.self) continue;
    const v = valueOf(policy, s.ledger, s.asset, units(s));
    if (v === null) return null;
    n += v;
  }
  return n;
}

/** Validated outflows plus approvals that can still reach their ledger. An approval seen on the ledger is counted once. */
export function windowSpentV2(validated: SpentV2[], approvals: OutflowApprovalV2[], seenIntents: Set<string>, live: (a: OutflowApprovalV2) => boolean): SpentV2[] {
  const pending = approvals.filter((a) => !seenIntents.has(a.intentHash) && live(a)).flatMap((a): SpentV2[] =>
    a.self ? [{ at: a.issuedAt, legId: a.legId, ledger: a.ledger, asset: 'native', amount: '0', self: true }] : a.outputs.map((o) => ({ at: a.issuedAt, legId: a.legId, ledger: a.ledger, asset: o.asset, amount: o.amount })));
  return [...validated, ...pending];
}

/** The honest worst case: per leg and asset, the per-leg caps summed into reference value, and the combined cap. */
export function worstCaseLossV2(policy: OutflowGroupPolicy, adapters: (leg: OutflowLeg) => OutflowAdapter) {
  const perLeg = policy.legs.map((leg) => ({ legId: leg.id, ledger: leg.ledger, account: leg.account, limits: leg.limits.map((l) => ({ asset: l.asset, perWindow: l.perWindow })) }));
  let sum: bigint | null = policy.combined ? 0n : null;
  if (policy.combined) for (const leg of policy.legs) for (const l of leg.limits) {
    const v = valueOf(policy, leg.ledger, l.asset, adapters(leg).units(l.asset, l.perWindow));
    if (v === null || sum === null) { sum = null; break; }
    sum += v;
  }
  const combinedCap = policy.combined ? decimalScaled(policy.combined.perWindow) : null;
  const binding = sum !== null && combinedCap !== null ? (sum < combinedCap ? sum : combinedCap) : combinedCap;
  return {
    windowHours: policy.windowHours,
    perLeg,
    unit: policy.combined?.unit ?? null,
    sumOfLegCaps: sum === null ? null : formatScaled(sum),
    combinedCap: policy.combined?.perWindow ?? null,
    /** The most that can leave in one window if a guard and its operators are all taken: min(sum, combined). */
    binding: binding === null ? null : formatScaled(binding),
    note: 'Per-leg caps are enforced on each ledger independently; the combined cap is enforced by the guard across legs. The sum of leg caps is what a guard fault could let through.',
  };
}

// ── Reconciliation ───────────────────────────────────────────────────────────

export interface LegRead { legId: string; txs: ValidatedOutflow[]; complete: boolean; error?: string }

export async function reconcileGroup(policy: OutflowGroupPolicy, approvals: OutflowApprovalV2[], reads: LegRead[]): Promise<GroupReconReport> {
  const approved = new Map(approvals.map((a) => [`${a.legId}|${a.intentHash}`, a]));
  const findings: ReconFindingV2[] = [];
  const spent: SpentV2[] = [];
  const gaps: Array<{ legId: string; message: string }> = [];
  for (const r of reads) {
    const leg = policy.legs.find((l) => l.id === r.legId);
    if (!leg) continue;
    if (r.error) gaps.push({ legId: r.legId, message: `The ledger could not be read: ${r.error}` });
    else if (!r.complete) gaps.push({ legId: r.legId, message: 'The read was cut off; older transactions were not checked.' });
    for (const v of r.txs) {
      const base = { legId: v.legId, txid: v.txid, intentHash: v.intentHash, at: v.at, height: v.height, outputs: v.outputs };
      const matched = v.intentHash !== null && approved.has(`${v.legId}|${v.intentHash}`);
      const count = () => { for (const o of v.outputs) spent.push({ at: v.at, legId: v.legId, ledger: leg.ledger, asset: o.asset, amount: o.amount }); if (v.self && !v.outputs.length) spent.push({ at: v.at, legId: v.legId, ledger: leg.ledger, asset: 'native', amount: '0', self: true }); };
      if (v.delegation && !matched) findings.push({ ...base, state: 'delegation', message: `A delegation was installed or used on the account: ${v.delegation}. Whoever controls the delegate can move funds without the guard.` });
      else if (v.governance && !matched) findings.push({ ...base, state: 'governance-change', message: `The account's control changed without a guard approval: ${v.governance}. Confirm it was a governed change by the recovery quorum.` });
      else if (matched && !v.success) findings.push({ ...base, state: 'failed', message: 'An approved transaction failed; it moved nothing but used its replay slot.' });
      else if (matched) { findings.push({ ...base, state: 'matched', message: 'Matches a recorded approval.' }); count(); }
      else if (!v.success) findings.push({ ...base, state: 'unapproved', message: 'A failed transaction carried a valid signature the guard never approved: the guard is not load-bearing, or a guard key leaked.' });
      else { findings.push({ ...base, state: 'unapproved', message: 'Funds left the vault without a guard approval: the guard is not load-bearing, or a guard key leaked.' }); count(); }
    }
  }
  const body = {
    kind: 'cappz-outflow-reconciliation/v2' as const, groupId: policy.groupId, policyHash: await policyHashV2(policy), checked: findings.length,
    findings, spent, gaps, clean: !gaps.length && findings.every((f) => f.state === 'matched' || f.state === 'failed'),
  };
  return { ...body, reportHash: await sha256HexOf(canonicalJson(body)) };
}

/**
 * Watch-only accounts (no guard of ours): an outflow is fine when an approval from the owner's signed feed matches
 * it, or (without a feed entry) when every output fits the declared allowlist and caps; otherwise `over-baseline`.
 */
export function classifyBaseline(leg: OutflowLeg, adapter: OutflowAdapter, v: ValidatedOutflow, windowSpentOnLeg: SpentV2[], windowHours: number): { state: 'matched' | 'over-baseline'; reasons: string[] } {
  const reasons: string[] = [];
  const since = Date.parse(v.at) - windowHours * HOUR;
  for (const o of v.outputs) {
    if (leg.destinations.length && !leg.destinations.some((d) => d.address === o.destination && (d.tag === undefined || d.tag === o.tag))) reasons.push(`${o.destination} is not on the allowlist`);
    const limit = leg.limits.find((l) => l.asset === o.asset);
    if (leg.limits.length && !limit) { reasons.push(`${o.asset} has no limit`); continue; }
    if (!limit) continue;
    let u: bigint; try { u = adapter.units(o.asset, o.amount); } catch { reasons.push(`unreadable amount ${o.amount}`); continue; }
    if (u > adapter.units(o.asset, limit.perTx)) reasons.push(`${o.asset} ${o.amount} is over the per-transaction cap ${limit.perTx}`);
    const used = windowSpentOnLeg.filter((s) => s.asset === o.asset && Date.parse(s.at) > since && Date.parse(s.at) < Date.parse(v.at)).reduce((n, s) => n + adapter.units(o.asset, s.amount), 0n);
    if (used + u > adapter.units(o.asset, limit.perWindow)) reasons.push(`${o.asset} would exceed the window cap ${limit.perWindow}`);
  }
  return { state: reasons.length ? 'over-baseline' : 'matched', reasons };
}

export { DEC_SCALE };
