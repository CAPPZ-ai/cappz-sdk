/**
 * COPE node crystallized.
 * Node ID: v16-10-00-outflow-guard-service
 * Provenance: m/44'/144'/100'/principles/cope/v1#marketplace
 * governingPrinciple: m/44'/144'/100'/principles/cope/v1
 *
 * The guard's operations over a vault group, with every ledger read and the key seed injected so the same code
 * runs on the edge node and in tests:
 *
 * - guardIdentities: each leg's guard as its ledger names it (what the owners put in the signer list / script).
 * - setupStatus: per leg, is the guard load-bearing (the reader's facts, the adapter's rules).
 * - decideCosign: read the leg's state, parse the exact bytes, count every leg's window (validated outflows plus
 *   live approvals), apply the policy, and only then sign. The caller records the approval before it hands out the
 *   signature, and runs one decision at a time per group.
 * - containmentFor: which of the owners' triggers new findings fire.
 */
import { evaluateGroupOutflow, windowSpentV2 } from './core.ts';
import { ledgerById, type LedgerDef, type LedgerFamily } from './ledgers.ts';
import type {
  ContainmentTrigger, GroupDecision, GroupReconReport, GuardKeyInfo, LedgerContext, LedgerReader, OutflowAdapter, OutflowApprovalV2,
  OutflowGroupPolicy, OutflowLeg, ParsedOutflow, ReconFindingV2, SetupCheck, SpentV2,
} from './types.ts';
import { DEFAULT_TRIGGERS } from './policy.ts';

export interface GuardDeps {
  adapters: Partial<Record<LedgerFamily, OutflowAdapter>>;
  /** A reader for a ledger, or null when this node has no endpoint for it. */
  readers: (ledger: LedgerDef) => LedgerReader | null;
  /** The leg's 32-byte guard seed (guardSeed with the node's secret). */
  seed: (groupId: string, ledger: string, legId: string) => Promise<Uint8Array>;
}

export interface LegBinding { leg: OutflowLeg; ledger: LedgerDef; adapter: OutflowAdapter; reader: LedgerReader | null }

export function bindLeg(d: GuardDeps, policy: OutflowGroupPolicy, legId: string): LegBinding {
  const leg = policy.legs.find((l) => l.id === legId);
  if (!leg) throw new Error(`No leg ${legId} in this policy.`);
  const ledger = ledgerById(leg.ledger);
  if (!ledger) throw new Error(`Unknown ledger ${leg.ledger}.`);
  const adapter = d.adapters[ledger.family];
  if (!adapter) throw new Error(`${ledger.family} legs are not offered here.`);
  return { leg, ledger, adapter, reader: d.readers(ledger) };
}

export async function guardIdentities(d: GuardDeps, policy: OutflowGroupPolicy): Promise<Array<{ legId: string; ledger: string; account: string; guard: GuardKeyInfo }>> {
  const out = [];
  for (const leg of policy.legs) {
    const b = bindLeg(d, policy, leg.id);
    out.push({ legId: leg.id, ledger: leg.ledger, account: leg.account, guard: await b.adapter.guardIdentity(await d.seed(policy.groupId, leg.ledger, leg.id), b.ledger) });
  }
  return out;
}

export async function setupStatus(d: GuardDeps, policy: OutflowGroupPolicy): Promise<Array<{ legId: string; ledger: string; guard: string; check: SetupCheck }>> {
  const out = [];
  for (const leg of policy.legs) {
    const b = bindLeg(d, policy, leg.id);
    const guard = await b.adapter.guardIdentity(await d.seed(policy.groupId, leg.ledger, leg.id), b.ledger);
    let check: SetupCheck;
    if (!b.reader) check = { state: 'unknown', findings: [{ code: 'no-reader', blocking: true, message: `This node has no endpoint for ${b.ledger.label}.` }] };
    else {
      try { check = b.adapter.checkSetup(leg, b.ledger, guard, await b.reader.setupFacts(leg)); } catch (e) { check = { state: 'unknown', findings: [{ code: 'unread', blocking: true, message: (e as Error).message }] }; }
    }
    out.push({ legId: leg.id, ledger: leg.ledger, guard: guard.id, check });
  }
  return out;
}

