/**
 * 16.9.0: the public-URL guard, the free testnet trial and the wakeup, snapshot and monitor agents under Deno, with a
 * fake resolver, a fake network and a fake clock (nothing leaves the machine).
 * Run: deno test --config deno.json --allow-read --allow-write --allow-env packages/cappz-edge-node/agents/watch_agents_test.ts
 */
import { isPrivateAddress, publicUrlProblem, safeFetch, urlProblem } from './publicUrl.ts';
import { callerOf, createTrials, trialClosed, trialLimiter } from './trial.ts';
import { createSnapshot, pageTitle } from './snapshot.ts';
import { createWakeup, pendingCalls, wakeupInputProblem, wakeupSchedule, type WakeupAttempt } from './wakeup.ts';
import { createMonitor, monitorInputProblem, monitorSummary, type Check } from './monitor.ts';
import type { JobEvent, JobStore } from '../../../src/lib/agentKit/paidAgent.ts';

const eq = (a: unknown, b: unknown, what: string) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${what}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); };
const ok = (v: unknown, what: string) => { if (!v) throw new Error(what); };

function memoryStore(): JobStore {
  const log: JobEvent[] = []; const results = new Map<string, Uint8Array>();
  return {
    async append(e) { log.push(e); }, async events() { return [...log]; }, async eventsFor(id) { return log.filter((e) => e.jobId === id); },
    async paymentUsed(h) { return log.some((e) => e.type === 'StagePaid' && e.txHash === h); },
    async putResult(j, s, b) { results.set(`${j}-${s}`, b); }, async getResult(j, s) { return results.get(`${j}-${s}`) ?? null; },
  };
}
const DNS: Record<string, string[]> = { 'example.com': ['93.184.216.34'], 'agent.example': ['203.0.114.9'], 'evil.example': ['93.184.216.34', '192.168.50.1'], 'meta.example': ['169.254.169.254'] };
const resolve = async (h: string) => DNS[h] ?? [];
const json = (code: number, body: unknown) => new Response(JSON.stringify(body), { status: code, headers: { 'content-type': 'application/json' } });
const common = async (dir: string) => ({
  network: 'testnet' as const, payTo: 'rN7n7otQDd6FczFgLdSqtcsAUxDkw6fzRH', pow: 'rN7n7otQDd6FczFgLdSqtcsAUxDkw6fzRH', publicBase: 'https://node.test/agents', nodeKeyHex: 'ab'.repeat(32),
  ownHosts: ['node.test'], fileJobStore: async () => memoryStore(),
  signed: async (eventType: string, targetAddress: string, payload: Record<string, unknown>) => ({ txId: `${eventType}-1`, txHash: crypto.randomUUID(), eventType, targetAddress, payload: { ...payload, network: 'testnet', signerDeclaration: 'xrpl:test' } }),
  evidenceFor: () => ({}), verifyHow: 'verify.mjs', json, resolve,
  trials: createTrials({ network: 'testnet', until: '2099-01-01T00:00:00Z', perCallerPerDay: 2, perDay: 100, dir: `${dir}/trials` }, 'x'),
});
const req = (path: string, body?: unknown, ip = '9.9.9.9') => new Request(`https://node.test${path}`, { method: body === undefined ? 'GET' : 'POST', headers: { 'x-forwarded-for': `1.2.3.4, ${ip}` }, body: body === undefined ? undefined : JSON.stringify(body) });

