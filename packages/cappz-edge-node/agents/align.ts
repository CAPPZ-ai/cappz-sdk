/**
 * The align agent (16.19.0): checks one world-model alignment between two agents' specs with the SDK's
 * deterministic check (src/lib/worldModel) and returns the report signed by this edge node. Pay on completion.
 *
 * Trust: the report says what the check established over the specs as given (`checked`); the signature adds
 * who ran it, with which checker version, and when (`node-signed`). It is not a proof: the Lean proof level
 * runs on a Linux host with HoTTLean (tools/wm-prove.ts), never here. Anyone with the same specs and
 * alignment recomputes the report with `cappz-market align` and compares its SHA-256.
 *
 * Privacy: world-model specs describe a business, so they are checked when the job opens and never kept.
 * The job log holds only the specs' and the alignment's ids, versions and SHA-256 and the scope; the
 * report waits in memory until the work signs it (normally the same instant; a restart in between loses
 * it, and the buyer opens a new job). The signed report names concepts and fields (no values) and is the
 * job's result, kept like every result until it is paid for. Nothing here logs a spec.
 *
 * Before any payment: a body over MAX_BODY_BYTES (413), a malformed spec or alignment, an alignment that
 * names another version of either spec, or a scope naming an unknown concept opens no job (422, with the
 * free report saying why).
 */
import { createPaidAgent, defineAgentOffer, SCHEDULE_PRESETS, type JobStore, type XrplNetwork } from '../../../src/lib/agentKit/paidAgent.ts';
import { canonicalJson, sha256HexOf } from '../../../src/lib/identity/canonical.ts';
import { checkAlignment, CHECKER_VERSION } from '../../../src/lib/worldModel/check.ts';
import { ALIGNMENT_FORMAT, REPORT_FORMAT, SPEC_FORMAT, type AlignmentReport, type SpecRef, type WorldModelAlignment, type WorldModelSpec } from '../../../src/lib/worldModel/types.ts';

// deno-lint-ignore no-explicit-any
type Signed = any;
type Json = (code: number, body: unknown) => Response;

/** Both specs, the alignment and the scope together. */
export const MAX_BODY_BYTES = 512 * 1024;
const PENDING_MS = 60 * 60_000;
const MAX_SCOPE = 200;

export interface AlignDeps {
  network: XrplNetwork;
  payTo: string;
  pow: string;
  publicBase: string;
  nodeKeyHex: string;
  jobDir: string;
  price: number;
  fileJobStore: (dir: string) => Promise<JobStore>;
  signed: (eventType: string, targetAddress: string, payload: Record<string, unknown>) => Promise<Signed>;
  evidenceFor: (hashes: Iterable<unknown>) => Record<string, unknown>;
  verifyHow: string;
  json: Json;
}

/** What the job log keeps: references and hashes, never a spec or the report. */
export interface AlignJobInput { from: SpecRef; to: SpecRef; alignmentSha256: string; scope: string[] | null; bytes: number; ref: string }

const recheckHow = 'cappz-market align --from @from.json --to @to.json --alignment @alignment.json [--scope …], then compare the SHA-256 of the canonical JSON of the report (without the "next" field) with reportSha256.';

/** Read {"input":{from,to,alignment,scope?}}; a string with the reason when it is not that shape. */
export function readAlignInput(body: unknown): { from: WorldModelSpec; to: WorldModelSpec; alignment: WorldModelAlignment; scope: string[] | undefined } | string {
  const i = (body as { input?: Record<string, unknown> } | null)?.input;
  if (!i || typeof i !== 'object') return 'Send {"input":{"from":<your world-model spec>,"to":<the other spec>,"alignment":<the alignment>,"scope":["conceptId",…]}} (scope optional).';
  for (const k of ['from', 'to', 'alignment'] as const) if (!i[k] || typeof i[k] !== 'object' || Array.isArray(i[k])) return `"${k}" must be a JSON object (${k === 'alignment' ? ALIGNMENT_FORMAT : SPEC_FORMAT}). Without an alignment, get a free proposal first: cappz-market align --from @from.json --to @to.json`;
  let scope: string[] | undefined;
  if (i.scope !== undefined) {
    if (!Array.isArray(i.scope) || i.scope.some((s) => typeof s !== 'string' || !s) || i.scope.length > MAX_SCOPE) return `"scope" must be a list of at most ${MAX_SCOPE} concept ids of the "from" spec.`;
    scope = i.scope as string[];
  }
  return { from: i.from as WorldModelSpec, to: i.to as WorldModelSpec, alignment: i.alignment as WorldModelAlignment, scope };
}

/** The report's fingerprint: canonical JSON, so anyone recomputing it gets the same bytes. */
export const reportSha256 = (r: AlignmentReport) => sha256HexOf(canonicalJson(r));

