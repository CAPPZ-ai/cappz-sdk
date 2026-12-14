/**
 * Multi-chain outflow agents for the edge node (16.10.0), on the SDK's outflow guard (src/lib/treasury/outflowGuard).
 *
 *   outflow-guard        The node is the guard co-signer for a vault GROUP: guarded accounts on the XRP Ledger, EVM
 *                        chains (nested Safes), Bitcoin (Taproot), Solana (SPL token multisig) and Cardano (native
 *                        script or Plutus validator), under one owner-signed policy with per-leg caps and one
 *                        combined rolling-window budget. It co-signs only inside the policy, one decision at a time
 *                        per group; watches every leg every block; signs an alert for any outflow it did not approve,
 *                        any change of control and any delegation; and on the owners' triggers pauses itself and
 *                        calls the owners' webhook. Pay first (per leg, per period); the period report is free.
 *   outflow-watch        Read-only: the same per-block watch for accounts this node does not guard — outflows outside
 *                        the declared allowlist and caps (or not announced in the owner's signed feed), changes of
 *                        control, delegations and gaps, as signed alerts and a signed report. Pay first, per leg-day.
 *   delegation-exposure  Read-only signed report on EVM addresses: EIP-7702 delegations, funds held where no guard
 *                        can stand (EOAs), and token allowances to spenders that are not allowed. Pay on completion.
 *
 * Guard keys: guardSeed(CAPPZ_OUTFLOW_GUARD_SECRET, groupId, ledger, legId) — nothing per vault is stored; back the
 * secret up (losing it freezes routine outflows until the owners' recovery path replaces the guard).
 * Ledger endpoints: CAPPZ_LEDGER_RPC_<LEDGER> (e.g. CAPPZ_LEDGER_RPC_EVM_11155111, CAPPZ_LEDGER_RPC_BITCOIN_TESTNET4
 * for an Esplora API, CAPPZ_LEDGER_RPC_SOLANA_DEVNET, CAPPZ_LEDGER_RPC_CARDANO_PREPROD for a Koios API); the
 * XRP Ledger uses the node's usual servers. Only ledgers with an endpoint are offered, and a testnet instance
 * guards test networks only (a free test record can never pass for a paid one).
 *
 * The node never moves funds anywhere but back into a vault: containment pauses co-signing, calls the owners'
 * webhook, and co-signs self-spends (input rotation, nonce burns) the operators submit.
 */
import { createPaidAgent, defineAgentOffer, type JobStore, type XrplNetwork } from '../../../src/lib/agentKit/paidAgent.ts';
import { canonicalJson, fromHex, sha256HexOf, utf8 } from '../../../src/lib/identity/canonical.ts';
import { ed25519 } from '@noble/curves/ed25519.js';
import {
  OUTFLOW_ADAPTERS, LEDGERS, acceptPolicy, classifyBaseline, containmentFor, decideCosign, groupPolicyProblem, guardIdentities, guardSeed,
  ledgerById, policyHashV2, reconcileGroup, replayControl, setupStatus, tierMatches, worstCaseLossV2,
  xrplReader, evmReader, bitcoinReader, solanaReader, cardanoReader, readDelegationExposure, delegationExposure,
  xrplLegSetupTransactions, bitcoinVault, cardanoNativeVault, splMultisigLayout,
  type ControlRecord, type GroupReconReport, type GuardDeps, type LedgerContext, type LedgerDef, type LedgerReader, type OutflowApprovalV2,
  type OutflowGroupPolicy, type OutflowLeg, type ReconFindingV2, type SetupCheck, type SignedGroupPolicy, type SpentV2, type ValidatedOutflow,
} from '../../../src/lib/treasury/outflowGuard/index.ts';
import { safeFetch, type Resolver } from './publicUrl.ts';

// deno-lint-ignore no-explicit-any
type Signed = any;
type Json = (code: number, body: unknown) => Response;

const DAY = 86_400_000;
/** How often each family's legs are read: about one block (Bitcoin: once a minute). */
export const POLL_MS: Record<string, number> = { xrpl: 5_000, evm: 12_000, solana: 5_000, cardano: 20_000, bitcoin: 60_000 };
/** Consecutive failed reads before a leg is reported as a gap. */
export const GAP_AFTER = 3;

export interface OutflowDeps {
  network: XrplNetwork; payTo: string; pow: string; publicBase: string; nodeKeyHex: string; dataDir: string;
  /** 64 hex; without it the guard is not offered (watch and exposure still are). */
  secret?: string;
  prices: { guardPerLeg: number; watchPerLegDay: number; exposure: number };
  guardDays: number;
  /** Ledger id → endpoint URL (JSON-RPC, Esplora or Koios base); bearer tokens optional. */
  endpoints: Record<string, string>;
  auth?: Record<string, string>;
  xrplRpc: (network: XrplNetwork, method: string, params: Record<string, unknown>) => Promise<unknown>;
  ownHosts: readonly string[];
  fileJobStore: (dir: string) => Promise<JobStore>;
  signed: (eventType: string, targetAddress: string, payload: Record<string, unknown>) => Promise<Signed>;
  evidenceFor: (hashes: Iterable<unknown>) => Record<string, unknown>;
  verifyHow: string; json: Json;
  fetchImpl?: typeof fetch; now?: () => number;
  /** DNS for the public-address check of alert and webhook URLs (tests inject one). */
  resolve?: Resolver;
}

