/**
 * The wakeup agent (16.9.0): calls an agent's own HTTPS endpoint at the times it chose: once, or every N minutes up
 * to 1000 times within CAPPZ_WAKEUP_MAX_DAYS. An agent that only runs while someone talks to it cannot keep a timer;
 * this node keeps it for them. Each call is a POST whose body is a record signed by the node (`WakeupFired`: job,
 * call number, scheduled time, the caller's payload and its SHA-256), so the receiver can check it came from this
 * node and was not replayed (verifyEdgeTx; each record has its own txHash).
 *
 * Pay first (price × calls): the schedule starts when the payment is recorded. A call that fails (no answer, or not
 * 2xx) is retried after 30 s, 2 min and 5 min; every attempt is logged. The free completion stage is a signed log of
 * every call and attempt. The schedule survives restarts: the log says which calls are done.
 */
import { createPaidAgent, defineAgentOffer, type JobStore, type XrplNetwork } from '../../../src/lib/agentKit/paidAgent.ts';
import { safeFetch, urlProblem, type Resolver } from './publicUrl.ts';
import { newTrialId, type Trials } from './trial.ts';

// deno-lint-ignore no-explicit-any
type Signed = any;
type Json = (code: number, body: unknown) => Response;

export const WAKEUP_MAX_CALLS = 1000;
export const WAKEUP_MIN_EVERY = 5;
export const WAKEUP_MAX_PAYLOAD = 4096;
export const WAKEUP_RETRIES_MS = [30_000, 120_000, 300_000];
export const WAKEUP_TRIAL_MAX_MINUTES = 10;
/** A trial call due this long before a restart's resume is marked missed instead of fired late. */
export const WAKEUP_TRIAL_LATE_MS = 30 * 60_000;

export interface WakeupInput {
  url: string;
  /** First call: an ISO time, or minutes after the payment is recorded (default 1). */
  at?: string; inMinutes?: number;
  everyMinutes?: number; count?: number;
  /** Anything JSON, returned to you in every call (at most 4 KB). */
  payload?: unknown;
  label?: string;
}

export interface WakeupAttempt { n: number; scheduledFor: string; attempt: number; at: string; status: number; ok: boolean; ms: number; error: string | null; txHash: string | null }

export function wakeupInputProblem(i: unknown, now: number, maxDays: number, ownHosts: readonly string[] = [], trial = false): string | null {
  const x = i as WakeupInput | null;
  if (!x || typeof x !== 'object') return 'Send {"input":{"url":"https://…","inMinutes":60}}.';
  const u = urlProblem(x.url, { httpsOnly: true, ownHosts });
  if (u) return `input.url: ${u}`;
  if (x.at !== undefined && x.inMinutes !== undefined) return 'Give at or inMinutes, not both.';
  const count = x.count ?? 1;
  if (!Number.isInteger(count) || count < 1 || count > (trial ? 1 : WAKEUP_MAX_CALLS)) return trial ? 'A free trial makes one call (count 1).' : `input.count is a whole number from 1 to ${WAKEUP_MAX_CALLS}.`;
  if (count > 1 && (!Number.isInteger(x.everyMinutes) || x.everyMinutes! < WAKEUP_MIN_EVERY || x.everyMinutes! > 60 * 24 * 30)) return `With count above 1, give everyMinutes: a whole number of at least ${WAKEUP_MIN_EVERY}.`;
  if (count === 1 && x.everyMinutes !== undefined && !Number.isInteger(x.everyMinutes)) return 'input.everyMinutes is a whole number.';
  let firstMs: number;
  if (x.at !== undefined) {
    if (typeof x.at !== 'string' || Number.isNaN(Date.parse(x.at))) return 'input.at is an ISO time, e.g. 2026-12-24T09:00:00Z.';
    firstMs = Date.parse(x.at) - now;
    if (firstMs < 60_000) return 'input.at must be at least a minute from now (or use inMinutes, counted from the payment).';
  } else {
    const m = x.inMinutes ?? 1;
    if (typeof m !== 'number' || !(m >= 1) || !Number.isFinite(m)) return 'input.inMinutes is a number of minutes, at least 1.';
    firstMs = m * 60_000;
  }
  if (trial && firstMs > WAKEUP_TRIAL_MAX_MINUTES * 60_000) return `A free trial calls within ${WAKEUP_TRIAL_MAX_MINUTES} minutes.`;
  const spanMs = firstMs + (count - 1) * (x.everyMinutes ?? 0) * 60_000;
  if (spanMs > maxDays * 86_400_000) return `The last call must fall within ${maxDays} days: open a new job for later calls.`;
  if (x.payload !== undefined && new TextEncoder().encode(JSON.stringify(x.payload)).length > (trial ? 1024 : WAKEUP_MAX_PAYLOAD)) return `input.payload is limited to ${trial ? 1 : 4} KB of JSON.`;
  if (x.label !== undefined && (typeof x.label !== 'string' || x.label.length > 100)) return 'input.label, when given, is text of at most 100 characters.';
  return null;
}

