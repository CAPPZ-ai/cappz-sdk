// @vitest-environment node
/**
 * 16.19.0 — the edge node's align agent: what is refused before any payment, what the job log keeps
 * (references and hashes, never a spec), and that the signed report is the one anyone recomputes locally.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createAlign, MAX_BODY_BYTES, readAlignInput, reportSha256 } from '../../packages/cappz-edge-node/agents/align';
import type { JobEvent, JobStore } from '../lib/agentKit/paidAgent';
import { checkAlignment } from '../lib/worldModel';

const ex = (f: string) => JSON.parse(readFileSync(resolve(__dirname, '../../skills/aligning-agent-world-models/examples', f), 'utf8'));
const from = ex('supplier.json'), to = ex('procurement.json'), alignment = ex('alignment.json');

function memoryStore(): JobStore & { log: JobEvent[] } {
  const log: JobEvent[] = []; const results = new Map<string, Uint8Array>();
  return {
    log,
    async append(e) { log.push(e); }, async events() { return [...log]; }, async eventsFor(id) { return log.filter((e) => e.jobId === id); },
    async paymentUsed(h) { return log.some((e) => e.type === 'StagePaid' && e.txHash === h); },
    async putResult(j, s, b) { results.set(`${j}-${s}`, b); }, async getResult(j, s) { return results.get(`${j}-${s}`) ?? null; },
  };
}

async function setup() {
  const store = memoryStore();
  const signedCalls: Array<{ eventType: string; targetAddress: string; payload: Record<string, unknown> }> = [];
  const json = (code: number, body: unknown) => new Response(JSON.stringify(body), { status: code, headers: { 'content-type': 'application/json' } });
  const al = await createAlign({
    network: 'testnet', payTo: 'rN7n7otQDd6FczFgLdSqtcsAUxDkw6fzRH', pow: 'rN7n7otQDd6FczFgLdSqtcsAUxDkw6fzRH', publicBase: 'https://node.test/agents', nodeKeyHex: 'ab'.repeat(32),
    jobDir: '/jobs', price: 0.05, fileJobStore: async () => store,
    signed: async (eventType, targetAddress, payload) => { signedCalls.push({ eventType, targetAddress, payload }); return { eventType, targetAddress, payload, txHash: 'x' }; },
    evidenceFor: () => ({}), verifyHow: 'test', json,
  });
  const post = async (body: unknown) => {
    const r = await al.route(new Request('https://node.test/agents/align/jobs', { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) }), new URL('https://node.test/agents/align/jobs'));
    return { status: r!.status, body: await r!.json() as Record<string, unknown> };
  };
  return { al, store, signedCalls, post };
}

describe('edge node align agent', () => {
  it('reads only {input:{from,to,alignment,scope?}}', () => {
    expect(readAlignInput(null)).toMatch(/Send \{"input"/);
    expect(readAlignInput({ input: { from, to } })).toMatch(/"alignment" must be a JSON object.*cappz-market align/);
    expect(readAlignInput({ input: { from, to, alignment, scope: 'capacity' } })).toMatch(/"scope" must be a list/);
    expect(readAlignInput({ input: { from, to, alignment, scope: ['capacity'] } })).toMatchObject({ scope: ['capacity'] });
  });

  it('refuses before any job exists: too large, malformed, another spec version, unknown scope', async () => {
    const { post, store } = await setup();
    expect((await post('x'.repeat(MAX_BODY_BYTES + 1))).status).toBe(413);
    expect((await post({ input: { from: { id: 'x' }, to, alignment } })).status).toBe(422);
    const stale = await post({ input: { from: { ...from, version: '9.9.9' }, to, alignment } });
    expect(stale.status).toBe(422);
    expect(String(stale.body.error)).toMatch(/nothing is due/);
    expect((stale.body.report as { findings: Array<{ kind: string }> }).findings[0].kind).toBe('stale-reference');
    expect((await post({ input: { from, to, alignment, scope: ['no-such-concept'] } })).status).toBe(422);
    expect(store.log).toHaveLength(0);
  });

  it('opens a job that keeps only references and hashes, then signs the report anyone recomputes', async () => {
    const { al, post, store, signedCalls } = await setup();
    const opened = await post({ input: { from, to, alignment } });
    expect(opened.status).toBe(200);
    const logged = JSON.stringify(store.log);
    for (const c of from.concepts) for (const f of c.fields) expect(logged).not.toContain(`"${f.id}"`);
    const input = (store.log[0] as { input: Record<string, unknown> }).input;
    expect(Object.keys(input).sort()).toEqual(['alignmentSha256', 'bytes', 'from', 'ref', 'scope', 'to']);

    await al.agent.tick();
    expect(signedCalls).toHaveLength(1);
    const { eventType, targetAddress, payload } = signedCalls[0];
    expect(eventType).toBe('WorldModelAlignmentChecked');
    const local = await checkAlignment(from, to, alignment);
    expect(targetAddress).toMatch(new RegExp(`/align/${local.alignmentSha256}$`));
    expect(payload.verdict).toBe('equivalent');
    expect(payload.reportSha256).toBe(await reportSha256(local));
    expect(payload).toMatchObject({ specsStored: false, trust: { checked: true, signedBy: 'ab'.repeat(32), proved: null } });
  });

  it('serves its formats free', async () => {
    const { al } = await setup();
    const r = await al.route(new Request('https://node.test/agents/align/formats'), new URL('https://node.test/agents/align/formats'));
    expect(await r!.json()).toMatchObject({ spec: 'cappz-world-model/1', alignment: 'cappz-world-model-alignment/1', maxBytes: MAX_BODY_BYTES });
  });
});
