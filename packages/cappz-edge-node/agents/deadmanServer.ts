/**
 * The dead-man switch agent's I/O (16.7.0): job wiring, the ledger watcher, release, notifications and its
 * HTTP routes. Rules live in src/lib/deadman/deadmanSwitch.ts (pure, tested under Node); this file reads the
 * ledger, writes files, signs and POSTs. Nothing hosted: the owner's check-ins are their own XRPL
 * transactions, the node reads them from the ledger, and every state change is a node-signed record.
 *
 * Storage (inside CAPPZ_AGENT_DATA/deadman):
 *   jobs                                  paid-agent job log (policies arrive as job input)
 *   switches/<id>/memos.json              the owner's deadman memos read so far, and the ledger cursor
 *   switches/<id>/records.jsonl           public signed records (armed, checked in, warnings, triggered, …)
 *   switches/<id>/private.jsonl           signed duress records: sent to trustees only, never served
 *   switches/<id>/notified.json           which alerts were sent (each once)
 *   switches/<id>/content.bin             the owner's content ciphertext (served only after the trigger)
 *   switches/<id>/release.json            the released inner boxes and escrow fulfillments, once triggered
 *
 * Keys: CAPPZ_DEADMAN_SECRET derives each switch's release key (releaseKeyFor); nothing per switch is stored.
 * Back it up with node.env: without it, switches armed against this node can never release.
 */
import {
  createPaidAgent, defineAgentOffer, type JobEvent, type JobStore, type PaidAgent, type XrplNetwork,
} from '../../../src/lib/agentKit/paidAgent.ts';
import {
  deadmanStatus, eventsOf, handoverBlobProblem, handoverHealth, LAPSE_GRACE_DAYS, memosFromAccountTx, DEADMAN_PLANS, deadmanPaymentOf, deadmanPaymentProblem, deadmanPriceOf, LIFETIME_YEARS, paidDaysOf, type DeadmanPlanId, type DeadmanPrices, openContacts, openVerifiers, PERIOD_DAYS, policyHashOf, policyProblem,
  releaseKeyFor, releaseOf, SWITCH_ID, type DeadmanEvent, type DeadmanPolicy, type DeadmanStatus,
} from '../../../src/lib/deadman/deadmanSwitch.ts';

const DAY = 86_400_000;
const onlyMissing = (e: unknown): void => { if (!(e instanceof Deno.errors.NotFound)) throw e; };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const hexBytes = (h: string) => Uint8Array.from(h.match(/../g) ?? [], (x) => parseInt(x, 16));
const openBytes = async (box: unknown, key: JsonWebKey) => new TextDecoder().decode(await (await import('../../../src/lib/crypto/sealedBox.ts')).openBytesWith(key, box as never));
const sha256Hex = async (b: Uint8Array) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', b as unknown as ArrayBuffer)), (x) => x.toString(16).padStart(2, '0')).join('');

// deno-lint-ignore no-explicit-any
type Signed = any;
type Json = (code: number, body: unknown) => Response;

export interface DeadmanDeps {
  network: XrplNetwork;
  payTo: string;
  pow: string;
  publicBase: string;
  nodeKeyHex: string;
  dataDir: string;
  secret: string;
  /** 16.8.0: XRP per plan unit (month = 30 days, year = 365 days). */
  prices: DeadmanPrices;
  maxContentBytes: number;
  pollMs: number;
  ledger: <T = Record<string, unknown>>(method: string, params: Record<string, unknown>) => Promise<T>;
  fileJobStore: (dir: string) => Promise<JobStore>;
  signed: (eventType: string, targetAddress: string, payload: Record<string, unknown>) => Promise<Signed>;
  evidenceFor: (hashes: Iterable<unknown>) => Record<string, unknown>;
  verifyHow: string;
  json: Json;
  cors: Record<string, string>;
  /** POST used for alerts (tests replace it). */
  post?: (url: string, init: RequestInit) => Promise<unknown>;
  /** Email for alerts (operator's provider key, secrets-last on the operator's own node); absent → webhooks only. Never carries a secret. */
  email?: { send: (to: string[], subject: string, text: string) => Promise<void> };
  /** The page where trustees claim (linked in alerts). */
  claimPage?: string;
}