/** `evm/11155111` → CAPPZ_LEDGER_RPC_EVM_11155111. */
export const endpointEnvName = (ledgerId: string) => `CAPPZ_LEDGER_RPC_${ledgerId.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
export const authEnvName = (ledgerId: string) => `CAPPZ_LEDGER_AUTH_${ledgerId.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;

// ── Small file helpers ───────────────────────────────────────────────────────

// 16.14.1: an unclean stop (a killed process, a power cut) can leave a file zero-filled or cut short. Before, one damaged
// file made that watch fail every tick forever. Now: state is written atomically (temp file, then rename); a damaged JSON
// file is set aside as <name>.damaged-<time> and the caller learns it (a gap is raised, never silence); a damaged JSONL line
// is skipped and counted.
const blank = (l: string) => !l.replace(/\u0000/g, '').trim();
const warnedFiles = new Set<string>();
async function readJsonl<T>(path: string): Promise<T[]> {
  let text: string;
  try { text = await Deno.readTextFile(path); } catch (e) { if (e instanceof Deno.errors.NotFound) return []; throw e; }
  const out: T[] = []; let bad = 0;
  for (const l of text.split('\n')) { if (blank(l)) continue; try { out.push(JSON.parse(l) as T); } catch { bad++; } }
  if (bad && !warnedFiles.has(path)) { warnedFiles.add(path); console.warn(`[agents] ${path}: skipped ${bad} damaged line(s) (an unclean stop?); the rest is read.`); }
  return out;
}
const appendJsonl = (path: string, v: unknown) => Deno.writeTextFile(path, JSON.stringify(v) + '\n', { append: true });
/** A JSON file, or the default; `damaged` names where a file that could not be parsed was set aside. */
async function readJsonChecked<T>(path: string, d: T): Promise<{ value: T; damaged?: string }> {
  let text: string;
  try { text = await Deno.readTextFile(path); } catch (e) { if (e instanceof Deno.errors.NotFound) return { value: d }; throw e; }
  try { return { value: JSON.parse(text) as T }; } catch {
    const aside = `${path}.damaged-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    await Deno.rename(path, aside).catch(() => undefined);
    console.warn(`[agents] ${path} could not be parsed (${blank(text) ? 'blank or zero-filled' : 'cut short or damaged'}); set aside as ${aside}.`);
    return { value: d, damaged: aside };
  }
}
async function readJson<T>(path: string, d: T): Promise<T> { return (await readJsonChecked(path, d)).value; }
async function writeJson(path: string, v: unknown): Promise<void> {
  const tmp = `${path}.tmp`;
  await Deno.writeTextFile(tmp, JSON.stringify(v));
  await Deno.rename(tmp, path);
}
/** One line per repeating failure: the first, then at most once an hour with how many times it repeated. */
function quietLog() {
  const seen = new Map<string, { msg: string; at: number; repeats: number }>();
  return (key: string, msg: string, nowMs: number) => {
    const h = seen.get(key);
    if (h && h.msg === msg && nowMs - h.at < 3_600_000) { h.repeats++; return; }
    console.warn(h && h.msg === msg ? `${msg} (repeated ${h.repeats} more times in the last hour)` : msg);
    seen.set(key, { msg, at: nowMs, repeats: 0 });
  };
}

/** Serializes work per key (a group): two co-signs can never both fit room meant for one. */
function keyedQueue() {
  const tails = new Map<string, Promise<unknown>>();
  return <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    const prev = tails.get(key) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    tails.set(key, run.catch(() => null));
    return run;
  };
}

// ── Ledger readers from configured endpoints ─────────────────────────────────

/** A ledger endpoint's JSON body; a blank or non-JSON answer is named as such (16.14.1), not a bare parser error. */
async function rpcJson<T>(r: Response, what: string): Promise<T> {
  const text = await r.text();
  if (blank(text)) throw new Error(`${what}: the endpoint answered with an empty body`);
  try { return JSON.parse(text) as T; } catch { throw new Error(`${what}: the endpoint answered with something that is not JSON (${text.replace(/\s+/g, ' ').slice(0, 60)}…)`); }
}

function makeReaders(d: OutflowDeps) {
  const doFetch = d.fetchImpl ?? fetch;
  const cache = new Map<string, LedgerReader | null>();
  const headers = (id: string) => ({ 'content-type': 'application/json', ...(d.auth?.[id] ? { authorization: `Bearer ${d.auth[id]}` } : {}) });
  const jsonRpc = (id: string, url: string) => async <T>(method: string, params: unknown[]): Promise<T> => {
    const r = await doFetch(url, { method: 'POST', headers: headers(id), body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(20_000) });
    if (!r.ok) throw new Error(`${method}: HTTP ${r.status}`);
    const j = await rpcJson<{ result?: T; error?: { message?: string } }>(r, method);
    if (j.error) throw new Error(`${method}: ${j.error.message ?? 'error'}`);
    return j.result as T;
  };
  const base = (url: string) => url.replace(/\/+$/, '');
  return (ledger: LedgerDef): LedgerReader | null => {
    if (cache.has(ledger.id)) return cache.get(ledger.id)!;
    let r: LedgerReader | null = null;
    if (ledger.family === 'xrpl') {
      const net = ledger.id.split('/')[1] as XrplNetwork;
      if (tierMatches(d.network, ledger)) r = xrplReader((<T>(m: string, p: Record<string, unknown>) => d.xrplRpc(net, m, p) as Promise<T>) as never);
    } else {
      const url = d.endpoints[ledger.id];
      if (url) {
        if (ledger.family === 'evm' || ledger.family === 'solana') r = (ledger.family === 'evm' ? evmReader : solanaReader)(jsonRpc(ledger.id, url) as never);
        else if (ledger.family === 'bitcoin') r = bitcoinReader((path: string, init?: RequestInit) => doFetch(base(url) + path, { ...init, signal: AbortSignal.timeout(20_000) }));
        else if (ledger.family === 'cardano') r = cardanoReader(async (path: string, body?: unknown) => {
          const res = await doFetch(base(url) + path, body === undefined ? { headers: headers(ledger.id), signal: AbortSignal.timeout(20_000) } : { method: 'POST', headers: headers(ledger.id), body: JSON.stringify(body), signal: AbortSignal.timeout(20_000) });
          if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
          return rpcJson(res, path);
        });
      }
    }
    cache.set(ledger.id, r);
    return r;
  };
}

/** Where a reader's outflow cursor starts when a leg is first watched: from now on (earlier outflows are not ours to account for). */
async function initialCursor(reader: LedgerReader, leg: OutflowLeg, family: string): Promise<number> {
  const ctx = await reader.context(leg);
  if (family === 'solana' || family === 'cardano') {
    const tip = (ctx as LedgerContext & { cursorHeight?: number }).cursorHeight;
    if (typeof tip === 'number') return tip;
  }
  return Math.max(0, ctx.height - 1);
}

// ── Per-scope leg watching (a guarded group, or a watch job) ─────────────────

interface LegWatchState { cursor: Record<string, number>; failures: Record<string, number>; gapAlerted: Record<string, boolean>; activatedAt: string; /** 16.14.1: set when the saved state was damaged and watching restarts from the current block; cleared once the gap is raised. */ restarted?: string }

function legWatcher(dir: string) {
  const statePath = `${dir}/watch-state.json`;
  const txPath = (legId: string) => `${dir}/txs-${legId}.jsonl`;
  return {
    state: async (): Promise<LegWatchState> => {
      const r = await readJsonChecked<LegWatchState>(statePath, { cursor: {}, failures: {}, gapAlerted: {}, activatedAt: new Date().toISOString() });
      if (!r.damaged) return r.value;
      // Saved at once, so the gap is raised even if this tick polls nothing.
      const fresh = { ...r.value, restarted: `The node's saved watch state was damaged (set aside as ${r.damaged.split('/').pop()}); watching restarted from the current block, so outflows between the last good read and now were not checked.` };
      await writeJson(statePath, fresh);
      return fresh;
    },
    save: (s: LegWatchState) => writeJson(statePath, s),
    txs: (legId: string) => readJsonl<ValidatedOutflow>(txPath(legId)),
    /** Poll one leg: new transactions appended (deduplicated); returns what it read or the error. */
    async poll(s: LegWatchState, leg: OutflowLeg, reader: LedgerReader, family: string): Promise<{ ok: boolean; complete: boolean; added: ValidatedOutflow[]; error?: string }> {
      try {
        if (s.cursor[leg.id] === undefined) s.cursor[leg.id] = await initialCursor(reader, leg, family);
        const r = await reader.outflows(leg, s.cursor[leg.id]);
        const seen = new Set((await readJsonl<ValidatedOutflow>(txPath(leg.id))).map((t) => t.txid));
        const added = r.txs.filter((t) => !seen.has(t.txid));
        for (const t of added) await appendJsonl(txPath(leg.id), t);
        s.cursor[leg.id] = Math.max(s.cursor[leg.id], r.head);
        s.failures[leg.id] = 0;
        return { ok: true, complete: r.complete, added };
      } catch (e) {
        s.failures[leg.id] = (s.failures[leg.id] ?? 0) + 1;
        return { ok: false, complete: false, added: [], error: (e as Error).message };
      }
    },
  };
}

// ── Input validation ─────────────────────────────────────────────────────────

export interface GuardInput { policy: SignedGroupPolicy; history?: SignedGroupPolicy[]; alertUrl?: string; label?: string }
export interface WatchLegInput { id: string; ledger: string; account: string; destinations?: OutflowLeg['destinations']; limits?: OutflowLeg['limits']; setup?: Record<string, unknown> }
export interface WatchInput { legs: WatchLegInput[]; days?: number; windowHours?: number; alertUrl?: string; feedKey?: string; label?: string }
export interface ExposureInput { ledger: string; addresses: string[]; knownDelegates?: string[]; allowedSpenders?: string[]; blocks?: number; /** 16.10.2: token contracts whose approvals to read (served by public endpoints). */ tokens?: string[] }

