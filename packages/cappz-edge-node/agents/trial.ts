/**
 * Free testnet trials (16.9.0), for a limited time: an agent or a person can try wakeup, snapshot and monitor with no
 * wallet and no payment, on the TESTNET instance only, until CAPPZ_TRIAL_UNTIL. Trials are smaller than paid jobs
 * (one wake-up within 10 minutes, one page, a 30-minute monitor), every record says `trial: true` and
 * `network: testnet`, so a trial result never passes for paid mainnet evidence, and results are deleted after 24 hours.
 * Each caller (the last X-Forwarded-For hop, which the TLS proxy writes) gets a few trials a day; the node a few hundred.
 */

export interface TrialSettings {
  network: 'mainnet' | 'testnet' | 'devnet';
  /** ISO time the free trials end; undefined/empty = no trials. Never on mainnet. */
  until: string | undefined;
  perCallerPerDay: number;
  perDay: number;
  /** Where trial results live (deleted after keepMs). */
  dir: string;
  keepMs?: number;
}

export const TRIAL_KEEP_MS = 24 * 3_600_000;

/** Why trials are closed right now, or null when they are open. Pure. */
export function trialClosed(s: Pick<TrialSettings, 'network' | 'until'>, now: number): string | null {
  if (s.network === 'mainnet') return 'Free trials run on the testnet instance only.';
  if (!s.until) return 'This node offers no free trial right now.';
  const end = Date.parse(s.until);
  if (Number.isNaN(end)) return 'This node offers no free trial right now.';
  if (now >= end) return `The free trial ended ${new Date(end).toISOString()}. Hire the agent on testnet with free test XRP (cappz-market wallet --new --fund), or on mainnet.`;
  return null;
}

/** The caller a proxy saw: the LAST X-Forwarded-For entry (earlier ones are whatever the client sent). */
export function callerOf(req: Request): string {
  const xff = req.headers.get('x-forwarded-for');
  return xff ? xff.split(',').map((s) => s.trim()).filter(Boolean).at(-1) ?? 'unknown' : 'local';
}

/** A per-caller and per-node daily budget, in memory (a restart forgives; trials are small). */
export function trialLimiter(perCallerPerDay: number, perDay: number) {
  let day = ''; let total = 0; const byCaller = new Map<string, number>();
  return (caller: string, now: number): string | null => {
    const d = new Date(now).toISOString().slice(0, 10);
    if (d !== day) { day = d; total = 0; byCaller.clear(); }
    if (total >= perDay) return 'Today\'s free trials are used up on this node. Try tomorrow, or hire the agent with free test XRP.';
    const n = byCaller.get(caller) ?? 0;
    if (n >= perCallerPerDay) return `You have used today's ${perCallerPerDay} free trials. Try tomorrow, or hire the agent with free test XRP.`;
    byCaller.set(caller, n + 1); total++;
    return null;
  };
}

export const newTrialId = () => `trial-${[...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
export const TRIAL_ID = /^trial-[0-9a-f]{16}$/;

/** Trial bookkeeping for one agent: admission, a JSON file per trial, deletion after 24 hours. */
export function createTrials(s: TrialSettings, agent: string) {
  const limit = trialLimiter(s.perCallerPerDay, s.perDay);
  const dir = `${s.dir}/${agent}`;
  const keep = s.keepMs ?? TRIAL_KEEP_MS;
  const file = (id: string) => `${dir}/${id}.json`;
  return {
    dir,
    /** Null when this caller may start a trial now (and counts it); otherwise why not. */
    admit(req: Request, now = Date.now()): string | null { return trialClosed(s, now) ?? limit(callerOf(req), now); },
    closed: (now = Date.now()) => trialClosed(s, now),
    until: s.until ?? null,
    async save(id: string, value: unknown): Promise<void> { await Deno.mkdir(dir, { recursive: true }); await Deno.writeTextFile(file(id), JSON.stringify(value, null, 2)); },
    async load<T>(id: string): Promise<T | null> {
      if (!TRIAL_ID.test(id)) return null;
      try { return JSON.parse(await Deno.readTextFile(file(id))) as T; } catch { return null; }
    },
    /** What a trial needs to resume after a restart (its input, times and public fields); kept beside it, never served. */
    async saveInput(id: string, value: unknown): Promise<void> { await Deno.mkdir(dir, { recursive: true }); await Deno.writeTextFile(`${dir}/${id}.input`, JSON.stringify(value)); },
    async loadInput<T>(id: string): Promise<T | null> {
      if (!TRIAL_ID.test(id)) return null;
      try { return JSON.parse(await Deno.readTextFile(`${dir}/${id}.input`)) as T; } catch { return null; }
    },
    /** Trials not finished (state scheduled or running): the ones a restart interrupted. */
    async unfinished(): Promise<string[]> {
      const ids: string[] = [];
      try {
        for await (const e of Deno.readDir(dir)) {
          const id = e.isFile && e.name.endsWith('.json') ? e.name.slice(0, -5) : '';
          if (!TRIAL_ID.test(id)) continue;
          const t = await this.load<{ state?: string }>(id);
          if (t && (t.state === 'scheduled' || t.state === 'running')) ids.push(id);
        }
      } catch { /* no trials yet */ }
      return ids;
    },
    /** Delete trial results, inputs and logs older than 24 hours. */
    async purge(now = Date.now()): Promise<number> {
      let n = 0;
      try {
        for await (const e of Deno.readDir(dir)) {
          if (!e.isFile || !e.name.startsWith('trial-')) continue;
          const st = await Deno.stat(`${dir}/${e.name}`).catch(() => null);
          if (st?.mtime && now - st.mtime.getTime() > keep) { await Deno.remove(`${dir}/${e.name}`).catch(() => {}); n++; }
        }
      } catch { /* no trials yet */ }
      return n;
    },
  };
}
export type Trials = ReturnType<typeof createTrials>;
