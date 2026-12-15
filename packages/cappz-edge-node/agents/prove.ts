/**
 * The prove agent (16.21.0): proves one world-model alignment in Lean against HoTTLean and returns the proof
 * record signed by this edge node. Paid before the work starts (a proof takes minutes and gigabytes).
 *
 * Lean does not run here. The node sends the specs to a prover service (prover/server.ts, on a Linux host
 * with HoTTLean) named by CAPPZ_PROVER_URL, authenticated with CAPPZ_PROVER_TOKEN; without both, the agent is
 * off. The prover holds no key: this node checks what comes back and signs it (WorldModelAlignmentProved).
 *
 * Trust: `proved` means HoTTLean's typechecker and Lean's kernel accepted the generated file and the axioms it
 * uses are the allowed ones; the record names the HoTTLean commit, library hashes, Lean version and the file
 * (included), so the buyer re-checks it with `lake env lean`. The per-field value maps are established by the
 * deterministic check, which also runs here when the job opens.
 *
 * Before any payment: anything the check cannot prove (not equivalent or refines, univalent on a refinement,
 * a concept over the field limit), a prover that does not answer or whose queue is full, opens no job (422 or
 * 503, nothing due).
 *
 * Privacy: specs are kept in memory until the proof is sent, never on disk here; the prover keeps them in
 * memory until the outcome is collected. If this node restarts after payment and before the work, the job
 * fails with a request to send the same specs again (POST /agents/prove/jobs/<id>/inputs), accepted only when
 * their SHA-256 match the job's.
 */
import { createPaidAgent, defineAgentOffer, type JobStore, type LedgerReader, type XrplNetwork } from '../../../src/lib/agentKit/paidAgent.ts';
import { canonicalJson, sha256HexOf } from '../../../src/lib/identity/canonical.ts';
import { alignmentSha256, specRef } from '../../../src/lib/worldModel/check.ts';
import { MAX_PROOF_FIELDS, PROOF_FORMAT, provable, type ProofRecord } from '../../../src/lib/worldModel/prover.ts';
import type { SpecRef, WorldModelAlignment, WorldModelSpec } from '../../../src/lib/worldModel/types.ts';
import { MAX_BODY_BYTES, readAlignInput } from './align.ts';

// deno-lint-ignore no-explicit-any
type Signed = any;
type Json = (code: number, body: unknown) => Response;

const PENDING_MS = 24 * 60 * 60_000;
const POLL_MS = 5_000;
const WAIT_MS = 30 * 60_000;

export interface ProveDeps {
  network: XrplNetwork;
  payTo: string;
  pow: string;
  publicBase: string;
  nodeKeyHex: string;
  jobDir: string;
  price: number;
  proverUrl: string;
  proverToken: string;
  fileJobStore: (dir: string) => Promise<JobStore>;
  signed: (eventType: string, targetAddress: string, payload: Record<string, unknown>) => Promise<Signed>;
  evidenceFor: (hashes: Iterable<unknown>) => Record<string, unknown>;
  verifyHow: string;
  json: Json;
  fetch?: typeof fetch;
  /** Tests: a ledger to read payments from (the node uses the public XRPL). */
  ledger?: LedgerReader;
  sleep?: (ms: number) => Promise<void>;
}

/** What the job log keeps: references and hashes, never a spec. */
export interface ProveJobInput { from: SpecRef; to: SpecRef; alignmentSha256: string; univalent: boolean; verdict: string; fields: number; bytes: number }

type Inputs = { from: WorldModelSpec; to: WorldModelSpec; alignment: WorldModelAlignment };