/** Units of a counted outflow with its own leg's adapter. */
export const unitsOfFor = (d: GuardDeps) => (s: SpentV2): bigint => {
  const l = ledgerById(s.ledger);
  const a = l ? d.adapters[l.family] : undefined;
  if (!a) throw new Error(`No adapter for ${s.ledger}.`);
  return a.units(s.asset, s.amount);
};

export interface CosignRequest {
  policy: OutflowGroupPolicy;
  legId: string;
  unsigned: unknown;
  approvals: OutflowApprovalV2[];
  /** The latest reconciliation's counted outflows (validated, every leg). */
  recon: Pick<GroupReconReport, 'spent' | 'findings'> | null;
  /** The last known state of every leg (from the watch), to judge whether other legs' approvals are still live. Missing = live. */
  contexts: Map<string, LedgerContext>;
  paused: { because: string | null; since: string | null } | null;
  now: string;
}

export interface CosignResult { decision: GroupDecision; parsed: ParsedOutflow | null; context: LedgerContext | null; signature?: Record<string, unknown> }

export async function decideCosign(d: GuardDeps, r: CosignRequest): Promise<CosignResult> {
  const b = bindLeg(d, r.policy, r.legId);
  if (!b.reader) return { decision: { approved: false, reasons: [{ code: 'no-reader', message: `This node cannot read ${b.ledger.label} right now, so it cannot check the transaction against the ledger.` }] }, parsed: null, context: null };
  const ctx = await b.reader.context(b.leg);
  // The leg's approvals that can still reach the ledger: UTXO ledgers refuse to sign the same inputs twice.
  ctx.liveApprovals = r.approvals.filter((a) => a.legId === b.leg.id && b.adapter.approvalLive(a, ctx));
  const parsed = await b.adapter.parse(b.leg, b.ledger, r.unsigned, ctx);
  // An approval already on its ledger is counted through the reconciliation's spent (once), not again as pending.
  const seenIntents = new Set((r.recon?.findings ?? []).filter((f) => f.intentHash).map((f) => f.intentHash as string));
  const contexts = new Map(r.contexts); contexts.set(b.leg.id, ctx);
  const live = (a: OutflowApprovalV2) => {
    const c = contexts.get(a.legId);
    if (!c) return true;
    const leg = r.policy.legs.find((l) => l.id === a.legId);
    const l = leg ? ledgerById(leg.ledger) : null;
    const ad = l ? d.adapters[l.family] : undefined;
    return ad ? ad.approvalLive(a, c) : true;
  };
  const spent = windowSpentV2(r.recon?.spent ?? [], r.approvals, seenIntents, live);
  const decision = await evaluateGroupOutflow({ policy: r.policy, leg: b.leg, adapter: b.adapter, parsed, spent, now: r.now, paused: r.paused, unitsOf: unitsOfFor(d) });
  if (!decision.approved) return { decision, parsed, context: ctx };
  const signature = await b.adapter.cosign(b.leg, b.ledger, r.unsigned, parsed, await d.seed(r.policy.groupId, b.leg.ledger, b.leg.id));
  return { decision, parsed, context: ctx, signature };
}

/** Which of the owners' triggers these new findings and gaps fire (each once). */
export function containmentFor(policy: OutflowGroupPolicy, findings: ReconFindingV2[], gaps: Array<{ legId: string }>): ContainmentTrigger[] {
  const triggers = new Set(policy.containment.triggers.length ? policy.containment.triggers : DEFAULT_TRIGGERS);
  const fired = new Set<ContainmentTrigger>();
  for (const f of findings) {
    if (f.state === 'unapproved' && triggers.has('unapproved')) fired.add('unapproved');
    if (f.state === 'delegation' && triggers.has('delegation')) fired.add('delegation');
    if (f.state === 'governance-change' && triggers.has('governance-change')) fired.add('governance-change');
  }
  if (gaps.length && triggers.has('gap')) fired.add('gap');
  return [...fired];
}
