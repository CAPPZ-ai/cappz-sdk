/**
 * The monitor agent (16.9.0): checks a public URL every N minutes (5–60) for 1–30 days and ends with a node-signed
 * uptime report: checks, uptime %, every outage with its start and end, latency (median and 95th percentile), and the
 * SHA-256 of the full check log. A check passes when the URL answers within 15 s with a status in the expected range
 * (default 200–399) and, if asked, the body contains a given text. Each check line names the SHA-256 of the line
 * before it (a hash chain), so a log cannot be edited without breaking the report's head hash.
 *
 * When the state changes (up → down after 2 failed checks in a row, down → up on the next pass) the node signs an
 * `EndpointStateChanged` record and POSTs it to the buyer's alertUrl, if given. Status is free at any time.
 * Pay first (price per day); the report is the free completion stage. A sellers' own proof of uptime, or an agent's
 * watch on a service it depends on.
 */
import { createPaidAgent, defineAgentOffer, type JobStore, type XrplNetwork } from '../../../src/lib/agentKit/paidAgent.ts';
import { safeFetch, sha256Bytes, urlProblem, type Resolver } from './publicUrl.ts';
import { newTrialId, type Trials } from './trial.ts';

// deno-lint-ignore no-explicit-any
type Signed = any;
type Json = (code: number, body: unknown) => Response;

export const MONITOR_MIN_EVERY = 5;
export const MONITOR_MAX_DAYS = 30;
export const MONITOR_DOWN_AFTER = 2;
export const MONITOR_TRIAL = { minutes: 30, everyMinutes: 5 };

export interface MonitorInput {
  url: string; everyMinutes?: number; days?: number;
  /** Inclusive status range that counts as up (default [200, 399]). */
  expectStatus?: [number, number];
  /** Text the body must contain (at most 200 characters). */
  contains?: string;
  /** HTTPS URL that receives each signed state change. */
  alertUrl?: string;
  label?: string;
}

export interface Check { n: number; at: string; ok: boolean; status: number; ms: number; reason: string | null; bodySha256: string | null; prev: string }

export function monitorInputProblem(i: unknown, ownHosts: readonly string[] = [], trial = false): string | null {
  const x = i as MonitorInput | null;
  if (!x || typeof x !== 'object') return 'Send {"input":{"url":"https://…","everyMinutes":5,"days":7}}.';
  const u = urlProblem(x.url, { ownHosts });
  if (u) return `input.url: ${u}`;
  if (trial && (x.everyMinutes !== undefined || x.days !== undefined)) return `A free trial checks every ${MONITOR_TRIAL.everyMinutes} minutes for ${MONITOR_TRIAL.minutes} minutes; leave out everyMinutes and days.`;
  const every = x.everyMinutes ?? 5;
  if (!Number.isInteger(every) || every < MONITOR_MIN_EVERY || every > 60) return `input.everyMinutes is a whole number from ${MONITOR_MIN_EVERY} to 60.`;
  const days = x.days ?? 1;
  if (!Number.isInteger(days) || days < 1 || days > MONITOR_MAX_DAYS) return `input.days is a whole number from 1 to ${MONITOR_MAX_DAYS}.`;
  if (x.expectStatus !== undefined && (!Array.isArray(x.expectStatus) || x.expectStatus.length !== 2 || !x.expectStatus.every((s) => Number.isInteger(s) && s >= 100 && s <= 599) || x.expectStatus[0] > x.expectStatus[1])) return 'input.expectStatus is [lowest, highest], e.g. [200, 299].';
  if (x.contains !== undefined && (typeof x.contains !== 'string' || !x.contains || x.contains.length > 200)) return 'input.contains is text of 1 to 200 characters.';
  if (x.alertUrl !== undefined) { const a = urlProblem(x.alertUrl, { httpsOnly: true, ownHosts }); if (a) return `input.alertUrl: ${a}`; }
  if (x.label !== undefined && (typeof x.label !== 'string' || x.label.length > 100)) return 'input.label, when given, is text of at most 100 characters.';
  return null;
}