export async function createProve(d: ProveDeps) {
  const f = d.fetch ?? fetch;
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const base = d.proverUrl.replace(/\/+$/, '');
  const auth = { authorization: `Bearer ${d.proverToken}` };
  /** Specs waiting for their paid work, by job id; memory only. */
  const pending = new Map<string, { at: number; inputs: Inputs }>();
  const sweep = () => { for (const [k, v] of pending) if (Date.now() - v.at > PENDING_MS) pending.delete(k); };

  async function proverCall(path: string, init?: RequestInit): Promise<{ status: number; body: Record<string, unknown> }> {
    const r = await f(`${base}${path}`, { ...init, headers: { ...auth, 'content-type': 'application/json', ...(init?.headers ?? {}) }, signal: AbortSignal.timeout(60_000) });
    return { status: r.status, body: await r.json().catch(() => ({})) as Record<string, unknown> };
  }

  const agent = createPaidAgent({
    offer: defineAgentOffer({
      name: 'CAPPZ world-model alignment proof',
      description: `Proves a world-model alignment in Lean against HoTTLean and returns the proof record signed by CAPPZ edge node ${d.nodeKeyHex.slice(0, 16)}…: for an equivalent alignment, that the two record types are equivalent (and with univalent, equal by set univalence); for a refining one, that the detailed record splits into what the other side sees plus what it drops, and that part embeds into the other side's record. Includes the Lean file, the HoTTLean commit and library hashes and the axioms used, so you re-check it yourself. At most ${MAX_PROOF_FIELDS} fields per concept; specs never stored. Paid before the work starts; a proof takes from seconds to a few minutes.`,
      payTo: d.payTo, network: d.network, currency: 'XRP', price: d.price,
      stages: [
        { label: 'Paid to start', kind: 'upfront', share: 1 },
        { label: 'Proof', kind: 'completion', share: 0, deliverable: 'Signed proof record and Lean file (JSON)' },
      ],
    }),
    store: await d.fileJobStore(d.jobDir),
    ...(d.ledger ? { ledger: d.ledger } : {}),
    work: async ({ jobId, input }) => {
      const x = input as ProveJobInput;
      const p = pending.get(jobId);
      if (!p) throw new Error(`This node does not keep world-model specs, and this job's were lost (the agents restarted after payment). Send the same specs again: POST ${d.publicBase}/prove/jobs/${jobId}/inputs {"input":{"from":…,"to":…,"alignment":…}}; nothing more is due.`);
      const sent = await proverCall('/prove', { method: 'POST', body: JSON.stringify({ ...p.inputs, univalent: x.univalent }) });
      if (sent.status !== 202) throw new Error(`The prover did not take the job (${sent.status}): ${String(sent.body.error ?? '')} It is retried; nothing more is due.`);
      const id = String(sent.body.id);
      const t0 = Date.now();
      let outcome: Record<string, unknown> | null = null;
      while (Date.now() - t0 < WAIT_MS) {
        await sleep(POLL_MS);
        const r = await proverCall(`/prove/${id}`).catch(() => null);
        if (r?.status === 200 && r.body.state === 'done') { outcome = r.body.outcome as Record<string, unknown>; break; }
        if (r?.status === 404) break;
      }
      if (!outcome) throw new Error('The prover gave no outcome in time. It is retried; nothing more is due.');
      if (outcome.state === 'not-evaluated' || !outcome.record) throw new Error(`Lean gave no verdict (${String(outcome.because ?? (outcome.record as ProofRecord | undefined)?.because ?? '')}). It is retried; nothing more is due.`);
      const record = outcome.record as ProofRecord;
      const source = String(outcome.source ?? '');
      // What comes back must be about this job's inputs, and the file must be the one the record names.
      if (record.format !== PROOF_FORMAT || record.alignmentSha256 !== x.alignmentSha256 || record.from.sha256 !== x.from.sha256 || record.to.sha256 !== x.to.sha256) throw new Error('The prover answered about other inputs; not signed. It is retried.');
      if (await sha256HexOf(source) !== record.lean.sourceSha256) throw new Error('The prover\'s Lean file does not match its record; not signed. It is retried.');
      if (record.state !== 'proved' && record.state !== 'rejected') throw new Error('Lean gave no verdict. It is retried; nothing more is due.');
      const signed = await d.signed('WorldModelAlignmentProved', `${d.pow}/align/${x.alignmentSha256}/proof`, {
        jobId, state: record.state, because: record.because, verdict: x.verdict, univalent: x.univalent,
        from: x.from, to: x.to, alignmentSha256: x.alignmentSha256,
        proof: record, proofSha256: await sha256HexOf(canonicalJson(record)),
        trust: { checked: true, signedBy: d.nodeKeyHex, proved: record.state === 'proved' },
        specsStored: false,
      });
      pending.delete(jobId);
      return { proof: signed, lean: { file: record.lean.file, source }, ...d.evidenceFor([signed.payload.signerDeclaration]), verify: d.verifyHow, recheck: record.recheck };
    },
  });

  /** The checks before a job exists (so before any payment). */
  async function open(body: unknown, bytes: number): Promise<{ code: number; body: unknown }> {
    const r = readAlignInput(body);
    if (typeof r === 'string') return { code: 422, body: { error: r } };
    const univalent = (body as { input?: { univalent?: unknown } }).input?.univalent === true;
    const p = await provable(r.from, r.to, r.alignment, { univalent });
    if (!p.ok) return { code: 422, body: { error: `Not provable, so nothing was opened and nothing is due: ${p.because}`, report: p.report } };
    const h = await f(`${base}/health`, { signal: AbortSignal.timeout(10_000) }).then((x) => x.json()).catch((e) => {
      // 16.21.1: say why, once per failure, so a blocked route (an outbound firewall rule) is visible in the node's log.
      console.warn(`[agents] prove: the prover at ${base} did not answer /health: ${(e as Error).message}${(e as Error).cause ? ` (${String((e as { cause?: unknown }).cause)})` : ''}`);
      return null;
    }) as { ok?: boolean; queued?: number; maxQueue?: number } | null;
    if (!h?.ok) return { code: 503, body: { error: 'The prover is not answering right now; nothing was opened and nothing is due. Try again later.' } };
    if ((h.queued ?? 0) >= (h.maxQueue ?? 1)) return { code: 503, body: { error: 'The prover\'s queue is full; nothing was opened and nothing is due. Try again in a few minutes.' } };
    sweep();
    const input: ProveJobInput = { from: p.report.from, to: p.report.to, alignmentSha256: p.report.alignmentSha256, univalent, verdict: p.report.verdict, fields: p.fields, bytes };
    const opened = await agent.openJob(input);
    pending.set(opened.job.jobId, { at: Date.now(), inputs: { from: r.from, to: r.to, alignment: r.alignment } });
    return { code: 200, body: opened };
  }

  /** Send the same specs again for a paid job whose specs this node lost; accepted only when the hashes match. */
  async function resupply(jobId: string, body: unknown): Promise<{ code: number; body: unknown }> {
    const job = (await agent.jobs()).find((j) => j.jobId === jobId);
    if (!job) return { code: 404, body: { error: 'No such job.' } };
    const x = job.input as ProveJobInput;
    const r = readAlignInput(body);
    if (typeof r === 'string') return { code: 422, body: { error: r } };
    const [a, b, c] = await Promise.all([specRef(r.from), specRef(r.to), alignmentSha256(r.alignment)]);
    if (a.sha256 !== x.from.sha256 || b.sha256 !== x.to.sha256 || c !== x.alignmentSha256) return { code: 422, body: { error: 'These are not the specs and alignment this job was opened with (their SHA-256 differ).' } };
    pending.set(jobId, { at: Date.now(), inputs: { from: r.from, to: r.to, alignment: r.alignment } });
    return { code: 200, body: { ok: true, next: `The work runs again within a minute; or POST ${d.publicBase}/prove/jobs/${jobId}/retry.` } };
  }

  let ticking = false;
  return {
    agent,
    howToUse: `cappz-market hire ${d.publicBase}/prove --input @prove-input.json --max ${d.price} (the file holds {"from":<spec>,"to":<spec>,"alignment":<alignment>,"univalent":false}) — or POST /jobs {"input":{…}} → pay stage 0 → GET /jobs/<id>/stages/1/result when the proof is done. Check first, free: cappz-market align. Re-check the result with lake env lean in a HoTTLean checkout at the recorded commit.`,
    validate: () => 'Send {"input":{"from":…,"to":…,"alignment":…,"univalent":false}} to /prove/jobs.',
    /** Its own timer: a proof can take minutes, and the node's shared tick must not wait for it. */
    async tick(): Promise<void> { if (ticking) return; ticking = true; try { await agent.tick(); } finally { ticking = false; } },
    /** POST <base>/prove/jobs and POST <base>/prove/jobs/<id>/inputs; null for every other path. */
    async route(req: Request, url: URL): Promise<Response | null> {
      const path = url.pathname.replace(/\/$/, '');
      const m = /^\/agents\/prove\/jobs\/(job-[0-9a-f]{16})\/inputs$/.exec(path);
      if ((path !== '/agents/prove/jobs' && !m) || req.method !== 'POST') return null;
      if (Number(req.headers.get('content-length') ?? 0) > MAX_BODY_BYTES) return d.json(413, { error: `The specs and alignment together are limited to ${MAX_BODY_BYTES / 1024} KB.` });
      const raw = await req.text();
      const bytes = new TextEncoder().encode(raw).length;
      if (bytes > MAX_BODY_BYTES) return d.json(413, { error: `The specs and alignment together are limited to ${MAX_BODY_BYTES / 1024} KB.` });
      let body: unknown = null; try { body = JSON.parse(raw); } catch { /* answered below */ }
      const r = m ? await resupply(m[1], body) : await open(body, bytes);
      return d.json(r.code, r.body);
    },
  };
}