Deno.test('public-URL guard: private, reserved and local addresses are refused', async () => {
  for (const ip of ['10.0.0.1', '127.0.0.1', '192.168.50.14', '172.20.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '::1', '::', 'fe80::1', 'fd00::1', '::ffff:192.168.1.1', '64:ff9b::a9fe:a9fe', '2002:c0a8:0101::1', 'not-an-ip']) ok(isPrivateAddress(ip), `${ip} should be private`);
  for (const ip of ['93.184.216.34', '1.1.1.1', '2606:4700:4700::1111', '::ffff:8.8.8.8']) ok(!isPrivateAddress(ip), `${ip} should be public`);
  eq(urlProblem('https://example.com/x'), null, 'public https');
  ok(urlProblem('ftp://example.com'), 'ftp refused');
  ok(urlProblem('https://user:pw@example.com'), 'credentials refused');
  ok(urlProblem('https://example.com:22/'), 'port 22 refused');
  ok(urlProblem('http://router.local/'), 'local name refused');
  ok(urlProblem('http://localhost/'), 'localhost refused');
  ok(urlProblem('http://192.168.50.1/'), 'LAN literal refused');
  ok(urlProblem('http://[::1]/'), 'loopback v6 literal refused');
  ok(urlProblem('https://node.test/agents', { ownHosts: ['node.test'] }), 'own host refused');
  ok(urlProblem('http://example.com/', { httpsOnly: true }), 'https only');
  ok(await publicUrlProblem('https://evil.example/', resolve), 'any private answer refuses the name');
  ok(await publicUrlProblem('https://meta.example/', resolve), 'cloud metadata refused');
  ok(await publicUrlProblem('https://nowhere.example/', resolve), 'unresolvable refused');
  eq(await publicUrlProblem('https://example.com/', resolve), null, 'public name');
});

Deno.test('safeFetch re-checks every redirect hop and caps the body', async () => {
  const fake: typeof fetch = async (u) => {
    const url = String(u);
    if (url === 'https://example.com/go') return new Response(null, { status: 302, headers: { location: 'https://evil.example/admin' } });
    if (url === 'https://example.com/hop') return new Response(null, { status: 301, headers: { location: '/final' } });
    if (url === 'https://example.com/final') return new Response('x'.repeat(5000), { status: 200, headers: { 'content-type': 'text/plain' } });
    throw new Error(`unexpected fetch ${url}`);
  };
  const bad = await safeFetch('https://example.com/go', { resolve, fetchImpl: fake });
  ok(bad.error?.includes('192.168.50.1'), `redirect into the LAN refused: ${bad.error}`);
  const good = await safeFetch('https://example.com/hop', { resolve, fetchImpl: fake, maxBytes: 1000 });
  eq([good.status, good.body.length, good.truncated, good.finalUrl, good.hops.length], [200, 1000, true, 'https://example.com/final', 2], 'followed and capped');
});

Deno.test('trials: testnet only, until a date, a daily budget per caller (last proxy hop)', () => {
  ok(trialClosed({ network: 'mainnet', until: '2099-01-01' }, 0), 'never on mainnet');
  ok(trialClosed({ network: 'testnet', until: undefined }, 0), 'off without a date');
  ok(trialClosed({ network: 'testnet', until: '2026-01-01T00:00:00Z' }, Date.parse('2026-02-01')), 'ended');
  eq(trialClosed({ network: 'testnet', until: '2099-01-01T00:00:00Z' }, Date.now()), null, 'open');
  eq(callerOf(req('/', undefined, '5.5.5.5')), '5.5.5.5', 'the proxy-written hop, not the client-written one');
  const lim = trialLimiter(2, 3); const t = Date.parse('2026-12-05T10:00:00Z');
  eq([lim('a', t), lim('a', t)], [null, null], 'two allowed');
  ok(lim('a', t), 'third refused for the caller');
  eq(lim('b', t), null, 'another caller');
  ok(lim('c', t), 'node budget');
  eq(lim('a', t + 86_400_000), null, 'a new day');
});

Deno.test('snapshot: signs what the URL served; the trial is marked and capped', async () => {
  const dir = await Deno.makeTempDir();
  const page = '<html><head><title> Terms\n of Service </title></head><body>v2</body></html>';
  const snap = await createSnapshot({ ...(await common(dir)), jobDir: `${dir}/snap`, price: 0.05, fetchImpl: async () => new Response(page, { status: 200, headers: { 'content-type': 'text/html' } }) });
  eq(pageTitle(new TextEncoder().encode(page), 'text/html'), 'Terms of Service', 'title');
  ok(snap.validate({ url: 'http://10.0.0.1/' }), 'LAN refused at open');
  const opened = await snap.agent.openJob({ url: 'https://example.com/terms' });
  const r = await snap.route(req('/agents/snapshot/try', { input: { url: 'https://example.com/terms' } }), new URL('https://node.test/agents/snapshot/try'));
  const t = await r!.json();
  eq([r!.status, t.trial, t.record.payload.trial, t.record.payload.title, t.record.payload.status], [200, true, true, 'Terms of Service', 200], 'trial result');
  eq(atob(t.bodyBase64), page, 'body returned');
  const again = await (await snap.route(req(`/agents/snapshot/try/${t.trialId}`), new URL(`https://node.test/agents/snapshot/try/${t.trialId}`)))!.json();
  eq(again.record.payload.bodySha256, t.record.payload.bodySha256, 'trial readable for 24 hours');
  await snap.route(req('/agents/snapshot/try', { input: { url: 'https://example.com/' } }), new URL('https://node.test/agents/snapshot/try'));
  eq((await snap.route(req('/agents/snapshot/try', { input: { url: 'https://example.com/' } }), new URL('https://node.test/agents/snapshot/try')))!.status, 429, 'caller budget');
  eq([opened.job.terms.price, opened.pay], [0.05, null], 'pay on completion: nothing due until the capture is ready');
});

Deno.test('wakeup: schedule, retries, pending calls and limits', async () => {
  const now = Date.parse('2026-12-05T10:00:00Z');
  ok(wakeupInputProblem({ url: 'http://agent.example/' }, now, 30), 'https only');
  ok(wakeupInputProblem({ url: 'https://agent.example/', count: 3 }, now, 30), 'count needs everyMinutes');
  ok(wakeupInputProblem({ url: 'https://agent.example/', count: 2, everyMinutes: 1 }, now, 30), 'at least 5 minutes apart');
  ok(wakeupInputProblem({ url: 'https://agent.example/', inMinutes: 60 * 24 * 31 }, now, 30), 'within 30 days');
  ok(wakeupInputProblem({ url: 'https://agent.example/', inMinutes: 30 }, now, 30, [], true), 'trial within 10 minutes');
  eq(wakeupInputProblem({ url: 'https://agent.example/', inMinutes: 60, everyMinutes: 1440, count: 7 }, now, 30), null, 'a week of daily calls');
  eq(wakeupSchedule({ url: 'x', inMinutes: 1, everyMinutes: 10, count: 3 }, now).map((t) => (t - now) / 60_000), [1, 11, 21], 'from the anchor');
  const a = (n: number, ok: boolean): WakeupAttempt => ({ n, scheduledFor: '', attempt: 1, at: '', status: ok ? 200 : 500, ok, ms: 1, error: null, txHash: null });
  eq(pendingCalls([1, 2, 3], [a(0, true), a(1, false), a(2, false), a(2, false), a(2, false), a(2, false)]), [1], 'delivered and exhausted calls are done');

  // End to end on a fake clock through the trial (the same scheduler as paid jobs): the endpoint fails once, then answers.
  const dir = await Deno.makeTempDir();
  let clock = now; const calls: Array<{ url: string; body: { record: { payload: Record<string, unknown> } } }> = []; let fail = 1;
  const wake = await createWakeup({
    ...(await common(dir)), jobDir: `${dir}/wake`, price: 0.01, maxDays: 30, now: () => clock, sleep: async (ms) => { clock += ms; },
    fetchImpl: async (u, init) => { calls.push({ url: String(u), body: JSON.parse(String(init!.body)) }); return new Response('', { status: fail-- > 0 ? 503 : 200 }); },
  });
  const { job } = await wake.agent.openJob({ url: 'https://agent.example/wake', inMinutes: 5, everyMinutes: 60, count: 3 });
  eq(job.terms.price, 0.03, 'price per call');
  const r = await wake.route(req('/agents/wakeup/try', { input: { url: 'https://agent.example/wake', inMinutes: 2, payload: { task: 'follow up' } } }), new URL('https://node.test/agents/wakeup/try'));
  const t = await r!.json();
  eq([r!.status, t.state], [200, 'scheduled'], 'trial scheduled');
  for (let i = 0; i < 50; i++) {
    const v = await (await wake.route(req(`/agents/wakeup/try/${t.trialId}`), new URL(`https://node.test/agents/wakeup/try/${t.trialId}`)))!.json();
    if (v.state === 'done') {
      eq([v.delivered, v.attempts.length, v.attempts[0].status, v.attempts[1].ok], [1, 2, 503, true], 'retried once, then delivered');
      eq([calls[1].body.record.payload.trial, calls[1].body.record.payload.attempt, (calls[1].body.record.payload.payload as { task: string }).task], [true, 2, 'follow up'], 'signed call body');
      ok(Date.parse(v.attempts[1].at) - Date.parse(v.attempts[0].at) >= 30_000, 'retry waited 30 s');
      return;
    }
    await new Promise((res) => setTimeout(res, 5));
  }
  throw new Error('trial did not finish');
});

Deno.test('monitor: outages from runs of failures, uptime and latency', () => {
  ok(monitorInputProblem({ url: 'https://example.com', everyMinutes: 1 }), 'at least 5 minutes');
  ok(monitorInputProblem({ url: 'https://example.com', days: 31 }), 'at most 30 days');
  ok(monitorInputProblem({ url: 'https://example.com', alertUrl: 'http://agent.example' }), 'alerts over https');
  ok(monitorInputProblem({ url: 'https://example.com', days: 2 }, [], true), 'trial is fixed');
  eq(monitorInputProblem({ url: 'https://example.com/health', everyMinutes: 5, days: 7, contains: 'ok', expectStatus: [200, 299] }), null, 'valid');
  const c = (n: number, ok: boolean, ms = 100): Check => ({ n, at: new Date(Date.parse('2026-12-05T10:00:00Z') + n * 300_000).toISOString(), ok, status: ok ? 200 : 503, ms, reason: ok ? null : 'status 503', bodySha256: null, prev: '' });
  const s = monitorSummary([c(0, true, 100), c(1, false), c(2, true, 300), c(3, false), c(4, false), c(5, false), c(6, true, 200)], Date.parse('2026-12-05T11:00:00Z'));
  eq([s.checks, s.okChecks, s.uptimePct, s.outages.length, s.outages[0].checks, s.downMinutes, s.latencyMs.median, s.endpointState], [7, 3, 42.86, 1, 3, 15, 200, 'up'], 'one outage (a single failure is not one)');
  eq(monitorSummary([c(0, true), c(1, false), c(2, false)], 0).endpointState, 'down', 'down after 2');
});

Deno.test('monitor trial: checks on a fake clock, alerts once on the change, ends with a signed report', async () => {
  const dir = await Deno.makeTempDir();
  let clock = Date.parse('2026-12-05T10:00:00Z'); let n = 0; const alerts: unknown[] = [];
  const mon = await createMonitor({
    ...(await common(dir)), jobDir: `${dir}/mon`, pricePerDay: 0.05, now: () => clock, sleep: async (ms) => { clock += ms; },
    fetchImpl: async (u) => {
      if (String(u).startsWith('https://agent.example')) { alerts.push(u); return new Response('', { status: 200 }); }
      n++; return new Response(n >= 3 && n <= 4 ? 'down' : 'all ok', { status: n >= 3 && n <= 4 ? 503 : 200 });
    },
  });
  const r = await mon.route(req('/agents/monitor/try', { input: { url: 'https://example.com/health', contains: 'ok', alertUrl: 'https://agent.example/alerts' } }), new URL('https://node.test/agents/monitor/try'));
  const t = await r!.json();
  eq([r!.status, t.state, t.everyMinutes], [200, 'running', 5], 'trial started');
  for (let i = 0; i < 50; i++) { const s = await mon.route(req(`/agents/monitor/try/${t.trialId}`), new URL(`https://node.test/agents/monitor/try/${t.trialId}`)); const v = await s!.json(); if (v.state === 'done') { eq([v.report.payload.trial, v.report.payload.checks, v.report.payload.outages.length, v.checks[1].prev.length], [true, 6, 1, 64], 'signed trial report'); eq(alerts.length, 2, 'down, then up'); return; } await new Promise((res) => setTimeout(res, 5)); }
  throw new Error('trial did not finish');
});

Deno.test('trials resume after a restart (16.9.1): a waiting wake-up is made, one long overdue is marked missed', async () => {
  const now = Date.parse('2026-12-06T04:00:00Z');
  const dir = await Deno.makeTempDir();
  const never = () => new Promise<void>(() => {}); // the first process "dies" before the call is due
  const first = await createWakeup({ ...(await common(dir)), jobDir: `${dir}/wake`, price: 0.01, maxDays: 30, now: () => now, sleep: never, fetchImpl: async () => new Response('', { status: 200 }) });
  const start = async (inMinutes: number) => (await (await first.route(req('/agents/wakeup/try', { input: { url: 'https://agent.example/wake', inMinutes } }, `9.9.9.${inMinutes}`), new URL('https://node.test/agents/wakeup/try')))!.json()).trialId as string;
  const soon = await start(2); const later = await start(9);

  // The restarted process: 40 minutes later the 2-minute trial is 38 minutes overdue (missed), the 9-minute one 31 (missed too);
  // so restart after 20 minutes instead: both are still within the 30-minute grace and are made.
  let clock = now + 20 * 60_000; const calls: string[] = [];
  const second = await createWakeup({ ...(await common(dir)), jobDir: `${dir}/wake`, price: 0.01, maxDays: 30, now: () => clock, sleep: async (ms) => { clock += ms; }, fetchImpl: async (_u, init) => { calls.push(JSON.parse(String(init!.body)).record.payload.trialId); return new Response('', { status: 200 }); } });
  eq(await second.resumeTrials(), 2, 'both waiting trials resumed');
  const view = async (w: typeof second, id: string) => (await (await w.route(req(`/agents/wakeup/try/${id}`), new URL(`https://node.test/agents/wakeup/try/${id}`)))!.json());
  for (let i = 0; i < 50 && ((await view(second, soon)).state !== 'done' || (await view(second, later)).state !== 'done'); i++) await new Promise((res) => setTimeout(res, 5));
  eq([(await view(second, soon)).delivered, (await view(second, later)).delivered, calls.sort()], [1, 1, [soon, later].sort()], 'each made once after the restart');
  eq(await second.resumeTrials(), 0, 'nothing left to resume');

  // A trial whose call is more than 30 minutes overdue when the node comes back is marked missed, never fired late.
  const third = await start(3);
  const late = await createWakeup({ ...(await common(dir)), jobDir: `${dir}/wake`, price: 0.01, maxDays: 30, now: () => now + 3 * 3_600_000, sleep: never, fetchImpl: async () => { throw new Error('must not call'); } });
  eq(await late.resumeTrials(), 0, 'nothing resumed');
  eq((await view(late, third)).state, 'missed', 'marked missed');
});

Deno.test('monitor trial resumes after a restart and reports from the checks it has', async () => {
  const now = Date.parse('2026-12-06T04:00:00Z');
  const dir = await Deno.makeTempDir();
  const never = () => new Promise<void>(() => {});
  const first = await createMonitor({ ...(await common(dir)), jobDir: `${dir}/mon`, pricePerDay: 0.05, now: () => now, sleep: never, fetchImpl: async () => new Response('ok', { status: 200 }) });
  const id = (await (await first.route(req('/agents/monitor/try', { input: { url: 'https://example.com/health' } }), new URL('https://node.test/agents/monitor/try')))!.json()).trialId as string;
  let clock = now + 10 * 60_000;
  const second = await createMonitor({ ...(await common(dir)), jobDir: `${dir}/mon`, pricePerDay: 0.05, now: () => clock, sleep: async (ms) => { clock += ms; }, fetchImpl: async () => new Response('ok', { status: 200 }) });
  eq(await second.resumeTrials(), 1, 'resumed');
  const view = async () => (await (await second.route(req(`/agents/monitor/try/${id}`), new URL(`https://node.test/agents/monitor/try/${id}`)))!.json());
  for (let i = 0; i < 100 && (await view()).state !== 'done'; i++) await new Promise((res) => setTimeout(res, 5));
  const v = await view();
  eq([v.state, v.report?.eventType, v.report?.payload.trial, v.report?.payload.checks], ['done', 'EndpointMonitorReport', true, 5], 'signed report after the restart: 04:00, then 04:10–04:25 (the 04:05 slot fell in the outage and is not invented)');
});