/** Uptime, outages and latency from a check log. Pure. A run of MONITOR_DOWN_AFTER failures is an outage, from its first failure. */
export function monitorSummary(checks: readonly Check[], end: number) {
  const outages: Array<{ start: string; end: string | null; checks: number; firstReason: string | null }> = [];
  let run: Check[] = [];
  const close = (until: string | null) => { if (run.length >= MONITOR_DOWN_AFTER) outages.push({ start: run[0].at, end: until, checks: run.length, firstReason: run[0].reason }); run = []; };
  for (const c of checks) { if (c.ok) close(c.at); else run.push(c); }
  if (run.length >= MONITOR_DOWN_AFTER) outages.push({ start: run[0].at, end: null, checks: run.length, firstReason: run[0].reason });
  const ms = checks.filter((c) => c.ok).map((c) => c.ms).sort((a, b) => a - b);
  const pct = (p: number) => (ms.length ? ms[Math.min(ms.length - 1, Math.floor(p * ms.length))] : null);
  const ok = checks.filter((c) => c.ok).length;
  const downMs = outages.reduce((t, o) => t + ((o.end ? Date.parse(o.end) : end) - Date.parse(o.start)), 0);
  return {
    checks: checks.length, okChecks: ok, failedChecks: checks.length - ok,
    uptimePct: checks.length ? Math.round((ok / checks.length) * 10000) / 100 : null,
    outages, downMinutes: Math.round(downMs / 60_000),
    latencyMs: { median: pct(0.5), p95: pct(0.95) },
    endpointState: run.length >= MONITOR_DOWN_AFTER ? 'down' as const : checks.length ? 'up' as const : 'unknown' as const,
  };
}

export interface MonitorDeps {
  network: XrplNetwork; payTo: string; pow: string; publicBase: string; nodeKeyHex: string;
  jobDir: string; pricePerDay: number; ownHosts: readonly string[];
  fileJobStore: (dir: string) => Promise<JobStore>;
  signed: (eventType: string, targetAddress: string, payload: Record<string, unknown>) => Promise<Signed>;
  evidenceFor: (hashes: Iterable<unknown>) => Record<string, unknown>;
  verifyHow: string; json: Json;
  trials: Trials | null;
  resolve?: Resolver; fetchImpl?: typeof fetch; sleep?: (ms: number) => Promise<void>; now?: () => number;
}

const readChecks = async (path: string): Promise<Check[]> => {
  try { return (await Deno.readTextFile(path)).split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l)); } catch { return []; }
};
const lineHash = async (c: Check | undefined) => (c ? sha256Bytes(new TextEncoder().encode(JSON.stringify(c))) : '0'.repeat(64));