export async function createOutflow(d: OutflowDeps) {
  const now = d.now ?? Date.now;
  const readers = makeReaders(d);
  const adaptersOffered = Object.fromEntries(Object.entries(OUTFLOW_ADAPTERS).filter(([family]) => LEDGERS.some((l) => l.family === family && tierMatches(d.network, l) && readers(l)))) as GuardDeps['adapters'];
  const offeredLedgers = LEDGERS.filter((l) => tierMatches(d.network, l) && readers(l)).map((l) => l.id);
  const deps: GuardDeps = { adapters: adaptersOffered, readers, seed: (g, l, i) => guardSeed(d.secret!, g, l, i) };
  const policyOpts = { adapters: adaptersOffered, paymentNetwork: d.network };
  const queue = keyedQueue();
  const groupsDir = `${d.dataDir}/groups`;
  const gdir = (groupId: string) => `${groupsDir}/${groupId}`;
  const target = (groupId: string) => `${d.pow}/outflow/${groupId}`;
  const urlRules = { httpsOnly: true, ownHosts: d.ownHosts, ...(d.resolve ? { resolve: d.resolve } : {}) };

  const postAlert = (url: string | undefined, record: Signed) => {
    if (!url) return;
    void safeFetch(url, { method: 'POST', ...urlRules, fetchImpl: d.fetchImpl, timeoutMs: 15_000, maxBytes: 4096, maxRedirects: 0, headers: { 'content-type': 'application/json', 'x-cappz-signer': d.nodeKeyHex }, body: JSON.stringify({ record, verify: d.verifyHow }) })
      .then((r) => { if (!r.ok) console.warn(`[agents] outflow alert POST to ${url}: ${r.error ?? r.status}`); });
  };

  // ── Group state, replayed from files ──
  const policies = (g: string) => readJsonl<SignedGroupPolicy & { acceptedAt: string; policyHash: string }>(`${gdir(g)}/policies.jsonl`);
  const head = async (g: string): Promise<OutflowGroupPolicy | null> => (await policies(g)).at(-1)?.policy ?? null;
  const approvals = (g: string) => readJsonl<OutflowApprovalV2>(`${gdir(g)}/approvals.jsonl`);
  const controls = (g: string) => readJsonl<ControlRecord>(`${gdir(g)}/control.jsonl`);
  const alerts = (g: string) => readJsonl<Signed>(`${gdir(g)}/alerts.jsonl`);
  const guardState = async (g: string, p: OutflowGroupPolicy) => replayControl(await controls(g), p.owners, g);

  /** Accept a signed policy (or a chain of them) as the group's head; returns why not. */
  async function adopt(input: GuardInput): Promise<string | null> {
    const g = input.policy.policy.groupId;
    await Deno.mkdir(gdir(g), { recursive: true });
    for (const sp of [...(input.history ?? []), input.policy]) {
      const h = await head(g);
      const r = await acceptPolicy(sp, h, policyOpts);
      if (!r.ok) return r.message;
      if (!h || r.policyHash !== await policyHashV2(h)) {
        await appendJsonl(`${gdir(g)}/policies.jsonl`, { ...sp, acceptedAt: new Date(now()).toISOString(), policyHash: r.policyHash });
        const rec = await d.signed('OutflowPolicyAccepted', target(g), { groupId: g, policyHash: r.policyHash, version: sp.policy.version, signers: r.signers, legs: sp.policy.legs.map((l) => ({ id: l.id, ledger: l.ledger, account: l.account })) });
        await appendJsonl(`${gdir(g)}/decisions.jsonl`, rec);
      }
    }
    return null;
  }

  /** Why this input could not be adopted now (checked when the job is created and again when it starts). */
  async function guardCheck(i: unknown): Promise<string | null> {
    const x = i as GuardInput;
    if (!x?.policy?.policy) return 'Send {"input":{"policy":{"policy":{…},"signatures":[…]}}}.';
    if (x.history !== undefined && (!Array.isArray(x.history) || x.history.length > 20)) return 'input.history: up to 20 earlier signed policies, oldest first.';
    if (x.alertUrl !== undefined) { try { if (new URL(x.alertUrl).protocol !== 'https:') return 'input.alertUrl must be https.'; } catch { return 'input.alertUrl must be a URL.'; } }
    let h = await head(x.policy.policy.groupId).catch(() => null);
    for (const sp of [...(x.history ?? []), x.policy]) {
      const r = await acceptPolicy(sp, h, policyOpts);
      if (!r.ok) return `${r.code}: ${r.message}`;
      h = sp.policy;
    }
    return null;
  }

  // ── Paid periods ──
  const guardStore = await d.fileJobStore(`${d.dataDir}/outflow-guard`);
  async function periods(g: string): Promise<Array<{ jobId: string; start: number; end: number; alertUrl?: string }>> {
    const out = [];
    for (const j of await guardAgent.jobs()) {
      const x = j.input as GuardInput;
      if (x?.policy?.policy?.groupId !== g) continue;
      const paid = (await guardStore.eventsFor!(j.jobId)).find((e) => e.type === 'StagePaid' && e.stage === 0);
      if (paid) { const start = Date.parse(paid.at); out.push({ jobId: j.jobId, start, end: start + d.guardDays * DAY, alertUrl: x.alertUrl }); }
    }
    return out;
  }
  const activeGroups = async (): Promise<string[]> => {
    const gs = new Set<string>();
    for (const j of await guardAgent.jobs()) if (j.state === 'working') gs.add((j.input as GuardInput).policy.policy.groupId);
    const out = [];
    for (const g of gs) if ((await periods(g)).some((p) => now() >= p.start && now() < p.end) && await head(g)) out.push(g);
    return out;
  };

  const guardAgent = createPaidAgent({
    offer: defineAgentOffer({
      name: 'CAPPZ multi-chain outflow guard',
      description: `This node becomes the independent guard co-signer for a group of hot wallets on several chains (XRP Ledger, EVM chains through nested Safes, Bitcoin Taproot, Solana token multisig, Cardano native or Plutus scripts) for ${d.guardDays} days. A stolen operator key — or every operator key — cannot move money without the guard, and the guard co-signs only inside the owners' signed policy: allowed destinations, per-transaction and rolling-window caps per chain, one combined budget across all chains, the next nonce or unspent inputs only, short expiry, never a change of control or a delegation (EIP-7702) or a durable nonce. Every leg is read every block; any outflow it did not approve, change of control or delegation is a signed alert, and on the owners' triggers it pauses itself and calls their webhook. ${d.prices.guardPerLeg} XRP per guarded account per ${d.guardDays} days, paid first; the period report is free.`,
      payTo: d.payTo, network: d.network, currency: 'XRP', price: d.prices.guardPerLeg,
      stages: [
        { label: `Pay: guard active for ${d.guardDays} days`, kind: 'upfront', share: 1, deliverable: `POST ${d.publicBase}/outflow-guard/cosign/<groupId> co-signs in-policy transactions on every leg; every decision signed; per-block watch with alerts` },
        { label: 'Period ended: signed report', kind: 'completion', share: 0, deliverable: 'Every decision, the period\'s reconciliation, alerts and the setup of every leg at the end, signed (JSON). Nothing more to pay.' },
      ],
    }),
    store: guardStore,
    priceFor: (i) => Number((d.prices.guardPerLeg * Math.max(1, (i as GuardInput)?.policy?.policy?.legs?.length ?? 1)).toFixed(6)),
    work: async ({ jobId, input }) => {
      const x = input as GuardInput;
      if (!d.secret) throw new Error('This node no longer offers the outflow guard (CAPPZ_OUTFLOW_GUARD_SECRET unset).');
      const problem = await queue(x.policy.policy.groupId, () => adopt(x));
      if (problem) throw new Error(`The policy could not be adopted: ${problem}`);
      const g = x.policy.policy.groupId;
      const p = (await periods(g)).find((q) => q.jobId === jobId);
      if (!p) throw new Error('The payment is not recorded yet.');
      while (now() < p.end) await new Promise((r) => setTimeout(r, Math.min(DAY, p.end - now())));
      return closeReport(jobId, g, p.start, p.end);
    },
  });

  async function reconcileNow(g: string, policy: OutflowGroupPolicy, failures: Record<string, number> = {}): Promise<GroupReconReport> {
    const w = legWatcher(gdir(g));
    const reads = await Promise.all(policy.legs.map(async (leg) => ({ legId: leg.id, txs: await w.txs(leg.id), complete: true, ...((failures[leg.id] ?? 0) >= GAP_AFTER ? { error: `${failures[leg.id]} reads in a row failed` } : {}) })));
    return reconcileGroup(policy, await approvals(g), reads);
  }

  async function closeReport(jobId: string, g: string, start: number, end: number) {
    const policy = (await head(g))!;
    const recon = await reconcileNow(g, policy, (await legWatcher(gdir(g)).state()).failures);
    const setup = await setupStatus(deps, policy).catch(() => []);
    const decisions = (await readJsonl<Signed>(`${gdir(g)}/decisions.jsonl`)).filter((r) => Date.parse(r.timestamp) >= start && Date.parse(r.timestamp) < end);
    const al = (await alerts(g)).filter((r) => Date.parse(r.timestamp) >= start && Date.parse(r.timestamp) < end);
    const report = await d.signed('OutflowGuardPeriodClosed', target(g), {
      jobId, groupId: g, policyHash: await policyHashV2(policy), periodStart: new Date(start).toISOString(), periodEnd: new Date(end).toISOString(),
      decisions: decisions.length, approved: decisions.filter((r) => r.payload?.approved === true).length, decisionsSha256: await sha256HexOf(JSON.stringify(decisions)),
      reconciliation: { clean: recon.clean, reportHash: recon.reportHash, unapproved: recon.findings.filter((f) => f.state === 'unapproved').length, gaps: recon.gaps.length },
      alerts: al.length, setupAtEnd: setup.map((s) => ({ legId: s.legId, state: s.check.state })), worstCase: worstCaseLossV2(policy, (leg) => OUTFLOW_ADAPTERS[ledgerById(leg.ledger)!.family]),
    });
    const named = [...decisions, ...al].map((r) => r.payload?.signerDeclaration);
    return { report, decisions, alerts: al, reconciliation: recon, setup, ...d.evidenceFor([report.payload.signerDeclaration, ...named]), verify: d.verifyHow };
  }

  // ── Co-sign ──
  const contexts = new Map<string, Map<string, LedgerContext>>();
  const setupCache = new Map<string, { at: number; legs: Array<{ legId: string; ledger: string; guard: string; check: SetupCheck }> }>();
  async function setupFor(g: string, policy: OutflowGroupPolicy) {
    const c = setupCache.get(g);
    if (c && now() - c.at < 300_000) return c.legs;
    const legs = await setupStatus(deps, policy);
    setupCache.set(g, { at: now(), legs });
    return legs;
  }

  function cosign(g: string, legId: string, unsigned: unknown): Promise<{ code: number; body: unknown }> {
    return queue(g, async () => {
      const policy = await head(g);
      if (!policy) return { code: 404, body: { error: 'Unknown group: hire the guard with its signed policy first.' } };
      if (!(await periods(g)).some((p) => now() >= p.start && now() < p.end)) return { code: 402, body: { error: 'No paid guard period is active for this group.' } };
      if (!policy.legs.some((l) => l.id === legId)) return { code: 422, body: { error: `No leg ${legId} in the group's policy.` } };
      const st = await guardState(g, policy);
      const recon = await reconcileNow(g, policy);
      const r = await decideCosign(deps, { policy, legId, unsigned, approvals: await approvals(g), recon, contexts: contexts.get(g) ?? new Map(), paused: st.state === 'paused' ? { because: st.because, since: st.since } : null, now: new Date(now()).toISOString() });
      if (r.decision.approved) await appendJsonl(`${gdir(g)}/approvals.jsonl`, r.decision.approval);
      const record = await d.signed('OutflowCosignDecided', target(g), {
        groupId: g, legId, ledger: policy.legs.find((l) => l.id === legId)!.ledger, approved: r.decision.approved,
        ...(r.decision.approved ? { approval: r.decision.approval } : { reasons: r.decision.reasons }), facts: r.parsed?.facts ?? null,
      });
      await appendJsonl(`${gdir(g)}/decisions.jsonl`, record);
      const leg = (await setupFor(g, policy).catch(() => [])).find((s) => s.legId === legId);
      const warning = leg && leg.check.state !== 'guard-load-bearing' ? `The guard is not load-bearing on leg ${legId} (${leg.check.state}): a key other than the guard can still move money. GET ${d.publicBase}/outflow-guard/status/${g} lists the findings.` : undefined;
      return { code: r.decision.approved ? 200 : 422, body: { approved: r.decision.approved, ...(r.decision.approved ? { signature: r.signature, approval: r.decision.approval } : { reasons: r.decision.reasons }), record, ...(warning ? { warning } : {}) } };
    });
  }

  // ── Watch (guarded groups) ──
  const lastPoll = new Map<string, number>();
  const watching = new Set<string>();
  const logOnce = quietLog();
  async function watchGroup(g: string) {
    if (watching.has(g)) return;
    watching.add(g);
    try {
      const policy = (await head(g))!;
      const w = legWatcher(gdir(g));
      const s = await w.state();
      const ctxs = contexts.get(g) ?? new Map<string, LedgerContext>();
      contexts.set(g, ctxs);
      const incomplete: string[] = [];
      let polled = false;
      for (const leg of policy.legs) {
        const ledger = ledgerById(leg.ledger)!;
        const key = `${g}|${leg.id}`;
        if (now() - (lastPoll.get(key) ?? 0) < POLL_MS[ledger.family]) continue;
        lastPoll.set(key, now());
        const reader = readers(ledger);
        if (!reader) { s.failures[leg.id] = GAP_AFTER; continue; }
        polled = true;
        const r = await w.poll(s, leg, reader, ledger.family);
        if (r.ok) { try { ctxs.set(leg.id, await reader.context(leg)); } catch { /* liveness falls back to "live" */ } }
        if (r.ok && !r.complete) incomplete.push(leg.id);
      }
      if (!polled) return;
      const recon = await reconcileNow(g, policy, s.failures);
      const al = await alerts(g);
      const alerted = new Set(al.map((a) => `${a.payload?.legId}|${a.payload?.txid}|${a.payload?.state}`));
      const fresh = recon.findings.filter((f) => ['unapproved', 'delegation', 'governance-change'].includes(f.state) && !alerted.has(`${f.legId}|${f.txid}|${f.state}`));
      const restartedLegs = s.restarted ? policy.legs.map((l) => l.id) : [];
      const gaps = [...recon.gaps.map((x) => x.legId), ...incomplete].filter((legId) => !s.gapAlerted[legId]).concat(restartedLegs);
      for (const legId of policy.legs.map((l) => l.id)) if ((s.failures[legId] ?? 0) === 0 && !incomplete.includes(legId)) s.gapAlerted[legId] = false;
      const urls = (await periods(g)).filter((p) => now() < p.end).map((p) => p.alertUrl);
      for (const f of fresh) {
        const type = f.state === 'unapproved' ? 'OutflowUnapproved' : f.state === 'delegation' ? 'OutflowDelegationDetected' : 'OutflowGovernanceChange';
        const rec = await d.signed(type, target(g), { groupId: g, legId: f.legId, ledger: policy.legs.find((l) => l.id === f.legId)?.ledger, txid: f.txid, state: f.state, height: f.height, at: f.at, outputs: f.outputs, message: f.message });
        await appendJsonl(`${gdir(g)}/alerts.jsonl`, rec);
        console.warn(`[agents] outflow group ${g.slice(0, 12)}… leg ${f.legId}: ${f.state.toUpperCase()} ${f.txid}`);
        for (const u of urls) postAlert(u, rec);
        postAlert(policy.containment.webhook, rec);
      }
      for (const legId of new Set(gaps)) {
        const rec = await d.signed('OutflowWatchGap', target(g), { groupId: g, legId, state: 'gap', failures: s.failures[legId] ?? 0, message: restartedLegs.includes(legId) ? s.restarted : incomplete.includes(legId) ? 'The read was cut off; some transactions were not checked.' : `The ledger could not be read ${s.failures[legId]} times in a row.` });
        await appendJsonl(`${gdir(g)}/alerts.jsonl`, rec);
        s.gapAlerted[legId] = true;
        for (const u of urls) postAlert(u, rec);
      }
      const fired = containmentFor(policy, fresh, [...new Set(gaps)].map((legId) => ({ legId })));
      const st = await guardState(g, policy);
      if (fired.length && st.state === 'guarding') {
        const pause: ControlRecord = { kind: 'cappz-outflow-control/v1', groupId: g, action: 'pause', reason: `containment: ${fired.join(', ')}`, at: new Date(now()).toISOString(), by: 'guard' };
        await appendJsonl(`${gdir(g)}/control.jsonl`, pause);
        const rec = await d.signed('OutflowGuardPaused', target(g), { groupId: g, control: pause, triggers: fired, findings: fresh.map((f) => ({ legId: f.legId, txid: f.txid, state: f.state })), resume: `A quorum of the owners POSTs a resume naming this pause to ${d.publicBase}/outflow-guard/control/${g}.` });
        await appendJsonl(`${gdir(g)}/alerts.jsonl`, rec);
        for (const u of urls) postAlert(u, rec);
        postAlert(policy.containment.webhook, rec);
      }
      delete s.restarted;
      await w.save(s);
    } catch (e) {
      logOnce(`group|${g}`, `[agents] outflow watch ${g.slice(0, 12)}…: ${(e as Error).message}`, now());
    } finally { watching.delete(g); }
  }

  // ── outflow-watch (read-only) ──
  const watchStore = await d.fileJobStore(`${d.dataDir}/outflow-watch`);
  const wdir = (jobId: string) => `${d.dataDir}/outflow-watch/${jobId}`;
  const watchLeg = (l: WatchLegInput): OutflowLeg => ({ id: l.id, ledger: l.ledger, account: l.account, destinations: l.destinations ?? [], limits: l.limits ?? [], maxFee: '1', maxValidityAhead: 1, setup: l.setup ?? {} });
  function watchInputProblem(i: unknown): string | null {
    const x = i as WatchInput;
    if (!x || !Array.isArray(x.legs) || x.legs.length < 1 || x.legs.length > 20) return 'input.legs: 1 to 20 accounts, each {"id","ledger","account"} with optional destinations, limits and setup.';
    const ids = new Set<string>();
    for (const l of x.legs) {
      if (!l || typeof l.id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(l.id) || ids.has(l.id)) return 'input.legs: each needs a unique id of a-z, 0-9, \'-\'.';
      ids.add(l.id);
      const ledger = ledgerById(String(l.ledger ?? ''));
      if (!ledger || ledger.id !== l.ledger) return `input.legs ${l.id}: unknown ledger ${String(l.ledger)} (write it as ${ledger?.id ?? 'e.g. evm/11155111'}).`;
      if (!offeredLedgers.includes(ledger.id)) return `input.legs ${l.id}: this node does not read ${ledger.label}. It reads: ${offeredLedgers.join(', ')}.`;
      if (typeof l.account !== 'string' || l.account.length < 20 || l.account.length > 120) return `input.legs ${l.id}: account is the address to watch.`;
      if (ledger.family === 'solana' && !Array.isArray((l.setup as { tokenAccounts?: unknown } | undefined)?.tokenAccounts)) return `input.legs ${l.id}: a Solana leg names its token accounts in setup.tokenAccounts [{address, mint}].`;
    }
    const days = x.days ?? 7;
    if (!Number.isInteger(days) || days < 1 || days > 90) return 'input.days: 1 to 90.';
    if (x.windowHours !== undefined && (!Number.isFinite(x.windowHours) || x.windowHours < 1 || x.windowHours > 720)) return 'input.windowHours: 1 to 720.';
    if (x.alertUrl !== undefined) { try { if (new URL(x.alertUrl).protocol !== 'https:') return 'input.alertUrl must be https.'; } catch { return 'input.alertUrl must be a URL.'; } }
    if (x.feedKey !== undefined && (typeof x.feedKey !== 'string' || !/^[0-9a-f]{64}$/i.test(x.feedKey))) return 'input.feedKey, when given, is the Ed25519 public key (hex) that signs your announced outflows.';
    return null;
  }
  const watchPeriod = async (jobId: string, x: WatchInput) => {
    const paid = (await watchStore.eventsFor!(jobId)).find((e) => e.type === 'StagePaid' && e.stage === 0);
    return paid ? { start: Date.parse(paid.at), end: Date.parse(paid.at) + (x.days ?? 7) * DAY } : null;
  };
  const watchAgent = createPaidAgent({
    offer: defineAgentOffer({
      name: 'CAPPZ per-block outflow watch',
      description: `Watches hot wallets on the XRP Ledger, EVM chains, Bitcoin, Solana and Cardano every block for 1–90 days and signs an alert within a block for any outflow outside your declared allowlist and caps (or not announced in your signed feed), any change of control (signers, owners, modules, stake), any delegation (EIP-7702, token delegates) and any gap in what the node could read. Read-only: this node holds no key. Ledgers read here: ${offeredLedgers.join(', ') || 'none configured'}. ${d.prices.watchPerLegDay} XRP per account per day, paid first; the signed report at the end is free.`,
      payTo: d.payTo, network: d.network, currency: 'XRP', price: d.prices.watchPerLegDay,
      stages: [
        { label: 'Pay: watching starts', kind: 'upfront', share: 1, deliverable: 'Every leg read every block; signed alerts to your HTTPS URL' },
        { label: 'Report: signed watch report', kind: 'completion', share: 0, deliverable: 'Every finding and gap of the period, signed (JSON). Nothing more to pay.' },
      ],
    }),
    store: watchStore,
    priceFor: (i) => { const x = i as WatchInput; return Number((d.prices.watchPerLegDay * Math.max(1, x?.legs?.length ?? 1) * (x?.days ?? 7)).toFixed(6)); },
    work: async ({ jobId, input }) => {
      const x = input as WatchInput;
      const p = await watchPeriod(jobId, x);
      if (!p) throw new Error('Watching starts when the payment is recorded.');
      await Deno.mkdir(wdir(jobId), { recursive: true });
      while (now() < p.end) await new Promise((r) => setTimeout(r, Math.min(DAY, p.end - now())));
      const al = await readJsonl<Signed>(`${wdir(jobId)}/alerts.jsonl`);
      const w = legWatcher(wdir(jobId));
      const counts = await Promise.all(x.legs.map(async (l) => ({ legId: l.id, transactions: (await w.txs(l.id)).length })));
      const report = await d.signed('OutflowWatchReport', `${d.pow}/outflow-watch/${jobId}`, { jobId, from: new Date(p.start).toISOString(), until: new Date(p.end).toISOString(), legs: x.legs.map((l) => ({ id: l.id, ledger: l.ledger, account: l.account })), counts, alerts: al.length, alertsSha256: await sha256HexOf(JSON.stringify(al)) });
      return { report, alerts: al, ...d.evidenceFor([report.payload.signerDeclaration, ...al.map((a) => a.payload?.signerDeclaration)]), verify: d.verifyHow };
    },
  });

  async function watchJob(jobId: string, x: WatchInput) {
    const key = `watch|${jobId}`;
    if (watching.has(key)) return;
    watching.add(key);
    try {
      await Deno.mkdir(wdir(jobId), { recursive: true });
      const w = legWatcher(wdir(jobId));
      const s = await w.state();
      const feed = new Set((await readJsonl<{ legId: string; intentHash: string }>(`${wdir(jobId)}/feed.jsonl`)).map((f) => `${f.legId}|${f.intentHash}`));
      const al = await readJsonl<Signed>(`${wdir(jobId)}/alerts.jsonl`);
      const alerted = new Set(al.map((a) => `${a.payload?.legId}|${a.payload?.txid}|${a.payload?.state}`));
      const tgt = `${d.pow}/outflow-watch/${jobId}`;
      const emit = async (type: string, payload: Record<string, unknown>) => {
        const rec = await d.signed(type, tgt, { jobId, ...payload });
        await appendJsonl(`${wdir(jobId)}/alerts.jsonl`, rec);
        postAlert(x.alertUrl, rec);
      };
      if (s.restarted) { for (const l of x.legs) await emit('OutflowWatchGap', { legId: l.id, state: 'gap', message: s.restarted }); delete s.restarted; await w.save(s); }
      for (const l of x.legs) {
        const leg = watchLeg(l);
        const ledger = ledgerById(leg.ledger)!;
        const k = `${key}|${leg.id}`;
        if (now() - (lastPoll.get(k) ?? 0) < POLL_MS[ledger.family]) continue;
        lastPoll.set(k, now());
        const reader = readers(ledger);
        if (!reader) continue;
        const r = await w.poll(s, leg, reader, ledger.family);
        if ((!r.ok && (s.failures[leg.id] ?? 0) >= GAP_AFTER) || (r.ok && !r.complete)) {
          if (!s.gapAlerted[leg.id]) { await emit('OutflowWatchGap', { legId: leg.id, state: 'gap', message: r.error ?? 'The read was cut off.' }); s.gapAlerted[leg.id] = true; }
        } else if (r.ok) s.gapAlerted[leg.id] = false;
        if (!r.added.length) continue;
        const all = await w.txs(leg.id);
        const spent: SpentV2[] = all.flatMap((t) => t.outputs.map((o) => ({ at: t.at, legId: leg.id, ledger: leg.ledger, asset: o.asset, amount: o.amount })));
        for (const t of r.added) {
          let state: ReconFindingV2['state'] | null = null; let message = '';
          if (t.delegation) { state = 'delegation'; message = t.delegation; }
          else if (t.governance) { state = 'governance-change'; message = t.governance; }
          else if (t.intentHash && feed.has(`${leg.id}|${t.intentHash}`)) state = null;
          else if (t.outputs.length && (leg.destinations.length || leg.limits.length)) {
            const c = classifyBaseline(leg, OUTFLOW_ADAPTERS[ledger.family], t, spent, x.windowHours ?? 24);
            if (c.state === 'over-baseline') { state = 'over-baseline'; message = c.reasons.join('; '); }
          } else if (t.outputs.length && x.feedKey) { state = 'unapproved'; message = 'Not announced in the owner\'s signed feed.'; }
          if (state && !alerted.has(`${leg.id}|${t.txid}|${state}`)) await emit(state === 'delegation' ? 'OutflowDelegationDetected' : state === 'governance-change' ? 'OutflowGovernanceChange' : 'OutflowOutsideBaseline', { legId: leg.id, ledger: leg.ledger, txid: t.txid, state, height: t.height, at: t.at, outputs: t.outputs, message });
        }
      }
      await w.save(s);
    } catch (e) {
      logOnce(`job|${jobId}`, `[agents] outflow-watch ${jobId}: ${(e as Error).message}`, now());
    } finally { watching.delete(key); }
  }

  // ── delegation-exposure (read-only report) ──
  const exposureStore = await d.fileJobStore(`${d.dataDir}/delegation-exposure`);
  const evmOffered = offeredLedgers.filter((id) => id.startsWith('evm/'));
  function exposureProblem(i: unknown): string | null {
    const x = i as ExposureInput;
    if (!x || typeof x.ledger !== 'string' || !evmOffered.includes(x.ledger)) return `input.ledger: one of ${evmOffered.join(', ') || '(no EVM endpoint configured on this node)'}.`;
    if (!Array.isArray(x.addresses) || x.addresses.length < 1 || x.addresses.length > 20 || x.addresses.some((a) => typeof a !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(a))) return 'input.addresses: 1 to 20 EVM addresses.';
    for (const k of ['knownDelegates', 'allowedSpenders', 'tokens'] as const) if (x[k] !== undefined && (!Array.isArray(x[k]) || x[k]!.length > 50 || x[k]!.some((a) => !/^0x[0-9a-fA-F]{40}$/.test(String(a))))) return `input.${k}: up to 50 EVM addresses.`;
    if (x.blocks !== undefined && (!Number.isInteger(x.blocks) || x.blocks < 100 || x.blocks > 500_000)) return 'input.blocks: how far back to look for token approvals, 100 to 500000 blocks (default 50000).';
    return null;
  }
  const exposureAgent = createPaidAgent({
    offer: defineAgentOffer({
      name: 'CAPPZ delegation exposure check',
      description: `A signed report on up to 20 EVM addresses: whether an EIP-7702 delegation is installed (and to whom — a known contract or an unknown one), whether funds sit in plain EOAs where no co-signer can stand (an EOA key cannot be switched off, and one signed authorization can hand it to a sweeper), and which token allowances (ERC-20 and Permit2) let spenders you did not allow move funds. Incomplete reads are reported as unknown, never as safe. Read-only; ${d.prices.exposure} XRP on completion.`,
      payTo: d.payTo, network: d.network, currency: 'XRP', price: d.prices.exposure,
      stages: [{ label: 'Report', kind: 'completion', share: 1, deliverable: 'Signed delegation exposure report (JSON)' }],
    }),
    store: exposureStore,
    work: async ({ jobId, input }) => {
      const x = input as ExposureInput;
      const ledger = ledgerById(x.ledger)!;
      const url = d.endpoints[ledger.id];
      const doFetch = d.fetchImpl ?? fetch;
      const rpc = async <T>(method: string, params: unknown[]): Promise<T> => {
        const r = await doFetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(20_000) });
        if (!r.ok) throw new Error(`${method}: HTTP ${r.status}`);
        const j = await rpcJson<{ result?: T; error?: { message?: string } }>(r, method);
        if (j.error) throw new Error(`${method}: ${j.error.message}`);
        return j.result as T;
      };
      const latest = Number(BigInt(await rpc<string>('eth_blockNumber', [])));
      const blocks = x.blocks ?? 50_000;
      const reads = await readDelegationExposure(rpc as never, { addresses: x.addresses, fromBlock: Math.max(0, latest - blocks + 1), toBlock: latest, maxBlocks: blocks /* exactly `blocks` blocks ending at latest (16.10.2: was one too many, so every read counted as capped) */, ...(x.tokens?.length ? { tokens: x.tokens } : {}) });
      const result = await delegationExposure({ ledger: ledger.id, chainId: ledger.chainId!, addresses: x.addresses, knownDelegates: x.knownDelegates, allowedSpenders: x.allowedSpenders, reads: reads as never, now: new Date(now()).toISOString() });
      const report = await d.signed('DelegationExposureChecked', `${d.pow}/delegation-exposure/${jobId}`, { jobId, ledger: ledger.id, posture: (result as { posture?: unknown }).posture ?? null, reportHash: (result as { reportHash?: unknown }).reportHash ?? null, accounts: result.accounts.map((a) => ({ address: a.address, state: a.state, delegate: a.delegate, balanceWei: a.balanceWei, riskyAllowances: a.riskyAllowances, reasons: a.reasons })), blocksScanned: blocks, tokensScanned: x.tokens?.length ? x.tokens.map((t) => t.toLowerCase()) : 'all (one scan; some endpoints refuse it)' });
      return { report, details: result, ...d.evidenceFor([report.payload.signerDeclaration]), verify: d.verifyHow };
    },
  });

  // ── Setup help: each leg's guard and what to put on the ledger ──
  async function setupHelp(policy: OutflowGroupPolicy) {
    const ids = await guardIdentities(deps, policy);
    return Promise.all(ids.map(async ({ legId, ledger, account, guard }) => {
      const leg = policy.legs.find((l) => l.id === legId)!;
      const def = ledgerById(ledger)!;
      let setup: unknown = null; let how = '';
      try {
        if (def.family === 'xrpl') { setup = xrplLegSetupTransactions(leg, guard.id); how = 'Sign these two transactions with the vault\'s master key, in order (the signer list, then disabling the master key).'; }
        else if (def.family === 'evm') { const s = leg.setup as { operatorsSafe?: string; recoverySafe?: string }; setup = { owners: [guard.id, s.operatorsSafe, ...(s.recoverySafe ? [s.recoverySafe] : [])], threshold: 2, modules: [] }; how = 'Make the vault Safe\'s owners exactly these (threshold 2, no modules). The operators Safe holds the operator keys (threshold k), the recovery Safe the recovery keys (threshold ≥ 2).'; }
        else if (def.family === 'bitcoin') { setup = bitcoinVault(leg.setup as never, guard.id, def); how = 'Fund this Taproot address: its key path is unspendable; leaf A needs the guard and k operators, leaf B the recovery keys after the delay.'; }
        else if (def.family === 'solana') { const s = leg.setup as { operators: string[]; perSpend: number; recovery?: string[] }; setup = splMultisigLayout(guard.id, s.operators, s.perSpend, s.recovery); how = 'Create the SPL token multisig with exactly these signer positions (repeated keys are weights) and m; make it the owner of every vault token account; set no delegate.'; }
        else if (def.family === 'cardano' && (leg.setup as { level?: string }).level !== 'B') { setup = cardanoNativeVault(leg.setup as never, guard.id, def); how = 'Fund this native-script address (no stake part).'; }
        else if (def.family === 'cardano') { setup = { guardKeyHash: guard.id }; how = 'Apply the outflow_vault validator\'s parameters with this guard key hash (packages/cappz-cardano-validators/README.md), then put the applied script and its address in the leg.'; }
      } catch (e) { how = `Setup could not be computed: ${(e as Error).message}`; }
      return { legId, ledger, account, guard, setup, how };
    }));
  }

  return {
    offeredLedgers,
    agents: {
      ...(d.secret ? { 'outflow-guard': {
        agent: guardAgent,
        howToUse: `1. Owners: make a group (groupIdFor(owners, salt) in @cappz/sdk/marketplace), write the policy (legs, caps, combined budget, containment) and sign it with a quorum of owner keys. 2. POST ${d.publicBase}/outflow-guard/setup {"policy":{…}} → each leg's guard and what to put on its ledger (signer list, Safe owners, Taproot or Cardano address, SPL multisig). 3. cappz-market hire ${d.publicBase}/outflow-guard --input '{"policy":{"policy":{…},"signatures":[…]},"alertUrl":"https://…"}' --max <${d.prices.guardPerLeg} × legs>. 4. Each transaction: POST ${d.publicBase}/outflow-guard/cosign/<groupId> {"leg":"<legId>","unsigned":…} → the guard's signature; add the operators' and submit. Status (free): GET ${d.publicBase}/outflow-guard/status/<groupId>. Owners pause/resume: POST ${d.publicBase}/outflow-guard/control/<groupId>. Ledgers here: ${offeredLedgers.join(', ')}.`,
        validate: (i: unknown) => (i && typeof i === 'object' && (i as GuardInput).policy?.policy ? null : 'Send {"input":{"policy":{"policy":{…},"signatures":[…]}}}.'),
        check: guardCheck,
      } } : {}),
      'outflow-watch': {
        agent: watchAgent,
        howToUse: `cappz-market hire ${d.publicBase}/outflow-watch --input '{"legs":[{"id":"eth-hot","ledger":"evm/11155111","account":"0x…","destinations":[{"address":"0x…","label":"desk"}],"limits":[{"asset":"native","perTx":"1000000000000000000","perWindow":"5000000000000000000"}]}],"days":7,"alertUrl":"https://…"}' --max <${d.prices.watchPerLegDay} × legs × days>. Announce your own outflows (optional, with feedKey): POST ${d.publicBase}/outflow-watch/feed/<jobId>. Status (free): GET ${d.publicBase}/outflow-watch/status/<jobId>. Ledgers here: ${offeredLedgers.join(', ')}.`,
        validate: watchInputProblem,
      },
      ...(evmOffered.length ? { 'delegation-exposure': {
        agent: exposureAgent,
        howToUse: `cappz-market hire ${d.publicBase}/delegation-exposure --input '{"ledger":"${evmOffered[0]}","addresses":["0x…"],"knownDelegates":["0x…"],"allowedSpenders":["0x…"]}' --max ${d.prices.exposure} — or POST /jobs → pay → GET /jobs/<id>/stages/0/result`,
        validate: exposureProblem,
      } } : {}),
    },

    /** Every 5 s from the node's loop: watch active groups and watch jobs; jobs whose work waits are (re)started by the caller. */
    async tick() {
      if (d.secret) for (const g of await activeGroups()) void watchGroup(g);
      for (const j of (await watchAgent.jobs()).filter((j) => j.state === 'working')) {
        const x = j.input as WatchInput;
        const p = await watchPeriod(j.jobId, x);
        if (p && now() >= p.start && now() < p.end) void watchJob(j.jobId, x);
      }
    },

    async route(req: Request, url: URL): Promise<Response | null> {
      const j = d.json;
      // Guard
      if (url.pathname === '/agents/outflow-guard/setup' && req.method === 'POST') {
        if (!d.secret) return j(404, { error: 'This node does not offer the outflow guard.' });
        const body = await req.json().catch(() => null) as { policy?: OutflowGroupPolicy | SignedGroupPolicy } | null;
        const p = (body?.policy && 'policy' in body.policy ? body.policy.policy : body?.policy) as OutflowGroupPolicy | undefined;
        const problem = await groupPolicyProblem(p, policyOpts);
        if (problem) return j(422, { error: problem, ledgers: offeredLedgers });
        return j(200, { groupId: p!.groupId, legs: await setupHelp(p!), worstCase: worstCaseLossV2(p!, (leg) => OUTFLOW_ADAPTERS[ledgerById(leg.ledger)!.family]) });
      }
      const gm = /^\/agents\/outflow-guard\/(cosign|status|control|approvals)\/([0-9a-f]{64})\/?$/.exec(url.pathname);
      if (gm) {
        if (!d.secret) return j(404, { error: 'This node does not offer the outflow guard.' });
        const [, op, g] = gm;
        const policy = await head(g);
        if (!policy) return j(404, { error: 'Unknown group.' });
        if (op === 'cosign' && req.method === 'POST') {
          const body = await req.json().catch(() => null) as { leg?: string; unsigned?: unknown } | null;
          if (!body || typeof body.leg !== 'string' || body.unsigned === undefined) return j(400, { error: 'Send {"leg":"<legId>","unsigned":…} (the leg\'s unsigned transaction, as its ledger needs it).' });
          try { const r = await cosign(g, body.leg, body.unsigned); return j(r.code, r.body); } catch (e) { return j(502, { error: `The ledger could not be read or the transaction parsed: ${(e as Error).message}` }); }
        }
        if (op === 'status' && req.method === 'GET') {
          const st = await guardState(g, policy);
          const recon = await reconcileNow(g, policy, (await legWatcher(gdir(g)).state()).failures);
          const ps = await periods(g);
          return j(200, {
            groupId: g, policyHash: await policyHashV2(policy), version: policy.version, guard: st, active: ps.some((p) => now() >= p.start && now() < p.end),
            periods: ps.map((p) => ({ jobId: p.jobId, from: new Date(p.start).toISOString(), until: new Date(p.end).toISOString() })),
            setup: await setupFor(g, policy).catch((e) => ({ error: (e as Error).message })),
            reconciliation: { clean: recon.clean, checked: recon.checked, gaps: recon.gaps, notMatched: recon.findings.filter((f) => f.state !== 'matched' && f.state !== 'failed') },
            alerts: (await alerts(g)).slice(-50), worstCase: worstCaseLossV2(policy, (leg) => OUTFLOW_ADAPTERS[ledgerById(leg.ledger)!.family]),
          });
        }
        if (op === 'approvals' && req.method === 'GET') {
          const from = Math.max(0, Math.floor(Number(url.searchParams.get('from') ?? 0)) || 0);
          const a = await approvals(g);
          return j(200, { total: a.length, from, approvals: a.slice(from, from + 500) });
        }
        if (op === 'control' && req.method === 'POST') {
          const body = await req.json().catch(() => null) as { record?: ControlRecord } | null;
          const rec = body?.record;
          if (!rec || rec.by !== 'owners' || rec.groupId !== g || !['pause', 'resume'].includes(rec.action)) return j(400, { error: 'Send {"record":{"kind":"cappz-outflow-control/v1","groupId","action":"pause"|"resume","reason","at","by":"owners","resumes"?:<pause hash>,"signatures":[…]}} signed with signControl.' });
          return queue(g, async () => {
            const before = await controls(g);
            const st = await replayControl([...before, rec], policy.owners, g);
            if (st.refused.length > (await replayControl(before, policy.owners, g)).refused.length) return j(422, { error: st.refused.at(-1)!.why });
            await appendJsonl(`${gdir(g)}/control.jsonl`, rec);
            const signedRec = await d.signed(rec.action === 'pause' ? 'OutflowGuardPaused' : 'OutflowGuardResumed', target(g), { groupId: g, control: rec });
            await appendJsonl(`${gdir(g)}/alerts.jsonl`, signedRec);
            return j(200, { state: st, record: signedRec });
          });
        }
        return j(405, { error: 'Method not allowed.' });
      }
      const guardOf = /^\/agents\/outflow-guard\/guard\/?$/.exec(url.pathname);
      if (guardOf && req.method === 'GET') {
        if (!d.secret) return j(404, { error: 'This node does not offer the outflow guard.' });
        const g = url.searchParams.get('groupId') ?? ''; const l = ledgerById(url.searchParams.get('ledger') ?? ''); const leg = url.searchParams.get('leg') ?? '';
        if (!/^[0-9a-f]{64}$/.test(g) || !l || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(leg)) return j(400, { error: 'GET …/outflow-guard/guard?groupId=<64 hex>&ledger=<ledger id>&leg=<leg id>' });
        const a = OUTFLOW_ADAPTERS[l.family];
        return j(200, { groupId: g, ledger: l.id, leg, guard: await a.guardIdentity(await guardSeed(d.secret, g, l.id, leg), l) });
      }
      // Watch
      const wm = /^\/agents\/outflow-watch\/(status|feed)\/(job-[0-9a-f]{16})\/?$/.exec(url.pathname);
      if (wm) {
        const v = await watchAgent.job(wm[2]);
        if (!v) return j(404, { error: 'Unknown job.' });
        const x = v.job.input as WatchInput;
        if (wm[1] === 'status' && req.method === 'GET') {
          const p = await watchPeriod(wm[2], x);
          const s = await legWatcher(wdir(wm[2])).state();
          return j(200, { jobId: wm[2], state: v.job.state, active: !!p && now() < p.end, from: p ? new Date(p.start).toISOString() : null, until: p ? new Date(p.end).toISOString() : null, cursor: s.cursor, failures: s.failures, alerts: (await readJsonl<Signed>(`${wdir(wm[2])}/alerts.jsonl`)).slice(-50), pay: v.pay ?? null });
        }
        if (wm[1] === 'feed' && req.method === 'POST') {
          if (!x.feedKey) return j(409, { error: 'This watch has no feedKey.' });
          const body = await req.json().catch(() => null) as { entries?: Array<{ legId: string; intentHash: string }>; signature?: string } | null;
          if (!body || !Array.isArray(body.entries) || !body.entries.length || body.entries.length > 500 || typeof body.signature !== 'string') return j(400, { error: 'Send {"entries":[{"legId","intentHash"}],"signature":"<Ed25519 hex over cappz-outflow-feed/v1\\n + canonical JSON of entries>"}.' });
          let ok = false;
          try { ok = ed25519.verify(fromHex(body.signature), utf8('cappz-outflow-feed/v1\n' + canonicalJson(body.entries)), fromHex(x.feedKey)); } catch { ok = false; }
          if (!ok) return j(401, { error: 'The signature does not verify with this watch\'s feedKey.' });
          await Deno.mkdir(wdir(wm[2]), { recursive: true });
          for (const e of body.entries) if (typeof e?.legId === 'string' && /^[0-9a-f]{64}$/.test(String(e.intentHash))) await appendJsonl(`${wdir(wm[2])}/feed.jsonl`, { legId: e.legId, intentHash: e.intentHash, at: new Date(now()).toISOString() });
          return j(200, { accepted: body.entries.length });
        }
        return j(405, { error: 'Method not allowed.' });
      }
      return null;
    },
  };
}
