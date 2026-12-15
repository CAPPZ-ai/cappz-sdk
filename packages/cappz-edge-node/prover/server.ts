/**
 * 16.21.0 — the world-model prover service: proves alignments with HoTTLean for an edge node's `prove` agent.
 *
 * Keyless: it holds no wallet and no node key, signs nothing and takes no payment. An edge node that sells
 * proofs (agents/prove.ts) sends it the specs after the buyer has paid, polls for the outcome, and signs the
 * proof record itself. Every request carries `Authorization: Bearer <CAPPZ_PROVER_TOKEN>`; /health answers
 * without it and says nothing about any job.
 *
 * It runs where Lean runs: a Linux host (x64 or ARM64) with elan and a HoTTLean checkout with the WorldModels
 * library built. One proof at a time (a 15-field concept takes about 21 GB), a short queue, and a concept over
 * MAX_PROOF_FIELDS is refused before it is queued.
 *
 * Privacy: specs are kept in memory until their outcome has been collected or for RESULT_MS, never logged.
 * The generated Lean file names concepts and fields (no values); it is deleted when the run ends and returned
 * with the outcome so the buyer can re-check it.
 *
 * Runs as main.ts (Deno); this file holds the service itself and runs under Node too (the SDK's tests).
 *
 * Settings (main.ts): CAPPZ_PROVER_TOKEN (required, at least 32 characters), HOTTLEAN_DIR, CAPPZ_PROVER_PORT (8620),
 * CAPPZ_PROVER_HOST (127.0.0.1; a tunnel publishes it), CAPPZ_PROVER_WORKDIR, CAPPZ_PROVER_QUEUE (4),
 * CAPPZ_PROVER_TIMEOUT_S (900).
 */
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { hottleanInfo, MAX_PROOF_FIELDS, provable, proveAlignment, type ProveOutcome } from '../../../src/lib/worldModel/prover.ts';
import type { WorldModelAlignment, WorldModelSpec } from '../../../src/lib/worldModel/types.ts';


export const PROVER_FORMAT = 'cappz-world-model-prover/1';
export const MAX_BODY_BYTES = 512 * 1024;
const RESULT_MS = 60 * 60_000;

export interface ProverSettings { token: string; hottleanDir: string; workDir: string; maxQueue: number; timeoutMs: number }

interface Job {
  id: string;
  state: 'queued' | 'running' | 'done';
  at: number;
  input?: { from: WorldModelSpec; to: WorldModelSpec; alignment: WorldModelAlignment; univalent: boolean };
  outcome?: ProveOutcome;
}

/** Compare without leaking where two strings first differ. */
function sameSecret(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a), y = new TextEncoder().encode(b);
  let d = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) d |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return d === 0;
}

export function createProver(s: ProverSettings, prove: typeof proveAlignment = proveAlignment) {
  if (s.token.length < 32) throw new Error('CAPPZ_PROVER_TOKEN must be at least 32 characters.');
  const jobs = new Map<string, Job>();
  const queue: string[] = [];
  let busy = false;
  const json = (code: number, body: unknown) => new Response(JSON.stringify(body, null, 2), { status: code, headers: { 'content-type': 'application/json; charset=utf-8' } });
  const sweep = () => { for (const [k, j] of jobs) if (j.state === 'done' && Date.now() - j.at > RESULT_MS) jobs.delete(k); };

  async function next(): Promise<void> {
    if (busy) return;
    const id = queue.shift();
    if (!id) return;
    const j = jobs.get(id);
    if (!j?.input) return next();
    busy = true; j.state = 'running';
    const dir = join(s.workDir, id);
    try {
      j.outcome = await prove(j.input.from, j.input.to, j.input.alignment, { univalent: j.input.univalent, hottleanDir: s.hottleanDir, workDir: dir, timeoutMs: s.timeoutMs });
    } catch (e) {
      console.error(`[prover] ${id}: ${(e as Error).message}`);
      j.outcome = { state: 'not-evaluated', because: 'The prover failed before Lean gave a verdict; nothing was decided.', report: null };
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      delete j.input;
      j.state = 'done'; j.at = Date.now(); busy = false;
      console.log(`[prover] ${id} ${j.outcome?.state}`);
    }
    return next();
  }

  return {
    async handle(req: Request): Promise<Response> {
      const url = new URL(req.url);
      const path = url.pathname.replace(/\/$/, '');
      if (path === '/health' && req.method === 'GET') {
        return json(200, { format: PROVER_FORMAT, ok: true, busy, queued: queue.length, maxQueue: s.maxQueue, maxFields: MAX_PROOF_FIELDS });
      }
      const auth = req.headers.get('authorization') ?? '';
      if (!sameSecret(auth, `Bearer ${s.token}`)) return json(401, { error: 'Unauthorized.' });
      sweep();
      if (path === '/info' && req.method === 'GET') return json(200, { format: PROVER_FORMAT, hottlean: await hottleanInfo(s.hottleanDir), maxFields: MAX_PROOF_FIELDS, busy, queued: queue.length, maxQueue: s.maxQueue });
      if (path === '/prove' && req.method === 'POST') {
        const raw = await req.text();
        if (new TextEncoder().encode(raw).length > MAX_BODY_BYTES) return json(413, { error: `At most ${MAX_BODY_BYTES / 1024} KB.` });
        let b: Record<string, unknown>;
        try { b = JSON.parse(raw); } catch { return json(422, { error: 'Send {"from":…,"to":…,"alignment":…,"univalent":false}.' }); }
        for (const k of ['from', 'to', 'alignment'] as const) if (!b?.[k] || typeof b[k] !== 'object' || Array.isArray(b[k])) return json(422, { error: `"${k}" must be a JSON object.` });
        const input = { from: b.from as WorldModelSpec, to: b.to as WorldModelSpec, alignment: b.alignment as WorldModelAlignment, univalent: b.univalent === true };
        const p = await provable(input.from, input.to, input.alignment, { univalent: input.univalent });
        if (!p.ok) return json(422, { error: p.because });
        if (queue.length >= s.maxQueue) return json(429, { error: `The queue is full (${s.maxQueue}); try again later.` });
        const id = crypto.randomUUID();
        jobs.set(id, { id, state: 'queued', at: Date.now(), input });
        queue.push(id);
        queueMicrotask(() => void next());
        return json(202, { id, state: 'queued', position: queue.length });
      }
      const m = /^\/prove\/([0-9a-f-]{36})$/.exec(path);
      if (m && req.method === 'GET') {
        const j = jobs.get(m[1]);
        if (!j) return json(404, { error: 'No such proof here (results are kept for an hour).' });
        if (j.state !== 'done') return json(200, { id: j.id, state: j.state, position: j.state === 'queued' ? queue.indexOf(j.id) + 1 : 0 });
        return json(200, { id: j.id, state: 'done', outcome: j.outcome });
      }
      return json(404, { error: 'GET /health, GET /info, POST /prove, GET /prove/<id>.' });
    },
    /** For tests: wait until the queue is empty. */
    async idle(): Promise<void> { while (busy || queue.length) await new Promise((r) => setTimeout(r, 10)); },
  };
}
