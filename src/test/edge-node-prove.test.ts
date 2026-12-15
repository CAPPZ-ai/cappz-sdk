// @vitest-environment node
/**
 * 16.21.0 — the prove agent and the prover service: what is refused before any payment, that the prover
 * answers nothing without its token, that work starts only after the upfront payment, that the node signs
 * only an outcome about this job's inputs whose Lean file matches the record, and that lost specs are
 * accepted again only when their hashes match. Lean itself is replaced by a stub (the real runs are in
 * the proof records of the skill's examples).
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { signEdgeTx } from '../lib/functions/edgeJobs';
import { canonicalJson } from '../lib/identity/canonical';
import { createProve } from '../../packages/cappz-edge-node/agents/prove';
import { createProver } from '../../packages/cappz-edge-node/prover/server';
import type { JobEvent, JobStore, LedgerTx } from '../lib/agentKit/paidAgent';
import { sha256HexOf } from '../lib/identity/canonical';
import { alignmentSha256, specRef } from '../lib/worldModel/check';
import { MAX_PROOF_FIELDS, PROOF_FORMAT, provable, type ProveOutcome } from '../lib/worldModel/prover';
import type { WorldModelAlignment, WorldModelSpec } from '../lib/worldModel/types';

const ex = (f: string) => JSON.parse(readFileSync(resolve(__dirname, '../../skills/aligning-agent-world-models/examples', f), 'utf8'));
const from = ex('supplier.json'), to = ex('procurement.json'), alignment = ex('alignment.json');
const plant = ex('plant.json'), dispatch = ex('dispatch.json'), refining = ex('alignment-dispatch.json');
const TOKEN = 't'.repeat(40);
const PAY_TO = 'rN7n7otQDd6FczFgLdSqtcsAUxDkw6fzRH';

function memoryStore(): JobStore & { log: JobEvent[] } {
  const log: JobEvent[] = []; const results = new Map<string, Uint8Array>();
  return {
    log,
    async append(e) { log.push(e); }, async events() { return [...log]; }, async eventsFor(id) { return log.filter((e) => e.jobId === id); },
    async paymentUsed(h) { return log.some((e) => e.type === 'StagePaid' && e.txHash === h); },
    async putResult(j, s, b) { results.set(`${j}-${s}`, b); }, async getResult(j, s) { return results.get(`${j}-${s}`) ?? null; },
  };
}

/** A stand-in for Lean: proves (or rejects) after the real check, with a file whose hash the record names. */
function stubProve(state: 'proved' | 'rejected' = 'proved', tamper = false) {
  const calls: string[] = [];
  const fn = async (f: WorldModelSpec, t: WorldModelSpec, a: WorldModelAlignment, o: { univalent?: boolean }): Promise<ProveOutcome> => {
    const p = await provable(f, t, a, o);
    if (!p.ok) return { state: 'not-evaluated', because: p.because, report: p.report };
    calls.push(p.report.alignmentSha256);
    const source = `-- stub certificate for ${p.report.alignmentSha256}\n`;
    return {
      state, source: tamper ? source + 'changed' : source, log: null,
      record: {
        format: PROOF_FORMAT, state, because: state, from: p.report.from, to: p.report.to, alignmentSha256: p.report.alignmentSha256, reportSha256: 'r',
        statement: 's', lean: { file: 'x.lean', sourceSha256: await sha256HexOf(source), version: 'Lean (stub)', toolchain: 'stub', seconds: 0, exitCode: 0 },
        hottlean: { commit: 'c'.repeat(40), library: 'WorldModels.Equiv', librarySha256: 'l', libraries: [] }, declarations: [], checkedAt: new Date().toISOString(), recheck: 'lake env lean x.lean',
      },
    };
  };
  return { fn: fn as never, calls };
}