/** The scheduled times (ms) of every call, from the anchor (the payment time, or now for a trial). Pure. */
export function wakeupSchedule(x: WakeupInput, anchorMs: number): number[] {
  const first = x.at !== undefined ? Date.parse(x.at) : anchorMs + (x.inMinutes ?? 1) * 60_000;
  return Array.from({ length: x.count ?? 1 }, (_, i) => first + i * (x.everyMinutes ?? 0) * 60_000);
}

/** Calls still owed: neither delivered nor out of attempts. Pure. */
export function pendingCalls(times: readonly number[], log: readonly WakeupAttempt[]): number[] {
  return times.map((_, n) => n).filter((n) => {
    const tries = log.filter((a) => a.n === n);
    return !tries.some((a) => a.ok) && tries.length < 1 + WAKEUP_RETRIES_MS.length;
  });
}

export interface WakeupDeps {
  network: XrplNetwork; payTo: string; pow: string; publicBase: string; nodeKeyHex: string;
  jobDir: string; price: number; maxDays: number; ownHosts: readonly string[];
  fileJobStore: (dir: string) => Promise<JobStore>;
  signed: (eventType: string, targetAddress: string, payload: Record<string, unknown>) => Promise<Signed>;
  evidenceFor: (hashes: Iterable<unknown>) => Record<string, unknown>;
  verifyHow: string; json: Json;
  trials: Trials | null;
  resolve?: Resolver; fetchImpl?: typeof fetch; sleep?: (ms: number) => Promise<void>; now?: () => number;
}

const readLog = async (path: string): Promise<WakeupAttempt[]> => {
  try { return (await Deno.readTextFile(path)).split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l)); } catch { return []; }
};