export async function createAlign(d: AlignDeps) {
  /** Reports waiting for their work to sign them, by a random reference; memory only. */
  const pending = new Map<string, { at: number; report: AlignmentReport }>();
  const sweep = () => { for (const [k, v] of pending) if (Date.now() - v.at > PENDING_MS) pending.delete(k); };

  const agent = createPaidAgent({
    offer: defineAgentOffer({
      name: 'CAPPZ world-model alignment check',
      description: `Checks whether two agents' world models mean the same thing for an interaction, and returns the report signed by CAPPZ edge node ${d.nodeKeyHex.slice(0, 16)}…: equivalent, refines (one direction), partial (only the listed fields are usable) or incompatible, per concept and overall, by stated meaning ids and exact unit factors, never by labels; every finding with its reason; the SHA-256 of both specs, of the alignment and of the report. The specs are checked when the job opens and never stored. Check version ${CHECKER_VERSION}; anyone recomputes the same report with cappz-market align. Up to ${MAX_BODY_BYTES / 1024} KB. Pay on completion.`,
      payTo: d.payTo, network: d.network, currency: 'XRP', price: d.price,
      stages: SCHEDULE_PRESETS['on-completion'].stages.map((s) => ({ ...s, deliverable: 'Signed alignment report (JSON)' })),
    }),
    store: await d.fileJobStore(d.jobDir),
    work: async ({ jobId, input }) => {
      const x = input as AlignJobInput;
      const p = pending.get(x.ref);
      if (!p) throw new Error('This node does not keep world-model specs, and this job\'s report was lost (the agents restarted before it was signed). Open a new job with the specs.');
      const sha = await reportSha256(p.report);
      const report = await d.signed('WorldModelAlignmentChecked', `${d.pow}/align/${x.alignmentSha256}`, {
        jobId, verdict: p.report.verdict, direction: p.report.direction,
        from: x.from, to: x.to, alignmentSha256: x.alignmentSha256, scope: p.report.scope,
        report: p.report, reportSha256: sha,
        trust: { checked: true, signedBy: d.nodeKeyHex, proved: null },
        checker: p.report.checker, specsStored: false, recheck: recheckHow,
      });
      pending.delete(x.ref);
      return { report, ...d.evidenceFor([report.payload.signerDeclaration]), verify: d.verifyHow };
    },
  });

  const formats = () => ({ spec: SPEC_FORMAT, alignment: ALIGNMENT_FORMAT, report: REPORT_FORMAT, checker: { name: 'cappz-world-model-check', version: CHECKER_VERSION }, maxBytes: MAX_BODY_BYTES, maxScope: MAX_SCOPE, docs: 'https://github.com/CAPPZ-ai/cappz-sdk/blob/main/skills/aligning-agent-world-models/SKILL.md' });

  /** Every check that runs before a job exists (so before any payment). */
  async function open(body: unknown, bytes: number): Promise<{ code: number; body: unknown }> {
    const r = readAlignInput(body);
    if (typeof r === 'string') return { code: 422, body: { error: r, ...formats() } };
    let report: AlignmentReport;
    try { report = await checkAlignment(r.from, r.to, r.alignment, { scope: r.scope }); }
    catch (e) { console.error(`[agents] align: check failed: ${(e as Error).message}`); return { code: 422, body: { error: 'These inputs could not be checked; nothing was opened and nothing is due. Check them locally with cappz-market align.' } }; }
    if (report.verdict === 'not-evaluated') return { code: 422, body: { error: `Not checked, so nothing was opened and nothing is due: ${report.because}`, report } };
    sweep();
    const ref = crypto.randomUUID();
    pending.set(ref, { at: Date.now(), report });
    const input: AlignJobInput = { from: report.from, to: report.to, alignmentSha256: report.alignmentSha256, scope: r.scope ?? null, bytes, ref };
    return { code: 200, body: await agent.openJob(input) };
  }

  return {
    agent,
    howToUse: `cappz-market hire ${d.publicBase}/align --input @align-input.json --max ${d.price} (the file holds {"from":<spec>,"to":<spec>,"alignment":<alignment>,"scope":[…]}) — or POST /jobs {"input":{…}} → pay the stage shown → GET /jobs/<id>/stages/0/result. The same check is free and local with cappz-market align; this one is signed by the node. Formats: GET ${d.publicBase}/align/formats`,
    validate: () => 'Send {"input":{"from":…,"to":…,"alignment":…}} to /align/jobs.',
    /** POST <base>/align/jobs and GET <base>/align/formats; null for every other path (the generic routes serve them). */
    async route(req: Request, url: URL): Promise<Response | null> {
      if (url.pathname === '/agents/align/formats' && req.method === 'GET') return d.json(200, formats());
      if (url.pathname.replace(/\/$/, '') !== '/agents/align/jobs' || req.method !== 'POST') return null;
      if (Number(req.headers.get('content-length') ?? 0) > MAX_BODY_BYTES) return d.json(413, { error: `The specs and alignment together are limited to ${MAX_BODY_BYTES / 1024} KB.` });
      const raw = await req.text();
      const bytes = new TextEncoder().encode(raw).length;
      if (bytes > MAX_BODY_BYTES) return d.json(413, { error: `The specs and alignment together are limited to ${MAX_BODY_BYTES / 1024} KB.` });
      let body: unknown = null; try { body = JSON.parse(raw); } catch { /* answered by open */ }
      const r = await open(body, bytes);
      return d.json(r.code, r.body);
    },
  };
}