async function setup(opts: { prover?: ReturnType<typeof createProver> | null; paid?: boolean } = {}) {
  const prover = opts.prover === undefined ? createProver({ token: TOKEN, hottleanDir: '/nowhere', workDir: '/tmp/cappz-prover-test', maxQueue: 2, timeoutMs: 1000 }, stubProve().fn) : opts.prover;
  const store = memoryStore();
  const signedCalls: Array<{ eventType: string; targetAddress: string; payload: Record<string, unknown> }> = [];
  const json = (code: number, body: unknown) => new Response(JSON.stringify(body), { status: code, headers: { 'content-type': 'application/json' } });
  const payments: LedgerTx[] = [];
  const pv = await createProve({
    network: 'testnet', payTo: PAY_TO, pow: PAY_TO, publicBase: 'https://node.test/agents', nodeKeyHex: 'ab'.repeat(32),
    jobDir: '/jobs', price: 0.5, proverUrl: 'https://prover.test', proverToken: TOKEN, fileJobStore: async () => store,
    signed: async (eventType, targetAddress, payload) => { signedCalls.push({ eventType, targetAddress, payload }); return { eventType, targetAddress, payload, txHash: 'x' }; },
    evidenceFor: () => ({}), verifyHow: 'test', json,
    fetch: (async (u: string, init?: RequestInit) => {
      if (!prover) throw new Error('down');
      const r = await prover.handle(new Request(u, init));
      await prover.idle();
      return r;
    }) as typeof fetch,
    sleep: async () => undefined,
    ledger: { incoming: async () => payments, tx: async (_n, h) => payments.find((p) => p.hash === h)! },
  });
  const post = async (path: string, body: unknown) => {
    const u = `https://node.test/agents/prove${path}`;
    const r = await pv.route(new Request(u, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) }), new URL(u));
    return { status: r!.status, body: await r!.json() as Record<string, unknown> };
  };
  const pay = (tag: number, drops = '500000') => payments.push({ hash: `H${payments.length}`.padEnd(64, '0'), network: 'testnet', validated: true, result: 'tesSUCCESS', ledgerIndex: 1, type: 'Payment', account: 'rBuyer', destination: PAY_TO, deliveredDrops: drops, deliveredIssued: null, destinationTag: tag, fields: {}, memos: [], closeTime: null, checkedAt: new Date().toISOString() });
  return { pv, prover, store, signedCalls, post, pay };
}