export async function createMonitor(d: MonitorDeps) {
  const now = d.now ?? Date.now;
  const sleep = d.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, Math.min(ms, 3_600_000))));
  await Deno.mkdir(d.jobDir, { recursive: true });
  const store = await d.fileJobStore(d.jobDir);
  const checksPath = (ref: string) => `${d.jobDir}/checks-${ref}.jsonl`;
  const alertsPath = (ref: string) => `${d.jobDir}/alerts-${ref}.jsonl`;

  async function checkOnce(x: MonitorInput, n: number, prev: string): Promise<Check> {
    const r = await safeFetch(x.url, { ownHosts: d.ownHosts, resolve: d.resolve, fetchImpl: d.fetchImpl, timeoutMs: 15_000, maxBytes: 1024 * 1024 });
    const [lo, hi] = x.expectStatus ?? [200, 399];
    let reason: string | null = r.error;
    if (!reason && (r.status < lo || r.status > hi)) reason = `status ${r.status}, expected ${lo}–${hi}`;
    if (!reason && x.contains && !new TextDecoder('utf-8', { fatal: false }).decode(r.body).includes(x.contains)) reason = 'the expected text is missing';
    return { n, at: new Date(now()).toISOString(), ok: !reason, status: r.status, ms: r.ms, reason, bodySha256: r.error ? null : await sha256Bytes(r.body), prev };
  }

  /** Check until `endMs`, appending to `path`; on a state change sign a record and alert. Returns the log. */
  async function run(ref: string, x: MonitorInput, startMs: number, endMs: number, every: number, path: string, trial: boolean, onCheck?: (log: Check[]) => Promise<void>): Promise<Check[]> {
    const log = await readChecks(path);
    let state = monitorSummary(log, now()).endpointState;
    for (;;) {
      const next = log.length ? Date.parse(log.at(-1)!.at) + every * 60_000 : startMs;
      if (next >= endMs) break;
      while (now() < next) await sleep(next - now());
      const c = await checkOnce(x, log.length, await lineHash(log.at(-1)));
      await Deno.writeTextFile(path, JSON.stringify(c) + '\n', { append: true });
      log.push(c);
      const s = monitorSummary(log, now()).endpointState;
      if (s !== state && s !== 'unknown' && !(state === 'unknown' && s === 'up')) {
        const rec = await d.signed('EndpointStateChanged', `${d.pow}/monitors/${ref}`, { ...(trial ? { trialId: ref, trial: true } : { jobId: ref }), url: x.url, label: x.label ?? null, from: state, to: s, check: c });
        await Deno.writeTextFile(trial ? `${path}.alerts` : alertsPath(ref), JSON.stringify(rec) + '\n', { append: true });
        if (x.alertUrl) void safeFetch(x.alertUrl, { method: 'POST', httpsOnly: true, ownHosts: d.ownHosts, resolve: d.resolve, fetchImpl: d.fetchImpl, timeoutMs: 15_000, maxBytes: 4096, maxRedirects: 0, headers: { 'content-type': 'application/json', 'x-cappz-signer': d.nodeKeyHex }, body: JSON.stringify({ record: rec, verify: d.verifyHow }) });
      }
      state = s;
      if (onCheck) await onCheck(log);
    }
    return log;
  }

  async function report(ref: string, x: MonitorInput, startMs: number, endMs: number, every: number, log: Check[], trial: boolean) {
    const s = monitorSummary(log, endMs);
    const text = log.map((c) => JSON.stringify(c)).join('\n');
    const rec = await d.signed('EndpointMonitorReport', `${d.pow}/monitors/${ref}`, {
      ...(trial ? { trialId: ref, trial: true } : { jobId: ref }), url: x.url, label: x.label ?? null,
      from: new Date(startMs).toISOString(), until: new Date(endMs).toISOString(), everyMinutes: every,
      expectStatus: x.expectStatus ?? [200, 399], contains: x.contains ?? null, ...s,
      checkLogSha256: await sha256Bytes(new TextEncoder().encode(text)), checkLogHead: await lineHash(log.at(-1)),
    });
    return { report: rec, checks: log, ...d.evidenceFor([rec.payload.signerDeclaration]), verify: `${d.verifyHow} The check log hashes to payload.checkLogSha256 (lines joined by \\n), and each line's prev is the SHA-256 of the line before.` };
  }

  const periodOf = async (jobId: string, x: MonitorInput) => {
    const paid = (await store.eventsFor!(jobId)).find((e) => e.type === 'StagePaid' && e.stage === 0);
    if (!paid) return null;
    const start = Date.parse(paid.at);
    return { start, end: start + (x.days ?? 1) * 86_400_000 };
  };

  const agent = createPaidAgent({
    offer: defineAgentOffer({
      name: 'CAPPZ signed uptime monitor',
      description: `Checks a public URL every 5–60 minutes for 1–30 days from CAPPZ edge node ${d.nodeKeyHex.slice(0, 16)}… and ends with a signed uptime report: uptime %, every outage with start and end, latency (median and p95) and the SHA-256 of the hash-chained check log. Optional: a text the page must contain, and an HTTPS alert URL that receives each signed up/down change. Proof of uptime a seller can show, or a watch an agent keeps on what it depends on. ${d.pricePerDay} XRP per day, paid first; status is free at any time and the report is free at the end.`,
      payTo: d.payTo, network: d.network, currency: 'XRP', price: d.pricePerDay,
      stages: [
        { label: 'Pay: monitoring starts', kind: 'upfront', share: 1, deliverable: 'Checks at the chosen interval, alerts on every change' },
        { label: 'Report: signed uptime', kind: 'completion', share: 0, deliverable: 'The signed uptime report with the full check log (JSON). Nothing more to pay.' },
      ],
    }),
    store,
    priceFor: (i) => Number((d.pricePerDay * ((i as MonitorInput).days ?? 1)).toFixed(6)),
    work: async ({ jobId, input }) => {
      const x = input as MonitorInput;
      const p = await periodOf(jobId, x);
      if (!p) throw new Error('Monitoring starts when the payment is recorded.');
      const every = x.everyMinutes ?? 5;
      const log = await run(jobId, x, p.start, p.end, every, checksPath(jobId), false);
      while (now() < p.end) await sleep(p.end - now());
      return report(jobId, x, p.start, p.end, every, log, false);
    },
  });

  /** Run one trial in the background (started by POST /try, or again after a restart: the check log carries on). */
  function startTrial(id: string, x: MonitorInput, start: number, end: number, base: Record<string, unknown>) {
    const t = d.trials!; const path = `${t.dir}/${id}.checks.jsonl`;
    void run(id, x, start, end, MONITOR_TRIAL.everyMinutes, path, true, async (log) => { await t.save(id, { ...base, state: 'running', ...monitorSummary(log, now()), checks: log }); })
      .then(async (log) => { while (now() < end) await sleep(end - now()); await t.save(id, { ...base, state: 'done', ...(await report(id, x, start, end, MONITOR_TRIAL.everyMinutes, log, true)) }); await Deno.remove(path).catch(() => {}); await Deno.remove(`${path}.alerts`).catch(() => {}); })
      .catch((e) => console.warn(`[agents] monitor trial ${id}: ${(e as Error).message}`));
  }

  /** After a restart: carry on every unfinished trial (a trial past its end gets its report from the checks it has). */
  async function resumeTrials(): Promise<number> {
    if (!d.trials) return 0;
    let n = 0;
    for (const id of await d.trials.unfinished()) {
      const s = await d.trials.loadInput<{ input: MonitorInput; start: number; end: number; base: Record<string, unknown> }>(id);
      if (!s) { await d.trials.save(id, { ...(await d.trials.load<Record<string, unknown>>(id) ?? {}), state: 'missed', note: 'The node restarted and could not resume this trial. Start another trial.' }); continue; }
      startTrial(id, s.input, s.start, s.end, s.base); n++;
    }
    return n;
  }

  return {
    agent,
    resumeTrials,
    howToUse: `cappz-market hire ${d.publicBase}/monitor --input '{"url":"https://your-service.example/health","everyMinutes":5,"days":7,"contains":"ok","alertUrl":"https://your-agent.example/alerts"}' --max ${Number((d.pricePerDay * 7).toFixed(6))} (${d.pricePerDay} XRP per day, paid first). Status (free): GET ${d.publicBase}/monitor/status/<jobId>; after the period: GET /jobs/<id>/stages/1/result.${d.trials && !d.trials.closed() ? ` Free trial on testnet until ${d.trials.until}: POST ${d.publicBase}/monitor/try {"input":{"url":"https://…"}} (30 minutes, every 5).` : ''}`,
    validate: (i: unknown) => monitorInputProblem(i, d.ownHosts),
    async route(req: Request, url: URL): Promise<Response | null> {
      const s = /^\/agents\/monitor\/status\/(job-[0-9a-f]{16})\/?$/.exec(url.pathname);
      if (s && req.method === 'GET') {
        const v = await agent.job(s[1]);
        if (!v) return d.json(404, { error: 'Unknown job.' });
        const x = v.job.input as MonitorInput;
        const p = await periodOf(s[1], x);
        const log = await readChecks(checksPath(s[1]));
        const alerts = await readChecks(alertsPath(s[1])) as unknown[];
        return d.json(200, { jobId: s[1], state: v.job.state, url: x.url, active: !!p && now() < p.end, from: p ? new Date(p.start).toISOString() : null, until: p ? new Date(p.end).toISOString() : null, everyMinutes: x.everyMinutes ?? 5, ...monitorSummary(log, now()), lastChecks: log.slice(-20), alerts, pay: v.pay ?? null });
      }
      const m = /^\/agents\/monitor\/try(?:\/([a-z0-9-]+))?\/?$/.exec(url.pathname);
      if (!m) return null;
      if (!d.trials) return d.json(404, { error: 'This node offers no free trial.' });
      if (req.method === 'GET' && m[1]) { const t = await d.trials.load(m[1]); return t ? d.json(200, t) : d.json(404, { error: 'Unknown trial, or older than 24 hours (trial results are deleted then).' }); }
      if (req.method !== 'POST' || m[1]) return d.json(405, { error: 'Method not allowed.' });
      const body = await req.json().catch(() => null) as { input?: MonitorInput } | null;
      const problem = monitorInputProblem(body?.input, d.ownHosts, true);
      if (problem) return d.json(422, { error: problem });
      const closed = d.trials.admit(req);
      if (closed) return d.json(d.trials.closed() ? 410 : 429, { error: closed });
      const id = newTrialId(); const x = body!.input!; const start = now(); const end = start + MONITOR_TRIAL.minutes * 60_000;
      const base: Record<string, unknown> = { trialId: id, trial: true, network: d.network, url: x.url, from: new Date(start).toISOString(), until: new Date(end).toISOString(), everyMinutes: MONITOR_TRIAL.everyMinutes, status: `${d.publicBase}/monitor/try/${id}`, expires: new Date(start + 24 * 3_600_000).toISOString(), note: 'Free testnet trial: checks every 5 minutes for 30 minutes, then a signed report marked trial; deleted after 24 hours. Hire the agent for real monitoring.' };
      await d.trials.saveInput(id, { input: x, start, end, base });
      await d.trials.save(id, { ...base, state: 'running', checks: [] });
      startTrial(id, x, start, end, base);
      return d.json(200, { ...base, state: 'running' });
    },
  };
}