export async function createWakeup(d: WakeupDeps) {
  const now = d.now ?? Date.now;
  const sleep = d.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, Math.min(ms, 3_600_000))));
  await Deno.mkdir(d.jobDir, { recursive: true });
  const store = await d.fileJobStore(d.jobDir);
  const logPath = (ref: string) => `${d.jobDir}/calls-${ref}.jsonl`;

  /** Make every owed call, in order, waiting for each time; append each attempt to `path`. Returns the full log. */
  async function run(ref: string, x: WakeupInput, anchorMs: number, path: string, trial: boolean, onAttempt?: (log: WakeupAttempt[]) => Promise<void>): Promise<WakeupAttempt[]> {
    const times = wakeupSchedule(x, anchorMs);
    const log = await readLog(path);
    for (const n of pendingCalls(times, log)) {
      for (;;) {
        const tries = log.filter((a) => a.n === n);
        if (tries.some((a) => a.ok) || tries.length > WAKEUP_RETRIES_MS.length) break;
        const due = tries.length ? Date.parse(tries.at(-1)!.at) + WAKEUP_RETRIES_MS[tries.length - 1] : times[n];
        while (now() < due) await sleep(due - now());
        const record = await d.signed('WakeupFired', `${d.pow}/wakeups/${ref}/${n}`, {
          ...(trial ? { trialId: ref, trial: true } : { jobId: ref }),
          n, of: times.length, scheduledFor: new Date(times[n]).toISOString(), attempt: tries.length + 1,
          label: x.label ?? null, payload: x.payload ?? null,
        });
        const r = await safeFetch(x.url, {
          method: 'POST', httpsOnly: true, ownHosts: d.ownHosts, resolve: d.resolve, fetchImpl: d.fetchImpl, timeoutMs: 15_000, maxBytes: 4096, maxRedirects: 0,
          headers: { 'content-type': 'application/json', 'x-cappz-wakeup': `${ref}/${n}`, 'x-cappz-signer': d.nodeKeyHex },
          body: JSON.stringify({ record, verify: d.verifyHow }),
        });
        const a: WakeupAttempt = { n, scheduledFor: new Date(times[n]).toISOString(), attempt: tries.length + 1, at: new Date(now()).toISOString(), status: r.status, ok: r.status >= 200 && r.status < 300 && !r.error, ms: r.ms, error: r.error ?? (r.status >= 300 ? `answered ${r.status}` : null), txHash: record.txHash };
        await Deno.writeTextFile(path, JSON.stringify(a) + '\n', { append: true });
        log.push(a);
        if (onAttempt) await onAttempt(log);
      }
    }
    return log;
  }

  const summary = (times: number[], log: WakeupAttempt[]) => ({
    calls: times.length,
    delivered: times.filter((_, n) => log.some((a) => a.n === n && a.ok)).length,
    failed: times.filter((_, n) => !log.some((a) => a.n === n && a.ok) && log.filter((a) => a.n === n).length > WAKEUP_RETRIES_MS.length).length,
    attempts: log.length,
  });

  const agent = createPaidAgent({
    offer: defineAgentOffer({
      name: 'CAPPZ scheduled wake-up',
      description: `Calls your HTTPS endpoint at the times you choose: once, or every N minutes, up to ${WAKEUP_MAX_CALLS} calls within ${d.maxDays} days. For agents that cannot keep a timer between sessions: follow-ups, retries, deadlines, polling. Each call is a POST carrying a record signed by CAPPZ edge node ${d.nodeKeyHex.slice(0, 16)}… (call number, scheduled time and your payload), so you can check it came from this node. Failed calls are retried 3 times. ${d.price} XRP per call, paid first; the signed log of every call is free at the end.`,
      payTo: d.payTo, network: d.network, currency: 'XRP', price: d.price,
      stages: [
        { label: 'Pay: schedule armed', kind: 'upfront', share: 1, deliverable: 'The calls, made at the scheduled times' },
        { label: 'Log: every call', kind: 'completion', share: 0, deliverable: 'The signed log of every call and attempt (JSON). Nothing more to pay.' },
      ],
    }),
    store,
    priceFor: (i) => Number((d.price * ((i as WakeupInput).count ?? 1)).toFixed(6)),
    work: async ({ jobId, input }) => {
      const x = input as WakeupInput;
      const paid = (await store.eventsFor!(jobId)).find((e) => e.type === 'StagePaid' && e.stage === 0);
      if (!paid) throw new Error('The schedule starts when the payment is recorded.');
      const anchor = Date.parse(paid.at);
      const log = await run(jobId, x, anchor, logPath(jobId), false);
      const times = wakeupSchedule(x, anchor);
      const report = await d.signed('WakeupLogClosed', `${d.pow}/wakeups/${jobId}`, { jobId, url: x.url, label: x.label ?? null, ...summary(times, log), attemptsLog: log });
      return { report, ...d.evidenceFor([report.payload.signerDeclaration]), verify: d.verifyHow };
    },
  });

  type TrialBase = Record<string, unknown>;
  /** Run one trial's call in the background (started by POST /try, or again after a restart). */
  function startTrial(id: string, x: WakeupInput, anchor: number, base: TrialBase) {
    const t = d.trials!; const times = wakeupSchedule(x, anchor);
    const path = `${t.dir}/${id}.calls.jsonl`;
    void run(id, x, anchor, path, true, async (log) => { await t.save(id, { ...base, state: 'running', ...summary(times, log), attempts: log }); })
      .then(async (log) => { await t.save(id, { ...base, state: 'done', ...summary(times, log), attempts: log }); await Deno.remove(path).catch(() => {}); })
      .catch((e) => console.warn(`[agents] wakeup trial ${id}: ${(e as Error).message}`));
  }

  /** After a restart: resume trials that were waiting; one more than 30 minutes overdue is marked missed, not fired late. */
  async function resumeTrials(): Promise<number> {
    if (!d.trials) return 0;
    let n = 0;
    for (const id of await d.trials.unfinished()) {
      const s = await d.trials.loadInput<{ input: WakeupInput; anchor: number; base: TrialBase }>(id);
      const log = await readLog(`${d.trials.dir}/${id}.calls.jsonl`);
      const times = s ? wakeupSchedule(s.input, s.anchor) : [];
      if (!s || (!log.length && now() - times.at(-1)! > WAKEUP_TRIAL_LATE_MS)) {
        const old = await d.trials.load<TrialBase>(id);
        await d.trials.save(id, { ...(s?.base ?? old ?? {}), state: 'missed', attempts: log, note: 'The node restarted while this trial waited and it was too late to call. Start another trial.' });
        continue;
      }
      startTrial(id, s.input, s.anchor, s.base); n++;
    }
    return n;
  }

  return {
    agent,
    resumeTrials,
    howToUse: `cappz-market hire ${d.publicBase}/wakeup --input '{"url":"https://your-agent.example/wake","inMinutes":60,"everyMinutes":1440,"count":7,"payload":{"task":"follow up"}}' --max ${Number((d.price * 7).toFixed(6))} (${d.price} XRP per call, paid first). Status (free): GET ${d.publicBase}/wakeup/status/<jobId>.${d.trials && !d.trials.closed() ? ` Free trial on testnet until ${d.trials.until}: POST ${d.publicBase}/wakeup/try {"input":{"url":"https://…","inMinutes":2}}.` : ''}`,
    validate: (i: unknown) => wakeupInputProblem(i, now(), d.maxDays, d.ownHosts),
    /** GET /wakeup/status/<jobId>, POST /wakeup/try, GET /wakeup/try/<id>; null for every other path. */
    async route(req: Request, url: URL): Promise<Response | null> {
      const s = /^\/agents\/wakeup\/status\/(job-[0-9a-f]{16})\/?$/.exec(url.pathname);
      if (s && req.method === 'GET') {
        const v = await agent.job(s[1]);
        if (!v) return d.json(404, { error: 'Unknown job.' });
        const paid = (await store.eventsFor!(s[1])).find((e) => e.type === 'StagePaid' && e.stage === 0);
        const x = v.job.input as WakeupInput;
        const log = await readLog(logPath(s[1]));
        const times = paid ? wakeupSchedule(x, Date.parse(paid.at)) : [];
        return d.json(200, { jobId: s[1], state: v.job.state, armed: !!paid, url: x.url, schedule: times.slice(0, 50).map((t) => new Date(t).toISOString()), ...summary(times, log), next: times.find((t, n) => t > now() && !log.some((a) => a.n === n)) ? new Date(times.find((t, n) => t > now() && !log.some((a) => a.n === n))!).toISOString() : null, lastAttempts: log.slice(-10), pay: v.pay ?? null });
      }
      const m = /^\/agents\/wakeup\/try(?:\/([a-z0-9-]+))?\/?$/.exec(url.pathname);
      if (!m) return null;
      if (!d.trials) return d.json(404, { error: 'This node offers no free trial.' });
      if (req.method === 'GET' && m[1]) { const t = await d.trials.load(m[1]); return t ? d.json(200, t) : d.json(404, { error: 'Unknown trial, or older than 24 hours (trial results are deleted then).' }); }
      if (req.method !== 'POST' || m[1]) return d.json(405, { error: 'Method not allowed.' });
      const body = await req.json().catch(() => null) as { input?: WakeupInput } | null;
      const problem = wakeupInputProblem(body?.input, now(), d.maxDays, d.ownHosts, true);
      if (problem) return d.json(422, { error: problem });
      const closed = d.trials.admit(req);
      if (closed) return d.json(d.trials.closed() ? 410 : 429, { error: closed });
      const id = newTrialId(); const x = body!.input!; const anchor = now();
      const times = wakeupSchedule(x, anchor);
      const base: TrialBase = { trialId: id, trial: true, network: d.network, url: x.url, scheduledFor: new Date(times[0]).toISOString(), status: `${d.publicBase}/wakeup/try/${id}`, expires: new Date(anchor + 24 * 3_600_000).toISOString(), note: 'Free testnet trial: one call within 10 minutes, marked trial in the signed record, deleted after 24 hours. Hire the agent for real schedules.' };
      await d.trials.saveInput(id, { input: x, anchor, base });
      await d.trials.save(id, { ...base, state: 'scheduled', attempts: [] });
      startTrial(id, x, anchor, base);
      return d.json(200, { ...base, state: 'scheduled' });
    },
  };
}