describe('prover service', () => {
  it('answers /health without a token, and nothing else', async () => {
    const p = createProver({ token: TOKEN, hottleanDir: '/x', workDir: '/tmp/x', maxQueue: 1, timeoutMs: 1 }, stubProve().fn);
    expect((await p.handle(new Request('https://p/health'))).status).toBe(200);
    expect((await p.handle(new Request('https://p/prove', { method: 'POST', body: '{}' }))).status).toBe(401);
    expect((await p.handle(new Request('https://p/prove', { method: 'POST', body: '{}', headers: { authorization: `Bearer ${'u'.repeat(40)}` } }))).status).toBe(401);
    expect(() => createProver({ token: 'short', hottleanDir: '/x', workDir: '/x', maxQueue: 1, timeoutMs: 1 })).toThrow(/at least 32/);
  });

  it('refuses a concept over the field limit before queueing it', async () => {
    const fields = Array.from({ length: MAX_PROOF_FIELDS + 1 }, (_, i) => ({ id: `f${i}`, type: 'string', commitments: [`v:m/${i}`], required: true }));
    const mk = (id: string): WorldModelSpec => ({ format: 'cappz-world-model/1', id, version: '1', vocabularies: { v: 'example/v@1' }, concepts: [{ id: 'C', commitments: ['v:c'], fields }] } as never);
    const a = mk('a'), b = mk('b');
    const al = { format: 'cappz-world-model-alignment/1', from: await specRef(a), to: await specRef(b), concepts: [{ from: 'C', to: 'C', fields: fields.map((f) => ({ from: f.id, to: f.id })) }] } as WorldModelAlignment;
    const p = await provable(a, b, al);
    expect(p).toMatchObject({ ok: false, because: expect.stringMatching(/at most 15 per concept/) });
    expect(await alignmentSha256(al)).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('edge node prove agent', () => {
  it('refuses before any job exists: not provable, univalent on a refinement, prover down', async () => {
    const { post, store } = await setup();
    const partial = await post('/jobs', { input: { from: { ...from, version: '9' }, to, alignment } });
    expect(partial.status).toBe(422);
    expect(String(partial.body.error)).toMatch(/nothing is due/);
    expect((await post('/jobs', { input: { from: plant, to: dispatch, alignment: refining, univalent: true } })).status).toBe(422);
    expect(store.log).toHaveLength(0);
    const down = await setup({ prover: null });
    expect((await down.post('/jobs', { input: { from, to, alignment } })).status).toBe(503);
    expect(down.store.log).toHaveLength(0);
  });

  it('works only after the upfront payment, and signs the outcome about this job', async () => {
    const { pv, post, store, signedCalls, pay } = await setup();
    const opened = await post('/jobs', { input: { from: plant, to: dispatch, alignment: refining } });
    expect(opened.status).toBe(200);
    const logged = JSON.stringify(store.log);
    for (const c of plant.concepts) for (const f of c.fields) expect(logged).not.toContain(`"${f.id}"`);
    await pv.tick();
    expect(signedCalls).toHaveLength(0);
    const req = (opened.body as { pay: { destinationTag: number } }).pay;
    pay(req.destinationTag);
    await pv.tick(); await pv.tick();
    expect(signedCalls).toHaveLength(1);
    const { eventType, targetAddress, payload } = signedCalls[0];
    expect(eventType).toBe('WorldModelAlignmentProved');
    expect(targetAddress).toBe(`${PAY_TO}/align/${refining && (await alignmentSha256(refining))}/proof`);
    expect(payload).toMatchObject({ state: 'proved', verdict: 'refines', univalent: false, specsStored: false, trust: { checked: true, proved: true } });
  });

  it('does not sign a Lean file that does not match its record', async () => {
    const prover = createProver({ token: TOKEN, hottleanDir: '/x', workDir: '/tmp/cappz-prover-test', maxQueue: 2, timeoutMs: 1000 }, stubProve('proved', true).fn);
    const { pv, post, store, signedCalls, pay } = await setup({ prover });
    const opened = await post('/jobs', { input: { from, to, alignment } });
    pay((opened.body as { pay: { destinationTag: number } }).pay.destinationTag);
    await pv.tick(); await pv.tick();
    expect(signedCalls).toHaveLength(0);
    expect(JSON.stringify(store.log)).toMatch(/does not match its record/);
  });

  it('takes lost specs again only when their hashes match', async () => {
    const a = await setup();
    const opened = await a.post('/jobs', { input: { from, to, alignment } });
    const jobId = (opened.body as { job: { jobId: string } }).job.jobId;
    // A second agent over the same job log: the specs it held in memory are gone.
    const b = await setup();
    for (const e of a.store.log) await b.store.append(e);
    b.pay((opened.body as { pay: { destinationTag: number } }).pay.destinationTag);
    await b.pv.tick();
    expect(JSON.stringify(b.store.log)).toMatch(/Send the same specs again/);
    expect((await b.post(`/jobs/${jobId}/inputs`, { input: { from: plant, to: dispatch, alignment: refining } })).status).toBe(422);
    expect((await b.post(`/jobs/${jobId}/inputs`, { input: { from, to, alignment } })).status).toBe(200);
    await b.pv.agent.retry(jobId);
    expect(b.signedCalls).toHaveLength(1);
    expect(b.signedCalls[0].payload).toMatchObject({ verdict: 'equivalent', state: 'proved' });
  });
});

// 16.21.1 — verify.mjs reads a prove result {proof, lean}: the signature, the proof record's hash and the Lean file's.
describe('verify.mjs and a prove result', () => {
  it('passes a signed proof whose Lean file matches, and fails a changed file', async () => {
    const k = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']) as CryptoKeyPair;
    const key = { privateKey: k.privateKey, publicKeyHex: Array.from(new Uint8Array(await crypto.subtle.exportKey('raw', k.publicKey)), (b) => b.toString(16).padStart(2, '0')).join('') };
    const source = '-- certificate\n';
    const record = { format: PROOF_FORMAT, state: 'proved', lean: { sourceSha256: await sha256HexOf(source) }, hottlean: { commit: 'c'.repeat(40) } };
    const proof = await signEdgeTx({ sourceAddress: PAY_TO, targetAddress: `${PAY_TO}/align/x/proof`, txId: 'WorldModelAlignmentProved-1', timestamp: '2026-12-15T22:00:00.000Z', eventType: 'WorldModelAlignmentProved',
      payload: { jobId: 'job-0000000000000001', state: 'proved', verdict: 'refines', univalent: false, from: { id: 'a', version: '1' }, to: { id: 'b', version: '1' }, proof: record, proofSha256: await sha256HexOf(canonicalJson(record)), network: 'testnet', governingPrinciple: 't' } }, key);
    const tmp = mkdtempSync(join(tmpdir(), 'cappz-prove-'));
    const run = (doc: unknown) => {
      const file = join(tmp, `${Math.random().toString(36).slice(2)}.json`);
      writeFileSync(file, JSON.stringify(doc));
      const r = spawnSync(process.execPath, [resolve(__dirname, '../../packages/cappz-edge-node/agents/docs/verify.mjs'), file, key.publicKeyHex, '--offline'], { encoding: 'utf8' });
      return { code: r.status, out: r.stdout + r.stderr };
    };
    const ok = run({ proof, lean: { file: 'x.lean', source } });
    expect(ok.out).toMatch(/OK +proofSha256 matches/);
    expect(ok.out).toMatch(/OK +the Lean file matches/);
    expect(ok.code).toBe(0);
    const bad = run({ proof, lean: { file: 'x.lean', source: source + ' ' } });
    expect(bad.out).toMatch(/FAIL the Lean file matches/);
    expect(bad.code).not.toBe(0);
  });
});