/** 16.8.0: `plan` ("month" | "year") and `count`; the older `periods` means months. */
type Pay = { plan?: DeadmanPlanId; count?: number; periods?: number };
export type DeadmanInput = ({ policy: DeadmanPolicy } & Pay) | ({ renews: string } & Pay);
const paidMs = (x: DeadmanInput) => paidDaysOf(deadmanPaymentOf(x)) * DAY;

export function deadmanInputProblem(input: unknown, network: XrplNetwork): string | null {
  const x = (input ?? {}) as Record<string, unknown>;
  const pay = deadmanPaymentProblem(x); if (pay) return pay;
  if ('renews' in x) return typeof x.renews === 'string' && SWITCH_ID.test(x.renews) ? null : 'renews must be a switch id (dms-<16 hex>).';
  if (!x.policy) return 'Send {"policy": <built with buildSwitch>, "plan"?: "month"|"year", "count"?: n} or {"renews": "<switchId>", "plan"?, "count"?}.';
  return policyProblem(x.policy, { network, paidDays: paidDaysOf(deadmanPaymentOf(x)) });
}

interface Period { jobId: string; start: number; end: number }
interface Switch { policy: DeadmanPolicy; policyHash: string; jobId: string; periods: Period[]; paidUntil: number }

export async function createDeadman(d: DeadmanDeps) {
  const root = `${d.dataDir.replace(/[\\/]+$/, '')}`;
  await Deno.mkdir(`${root}/switches`, { recursive: true });
  const store = await d.fileJobStore(`${root}/jobs`);
  const dir = (id: string) => `${root}/switches/${id}`;
  const post = d.post ?? ((url: string, init: RequestInit) => fetch(url, { ...init, signal: AbortSignal.timeout(10_000) }));
  const readJson = async <T>(p: string, dflt: T): Promise<T> => { try { return JSON.parse(await Deno.readTextFile(p)) as T; } catch (e) { onlyMissing(e); return dflt; } };
  const readJsonl = async <T>(p: string): Promise<T[]> => { try { return (await Deno.readTextFile(p)).split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l) as T); } catch (e) { onlyMissing(e); return []; } };

  /** Switches from the job log: a paid policy job, then paid renewals; each period follows the last (or starts at payment if later). */
  async function switches(): Promise<Map<string, Switch>> {
    const events = await store.events();
    const opened = new Map<string, DeadmanInput>(); const paid: Array<{ jobId: string; at: number }> = [];
    for (const e of events as JobEvent[]) {
      if (e.type === 'JobOpened') opened.set(e.jobId, e.input as DeadmanInput);
      if (e.type === 'StagePaid' && e.stage === 0) paid.push({ jobId: e.jobId, at: Date.parse(e.at) });
    }
    const out = new Map<string, Switch>();
    for (const p of paid.sort((a, b) => a.at - b.at)) {
      const x = opened.get(p.jobId); if (!x) continue;
      const len = paidMs(x);
      if ('policy' in x) {
        if (out.has(x.policy.switchId)) continue; // a second policy for one switch never replaces the first
        out.set(x.policy.switchId, { policy: x.policy, policyHash: await policyHashOf(x.policy), jobId: p.jobId, periods: [{ jobId: p.jobId, start: p.at, end: p.at + len }], paidUntil: p.at + len });
      } else {
        const s = out.get(x.renews); if (!s) continue;
        // A renewal after the switch lapsed does not revive it (its state is final).
        if (p.at > s.paidUntil + LAPSE_GRACE_DAYS * DAY) continue;
        const start = Math.max(s.paidUntil, p.at);
        s.periods.push({ jobId: p.jobId, start, end: start + len }); s.paidUntil = start + len;
      }
    }
    return out;
  }

  const agent: PaidAgent = createPaidAgent({
    offer: defineAgentOffer({
      name: 'CAPPZ dead-man switch',
      description: `A dead-man switch watched by CAPPZ edge node ${d.nodeKeyHex.slice(0, 16)}… on the XRP Ledger. You check in with a transaction from your own XRPL account (a few drops of fee) tagged with your PIN; miss the deadline and the grace, and the node releases what you left for your trustees: the shares of your content key, each sealed to one trustee (they need k of n together), and any XRPL escrow fulfillment you set up. The node never sees your content or a share. A duress PIN checks in normally in public and alerts your trustees. Warnings go to your own webhooks. ${d.prices.year} XRP a year paid in advance (1–${DEADMAN_PLANS.year.max} years; ${LIFETIME_YEARS} years for life), or ${d.prices.month} XRP a month (1–${DEADMAN_PLANS.month.max} months at a time). Input {"plan": "year"|"month", "count": n}.`,
      payTo: d.payTo, network: d.network, currency: 'XRP', price: d.prices.year,
      stages: [
        { label: 'Pay: watched for the months or years paid', kind: 'upfront', share: 1, deliverable: `${d.publicBase}/deadman/switches/<switchId> watches your account and releases on trigger` },
        { label: 'Period ended: signed report', kind: 'completion', share: 0, deliverable: 'A signed report of the period: state, check-ins seen, alerts sent (JSON). Nothing more to pay.' },
      ],
    }),
    store,
    priceFor: (input) => deadmanPriceOf(d.prices, deadmanPaymentOf(input as DeadmanInput)),
    work: async ({ jobId }) => {
      let s = [...(await switches()).values()].find((x) => x.periods.some((p) => p.jobId === jobId));
      if (!s) throw new Error('The payment is not recorded yet, or the switch this job renews has lapsed (ask the node operator for a refund).');
      const p = s.periods.find((x) => x.jobId === jobId)!;
      while (Date.now() < p.end) await sleep(Math.min(DAY, p.end - Date.now()));
      s = (await switches()).get(s.policy.switchId)!;
      const st = await statusOf(s);
      const records = await readJsonl<Signed>(`${dir(s.policy.switchId)}/records.jsonl`);
      const report = await d.signed('DeadmanPeriodClosed', `${d.pow}/deadman/${s.policy.switchId}`, {
        switchId: s.policy.switchId, jobId, periodStart: new Date(p.start).toISOString(), periodEnd: new Date(p.end).toISOString(),
        state: st?.publicState ?? 'pending', paidUntil: new Date(s.paidUntil).toISOString(), records: records.length,
      });
      return { report, switch: `${d.publicBase}/deadman/switches/${s.policy.switchId}`, ...d.evidenceFor([report.payload.signerDeclaration]), verify: d.verifyHow };
    },
  });

  async function check(input: unknown): Promise<string | null> {
    const x = input as DeadmanInput;
    const pay = deadmanPaymentProblem((x ?? {}) as never); if (pay) return pay;
    const all = await switches();
    if ('renews' in x) return all.has(x.renews) ? null : `No paid switch ${x.renews} on this node.`;
    if (all.has(x.policy.switchId)) return `Switch ${x.policy.switchId} already has a policy: a change is a new switch (cancel this one with your PIN).`;
    const rk = await releaseKeyFor(d.secret, d.network as never, x.policy.switchId);
    const p = policyProblem(x.policy, { network: d.network as never, releaseKey: rk.publicKey, paidDays: paidDaysOf(deadmanPaymentOf(x)) });
    if (p) return p;
    if (x.policy.content && x.policy.content.bytes > d.maxContentBytes) return `Content up to ${d.maxContentBytes} bytes on this node.`;
    for (const h of x.policy.handovers ?? []) {
      const blob = await openBytes(h.blob, rk.privateKey).catch(() => null);
      if (!blob) return `The handover of ${h.account} is not sealed to this node's release key.`;
      if (await sha256Hex(hexBytes(blob)) !== h.blobSha256) return `The handover of ${h.account} does not match its blobSha256.`;
      const problem = handoverBlobProblem(blob, h);
      if (problem) return problem;
    }
    return null;
  }

  // ─── Ledger ──────────────────────────────────────────────────────
  type MemoCache = { cursor: number; memos: ReturnType<typeof memosFromAccountTx> };
  async function validatedLedger(): Promise<{ index: number; hash: string; closeTime: number }> {
    const r = await d.ledger<{ ledger?: { ledger_index?: number | string; ledger_hash?: string; close_time_iso?: string }; ledger_index?: number; ledger_hash?: string }>('ledger', { ledger_index: 'validated' });
    const l = r.ledger ?? {};
    return { index: Number(l.ledger_index ?? r.ledger_index), hash: String(l.ledger_hash ?? r.ledger_hash ?? ''), closeTime: Date.parse(String(l.close_time_iso)) };
  }
  /** Every deadman memo the owner wrote up to `upTo` (validated), read forward from the last cursor. */
  async function memosUpTo(s: Switch, upTo: number): Promise<MemoCache['memos']> {
    const path = `${dir(s.policy.switchId)}/memos.json`;
    const cache = await readJson<MemoCache>(path, { cursor: -1, memos: [] });
    if (cache.cursor >= upTo) return cache.memos.filter((m) => m.ledgerIndex <= upTo);
    let marker: unknown; const rows: unknown[] = [];
    do {
      const r = await d.ledger<{ transactions?: unknown[]; marker?: unknown }>('account_tx', { account: s.policy.owner, ledger_index_min: cache.cursor < 0 ? -1 : cache.cursor + 1, ledger_index_max: upTo, forward: true, limit: 400, api_version: 2, ...(marker ? { marker } : {}) });
      rows.push(...(r.transactions ?? [])); marker = r.marker;
    } while (marker);
    const seen = new Set(cache.memos.map((m) => m.hash));
    const memos = [...cache.memos, ...memosFromAccountTx(rows as never, s.policy.owner).filter((m) => !seen.has(m.hash))];
    await Deno.mkdir(dir(s.policy.switchId), { recursive: true });
    await Deno.writeTextFile(path, JSON.stringify({ cursor: upTo, memos }));
    return memos;
  }

  const lastLedger = { at: 0, l: null as Awaited<ReturnType<typeof validatedLedger>> | null };
  async function ledgerNow() { if (!lastLedger.l || Date.now() - lastLedger.at >= Math.min(30_000, d.pollMs)) { lastLedger.l = await validatedLedger(); lastLedger.at = Date.now(); } return lastLedger.l; }

  async function statusOf(s: Switch): Promise<(DeadmanStatus & { events: DeadmanEvent[]; ledger: Awaited<ReturnType<typeof validatedLedger>> }) | null> {
    const l = await ledgerNow();
    const memos = await memosUpTo(s, l.index);
    const rk = await releaseKeyFor(d.secret, d.network as never, s.policy.switchId);
    const v = await openVerifiers(s.policy, rk.privateKey);
    const events = eventsOf(memos, s.policy.switchId, s.policyHash, v);
    return { ...deadmanStatus(s.policy, events, { now: l.closeTime, paidUntil: s.paidUntil }), events, ledger: l };
  }

  // ─── Alerts and records ──────────────────────────────────────────
  async function alert(to: 'owner' | 'trustees' | 'both', type: string, s: Switch, text: string, record: Signed | null) {
    const urls = [...(to !== 'trustees' ? s.policy.ownerNotify : []), ...(to !== 'owner' ? trusteeUrls(s) : [])];
    if (d.email && s.policy.contacts) {
      try {
        const c = await openContacts(s.policy, (await releaseKeyFor(d.secret, d.network as never, s.policy.switchId)).privateKey);
        const emails = [...(to !== 'trustees' ? c.owner ?? [] : []), ...(to !== 'owner' ? Object.values(c.trustees ?? {}).flat() : [])];
        const claim = d.claimPage ? `\n\nTrustees claim at ${d.claimPage}?node=${encodeURIComponent(d.publicBase)}&switch=${s.policy.switchId} (or: cappz-market deadman-claim --node ${d.publicBase} --switch ${s.policy.switchId}). This email never contains a key or the file.` : '';
        if (emails.length) await d.email.send(emails, `CAPPZ dead-man switch: ${type}`, text + (type === 'released' || type === 'duress' ? claim : ''));
      } catch (e) { console.warn(`[agents] deadman ${s.policy.switchId} email ${type}: ${(e as Error).message}`); }
    }
    for (const url of urls) {
      const host = (() => { try { return new URL(url).hostname; } catch { return ''; } })();
      const init: RequestInit = host.endsWith('ntfy.sh')
        ? { method: 'POST', headers: { 'content-type': 'text/plain', title: `CAPPZ dead-man switch: ${type}` }, body: text }
        : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: `cappz.deadman.${type}`, switchId: s.policy.switchId, text, status: `${d.publicBase}/deadman/switches/${s.policy.switchId}`, record }) };
      await post(url, init).catch((e) => console.warn(`[agents] deadman ${s.policy.switchId} alert ${type} to ${host}: ${(e as Error).message}`));
    }
  }
  const trusteeUrls = (s: Switch) => s.policy.trustees.flatMap((t) => t.notify ?? []);
  async function once(s: Switch, key: string, fn: () => Promise<void>) {
    const path = `${dir(s.policy.switchId)}/notified.json`;
    const done = await readJson<string[]>(path, []);
    if (done.includes(key)) return;
    await fn();
    await Deno.writeTextFile(path, JSON.stringify([...done, key]));
  }
  async function record(s: Switch, eventType: string, payload: Record<string, unknown>, file: 'records' | 'private' = 'records') {
    const r = await d.signed(eventType, `${d.pow}/deadman/${s.policy.switchId}`, { switchId: s.policy.switchId, policyHash: s.policyHash, ...payload });
    await Deno.writeTextFile(`${dir(s.policy.switchId)}/${file}.jsonl`, JSON.stringify(r) + '\n', { append: true });
    return r;
  }
  const iso = (t: number | null) => (t === null ? null : new Date(t).toISOString());

  /** One pass over one switch: records and alerts for whatever changed, release on trigger. */
  async function advance(s: Switch): Promise<void> {
    const id = s.policy.switchId;
    await Deno.mkdir(dir(id), { recursive: true });
    const st = await statusOf(s);
    if (!st) return;
    for (const e of st.events) {
      if (e.kind === 'armed') await once(s, `armed:${e.hash}`, async () => { await record(s, 'DeadmanArmed', { owner: s.policy.owner, txHash: e.hash, at: iso(e.at), ledgerIndex: e.ledgerIndex }); });
      if (e.kind === 'checked-in' || e.kind === 'duress') await once(s, `ck:${e.hash}`, async () => { await record(s, 'DeadmanCheckedIn', { txHash: e.hash, at: iso(e.at), ledgerIndex: e.ledgerIndex }); });
      if (e.kind === 'cancelled' || e.kind === 'duress-cancel') await once(s, `off:${e.hash}`, async () => { await record(s, 'DeadmanCancelled', { txHash: e.hash, at: iso(e.at), ledgerIndex: e.ledgerIndex }); });
      if (e.kind === 'duress' || e.kind === 'duress-cancel') await once(s, `duress:${e.hash}`, async () => {
        const r = await record(s, 'DeadmanDuress', { txHash: e.hash, at: iso(e.at), kind: e.kind, action: s.policy.duress }, 'private');
        await alert('trustees', 'duress', s, `DURESS: the owner of switch ${id} used the duress PIN (${e.kind === 'duress' ? 'check-in' : 'cancel'}, ledger ${e.ledgerIndex}). To anyone watching, the switch ${e.kind === 'duress' ? 'was checked in' : 'looks cancelled'}.${s.policy.duress === 'alert-and-release' ? ' The release is being published now.' : ''} Do not contact the owner on a channel a coercer may see.`, r);
      });
      if (e.kind === 'unrecognised') await once(s, `bad:${e.hash}`, async () => {
        const r = await record(s, 'DeadmanCheckInRejected', { txHash: e.hash, at: iso(e.at), reason: 'the PIN tag matches neither PIN' });
        await alert('owner', 'check-in-rejected', s, `A check-in for switch ${id} from your XRPL account (tx ${e.hash}) did not match your PIN, so it did not count. If it was not you, your account key may be exposed: rotate it, and check in again with your PIN.`, r);
      });
    }
    if ((st.state === 'armed' || st.state === 'warning' || st.state === 'grace') && (s.policy.handovers ?? []).length && Date.now() - (lastHealth.get(id) ?? 0) > DAY) {
      lastHealth.set(id, Date.now());
      const rk = await releaseKeyFor(d.secret, d.network as never, id);
      for (const h of s.policy.handovers ?? []) {
        const blob = await openBytes(h.blob, rk.privateKey);
        const info = await d.ledger<{ account_data?: { Flags?: number; RegularKey?: string } }>('account_info', { account: h.account, ledger_index: 'validated' }).catch(() => ({ account_data: undefined }));
        const objs = await d.ledger<{ account_objects?: Array<{ TicketSequence?: number }> }>('account_objects', { account: h.account, type: 'ticket', ledger_index: 'validated', limit: 400 }).catch(() => ({ account_objects: [] }));
        const problem = handoverHealth(blob, info.account_data ?? null, (objs.account_objects ?? []).map((o) => Number(o.TicketSequence)));
        if (problem) await once(s, `handover:${h.account}:${problem}`, async () => { const r = await record(s, 'DeadmanHandoverBroken', { account: h.account, problem }); await alert('owner', 'handover-broken', s, `Switch ${id}: ${problem}`, r); });
      }
    }
    const key = `${st.deadline}`;
    if (st.state === 'warning') await once(s, `warn:${key}`, () => alert('owner', 'check-in-due', s, `Switch ${id}: check in before ${iso(st.deadline)} (cappz-market deadman-checkin --switch ${id}). After that, ${s.policy.graceDays} days of grace, then the release.`, null));
    if (st.state === 'grace') await once(s, `grace:${key}`, () => alert('owner', 'grace', s, `Switch ${id}: the check-in deadline passed. It releases to your trustees at ${iso(st.triggerAt)} unless you check in now.`, null));
    if (st.paidUntil !== null && st.state !== 'triggered' && st.state !== 'cancelled' && st.state !== 'lapsed' && (st.paidUntil - st.ledger.closeTime < 14 * DAY || !st.covered)) {
      await once(s, `pay:${st.paidUntil}`, () => alert('owner', 'renew', s, `Switch ${id}: paid until ${iso(st.paidUntil)}. ${st.covered ? '' : 'If you stopped checking in now, the switch would lapse before it releases. '}Renew: cappz-market deadman-renew --switch ${id}. After ${LAPSE_GRACE_DAYS} unpaid days the switch stops and your trustees are told.`, null));
    }
    if (st.state === 'triggered') await once(s, 'triggered', async () => {
      const rk = await releaseKeyFor(d.secret, d.network as never, id);
      const release = await releaseOf(s.policy, rk.privateKey);
      // Inheritance: submit each pre-signed handover (signed by the owner; the node holds no key for it).
      const handed = [];
      for (const h of release.handovers ?? []) {
        const r = await d.ledger<{ engine_result?: string; tx_json?: { hash?: string } }>('submit', { tx_blob: h.blob }).catch((e) => ({ engine_result: `not submitted: ${(e as Error).message}`, tx_json: {} as { hash?: string } }));
        handed.push({ account: h.account, heir: h.heir, ticketSequence: h.ticketSequence, txHash: r.tx_json?.hash ?? null, result: r.engine_result ?? 'unknown' });
      }
      const r = await record(s, 'DeadmanTriggered', {
        triggeredBy: st.triggeredBy, triggerAt: iso(st.triggerAt), lastCheckIn: st.lastCheckIn ? { txHash: st.lastCheckIn.hash, at: iso(st.lastCheckIn.at), ledgerIndex: st.lastCheckIn.ledgerIndex } : null,
        armedAt: iso(st.armedAt), ledger: { index: st.ledger.index, hash: st.ledger.hash, closeTime: iso(st.ledger.closeTime) },
        rule: `No check-in from ${s.policy.owner} with this switch's PIN tag in validated ledgers up to ${st.ledger.index} after ${iso(st.lastCheckIn?.at ?? st.armedAt)}; due ${s.policy.checkInDays} + ${s.policy.graceDays} days later. Re-check: account_tx for the owner up to that ledger.`,
        releaseSha256: await sha256Hex(new TextEncoder().encode(JSON.stringify(release))),
        ...(handed.length ? { handovers: handed } : {}),
      });
      await Deno.writeTextFile(`${dir(id)}/release.json`, JSON.stringify({ release, record: r }, null, 2));
      const how = `Each trustee: cappz-market deadman-claim --node ${d.publicBase} --switch ${id} --trustee <your id> --key <your encryption key file>. ${s.policy.threshold} of ${s.policy.trustees.length} trustees must combine their shares.${s.policy.escrows.length ? ` ${s.policy.escrows.length} escrow(s) can now be finished by anyone (--finish).` : ''}${handed.length ? ` Account control handed over: ${handed.map((h) => `${h.account} → ${h.heir} (${h.result})`).join('; ')}. Each heir now signs for that account with their own key; they should move the funds or set up their own keys.` : ''}`;
      await alert('trustees', 'released', s, `Switch ${id} has triggered and released.${s.policy.message ? ` The owner's note: ${s.policy.message}` : ''} ${how}`, r);
      await alert('owner', 'released', s, `Switch ${id} has triggered: the release to your trustees is published.`, r);
    });
    if (st.state === 'cancelled') await once(s, 'cancelled', () => alert('trustees', 'cancelled', s, `Switch ${id} was cancelled by its owner. Nothing will be released from it.`, null));
    if (st.state === 'lapsed') await once(s, 'lapsed', async () => {
      const r = await record(s, 'DeadmanLapsed', { paidUntil: iso(st.paidUntil), lapseAt: iso(st.lapseAt) });
      await alert('both', 'lapsed', s, `Switch ${id} is no longer watched: it was paid until ${iso(st.paidUntil)} and was not renewed within ${LAPSE_GRACE_DAYS} days. Nothing was released.`, r);
    });
  }

  const final = new Set<string>();
  const lastHealth = new Map<string, number>();
  let last = 0;
  /** Called from the agents' 15 s loop; does real work every pollMs. */
  async function tick(force = false): Promise<void> {
    if (!force && Date.now() - last < d.pollMs) return;
    last = Date.now();
    for (const s of (await switches()).values()) {
      if (final.has(s.policy.switchId)) continue;
      try {
        await advance(s);
        const done = await readJson<string[]>(`${dir(s.policy.switchId)}/notified.json`, []);
        if (done.some((k) => k === 'triggered' || k === 'cancelled' || k === 'lapsed')) final.add(s.policy.switchId);
      } catch (e) { console.warn(`[agents] deadman ${s.policy.switchId}:`, (e as Error).message); }
    }
  }

  // ─── Routes ──────────────────────────────────────────────────────
  const ROUTE = /^\/agents\/deadman\/(release-key|switches)\/(dms-[0-9a-f]{16})(?:\/(content|release))?\/?$/;
  async function route(req: Request, url: URL): Promise<Response | null> {
    const m = ROUTE.exec(url.pathname);
    if (!m) return null;
    const [, area, id, sub] = m;
    if (area === 'release-key') {
      if (req.method !== 'GET' || sub) return d.json(405, { error: 'GET /deadman/release-key/<switchId>' });
      const rk = await releaseKeyFor(d.secret, d.network as never, id);
      const r = await d.signed('DeadmanReleaseKey', `${d.pow}/deadman/${id}`, { switchId: id, network: d.network, releaseKey: rk.publicKey });
      return d.json(200, { switchId: id, network: d.network, releaseKey: rk.publicKey, node: { base: d.publicBase, releaseKey: rk.publicKey }, record: r,
        plans: (Object.keys(DEADMAN_PLANS) as DeadmanPlanId[]).map((id) => ({ id, label: DEADMAN_PLANS[id].label, days: DEADMAN_PLANS[id].days, maxCount: DEADMAN_PLANS[id].max, priceXrp: d.prices[id] })),
        prices: d.prices, lifetimeYears: LIFETIME_YEARS,
        // Before 16.8.0 clients read these: their {periods} input is months.
        pricePerPeriod: d.prices.month, periodDays: PERIOD_DAYS });
    }
    const s = (await switches()).get(id);
    if (!s) return d.json(404, { error: `No paid switch ${id} on this node.` });
    const released = await readJson<{ release: unknown; record: Signed } | null>(`${dir(id)}/release.json`, null);
    if (req.method === 'POST' && sub === 'content') {
      if (!s.policy.content) return d.json(409, { error: 'This switch was made without content.' });
      try { await Deno.stat(`${dir(id)}/content.bin`); return d.json(409, { error: 'The content is already stored: it never changes (a new content is a new switch).' }); } catch (e) { onlyMissing(e); }
      if (Number(req.headers.get('content-length') ?? 0) > s.policy.content.bytes) return d.json(413, { error: `The policy says ${s.policy.content.bytes} bytes.` });
      const bytes = new Uint8Array(await req.arrayBuffer());
      if (bytes.length !== s.policy.content.bytes || await sha256Hex(bytes) !== s.policy.content.sha256) return d.json(422, { error: 'The bytes are not the content the policy names (size or SHA-256 differ).' });
      await Deno.mkdir(dir(id), { recursive: true });
      await Deno.writeFile(`${dir(id)}/content.bin`, bytes);
      const r = await record(s, 'DeadmanContentStored', { sha256: s.policy.content.sha256, bytes: bytes.length });
      return d.json(200, { stored: true, record: r });
    }
    if (req.method !== 'GET') return d.json(405, { error: 'Method not allowed.' });
    if (sub === 'release') return released ? d.json(200, released) : d.json(404, { error: 'Not released.' });
    if (sub === 'content') {
      if (!released) return d.json(403, { error: 'The content is served only after the switch has triggered.' });
      try { return new Response(await Deno.readFile(`${dir(id)}/content.bin`), { headers: { 'content-type': 'application/octet-stream', 'x-sha256': s.policy.content?.sha256 ?? '', ...d.cors } }); }
      catch (e) { onlyMissing(e); return d.json(404, { error: 'The owner never uploaded the content.' }); }
    }
    const st = await statusOf(s).catch(() => null);
    let contentStored = false; try { await Deno.stat(`${dir(id)}/content.bin`); contentStored = true; } catch (e) { onlyMissing(e); }
    return d.json(200, {
      switchId: id, owner: s.policy.owner, network: d.network, policyHash: s.policyHash,
      state: st?.publicState ?? 'unknown', deadline: iso(st?.deadline ?? null), triggerAt: iso(st?.triggerAt ?? null), warnFrom: iso(st?.warnFrom ?? null),
      lastCheckIn: st?.lastCheckIn ? { txHash: st.lastCheckIn.hash, at: iso(st.lastCheckIn.at) } : null,
      paidUntil: iso(s.paidUntil), coveredIfNoMoreCheckIns: st?.covered ?? null, trustees: s.policy.trustees.map((t) => ({ id: t.id, label: t.label ?? null })), threshold: s.policy.threshold,
      content: s.policy.content ? { sha256: s.policy.content.sha256, bytes: s.policy.content.bytes, stored: contentStored } : null,
      escrows: s.policy.escrows.map((e) => ({ sequence: e.sequence, destination: e.destination, amountDrops: e.amountDrops })),
      ledger: st ? { index: st.ledger.index, closeTime: iso(st.ledger.closeTime) } : null,
      released: !!released, records: await readJsonl<Signed>(`${dir(id)}/records.jsonl`),
    });
  }

  console.log(`[agents] dead-man switch: ${d.prices.year} XRP a year or ${d.prices.month} XRP a month, ledger read every ${Math.round(d.pollMs / 1000)} s, content up to ${Math.floor(d.maxContentBytes / 1024)} KB`);
  return { agent, check, route, tick, switches };
}
