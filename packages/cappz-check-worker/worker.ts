/**
 * COPE node crystallized. Node ID: v15-27-00-cappz-check-worker.
 * Provenance: m/44'/144'/100'/principles/cope/v1#marketplace
 *
 * CAPPZ counterparty check as a paid agent on a Cloudflare Worker (free plan):
 * the paid-agent protocol (POST /jobs → pay → GET result), one agent per
 * network under /testnet and /mainnet, jobs in D1, ledger reads over HTTPS,
 * marketplace history from the public log, reports signed with Ed25519.
 * It holds the treasury's public address only — never a seed — and the
 * report-signing key as a Worker secret.
 *
 * It also answers deal-bound signing approvals for free (POST /<net>/authorize):
 * the same key signs them under a separate domain (signingApproval.ts).
 *
 * v15-31-00: /authorize verifies the request's RFC 9421 signature against the
 * agent's KeyZ-declared key on its market profile (agentRequestAuth.ts) and
 * records the state in the approval; an agent whose mandate binds a key is
 * approved only on `verified-bound`. It serves a signed A2A agent card
 * (/.well-known/agent-card.json, and per network) and free signed reputation
 * attestations (GET /<net>/reputation/<partyId>). The card, the reports, the
 * approvals and the attestations are all signed by the one report key: it is
 * the key the marketplace discovery document publishes (trust state
 * `published-key`), not a KeyZ-declared key — no wallet declaration names it
 * yet, and the card says so.
 *
 * v15-32-00: three more paid agents on the same worker, each its own card,
 * price and pay-to address (/<net>/evaluate, /<net>/draft, /<net>/scout):
 * the stage evaluator (a signed pass / fail / needs-human verdict on a
 * delivered file against the milestone's agreed acceptance criteria; the
 * file is received in the request, hashed, checked and never stored), the
 * listing drafter (plain words → a checked `cappz-market sell|ask` command)
 * and the subcontract scout (work packages, candidates and ready
 * `subcontract` commands for a contract). Jobs are partitioned per agent in
 * D1. Verdicts are signed by the same key under their own domain. None of
 * them writes to the marketplace log: parties act with cappz-market.
 *
 * v15-38-00: the payee confirmation (/<net>/payee): are these payment
 * instructions the ones the payee declared and endorsed from their wallet,
 * past the cooling period — not merely an address that exists
 * (payeeConfirmation.ts). Two payees in one job, nobody forwarding money: the
 * platform fee is paid up front to the CAPPZ treasury, the service fee to the
 * operator once the signed report's hash is shown.
 *
 * v15-40-00: three Constraint Guard agents (/<net>/envelope, /<net>/review,
 * /<net>/triage): an envelope drafter (manual text → a draft envelope, every
 * limit quoted verbatim with its numbers), a shadow-report reviewer and an
 * incident triage (both rules only). Inputs are reports the operator's own guard
 * and reconciliation produced, checked against their reportHash; nothing here
 * reaches a controller or holds an operator key.
 *
 * v16-07-00: two more rules-only agents. /<net>/saml reconciles a SaaS's SSO
 * logins against the IdP's issuances (samlAdvisor.ts on samlReconcile.ts):
 * identifiers arrive as salted hashes made on the buyer's computer (clear ones
 * are refused), the records travel beside the stored input and are never
 * kept; the job stores only their hashes and counts. /<net>/legacy reviews
 * move-off-legacy evidence (retireAdvisor.ts): a KeyZ Gate shadow report, route
 * shadow reports or a php-port inventory (no source code) → retire / cut over /
 * fix / keep shadowing, with the exact step.
 */
import { isValidClassicAddress } from 'xrpl';
import { createPaidAgent, SCHEDULE_PRESETS, type JobEvent, type JobStore } from '../../src/lib/agentKit/paidAgent';
import { rpcLedgerReader } from '../../src/lib/xrpl/xrplRpc';
import { readAccountFacts, runCounterpartyCheck, signCheck, type CheckRequest } from '../../src/lib/marketplace/counterpartyCheck';
import { evaluateSigningIntent, signApproval } from '../../src/lib/marketplace/signingApproval';
import { createAgentRequestVerifier, type AgentRequestVerifier, type RequestAuth } from '../../src/lib/marketplace/agentRequestAuth';
import { buildAgentCard, signAgentCard, type AgentSkill } from '../../src/lib/marketplace/agentCard';
import { buildReputationAttestation, signReputation } from '../../src/lib/marketplace/reputationAttestation';
import { readBounded } from '../../src/lib/identity/edgeVerify';
import { attributePublicLog, marketPartition, pullPublicLog, type PublicEntry, type PublicLogPort } from '../../src/lib/marketplace/publicLog';
import { resolveMarket, type MarketState } from '../../src/lib/marketplace/replay';
import { publicFind, publicReadText, publicShow } from '../../src/lib/marketplace/publicRead';
import { hostedMarketMcpResponse } from '../../src/lib/marketplace/hostedMarketMcp';
import SKILLS_INDEX_JSON from '../../skills/index.json';
import type { SkillIndex } from '../cappz-market/skillsSearch';
import { VERSION as SDK_VERSION } from '../cappz-market/version';
import { currencyOf } from '../../src/lib/marketplace/paymentAssets';
import { ed25519 } from '@noble/curves/ed25519.js';
import { evaluationTarget, evaluateDeliverable, signVerdict, deliverableSha256Of, MAX_DELIVERABLE_BYTES, type EvaluationTarget } from '../../src/lib/marketplace/stageEvaluation';
import { acceptanceHash } from '../../src/lib/marketplace/acceptance';
import { normalizeDraft, MAX_DRAFT_TEXT } from '../../src/lib/marketplace/listingDraft';
import { scoutSubcontracts } from '../../src/lib/marketplace/subcontractScout';
import { normalizeEnvelopeDraft, reviewShadow, signAdvice, triageIncident, MAX_ENVELOPE_SOURCE } from '../../src/lib/constraints/advisor';
import type { GuardReport } from '../../src/lib/constraints/guard';
import type { ConstraintReport } from '../../src/lib/constraints/reconcile';
import { canonicalJson, sha256HexOf } from '../../src/lib/identity/canonical';
import { runPayeeConfirmation, signPayeeReport, type PayeeConfirmRequest } from '../../src/lib/marketplace/payeeConfirmation';
import type { MarketTxLike } from '../../src/lib/marketplace/ledger';
import type { AgentOffer } from '../../src/lib/agentKit/paidAgent';
import type { ModelEnv, ModelPorts } from './modelPorts';
import { reconcileSamlLogins } from '../../src/lib/identity/samlReconcile';
import { adviseSamlReconcile, checkHashedRecords, MAX_SAML_BODY, MAX_SAML_RECORDS, signSamlReport, type SamlJobRecords } from '../../src/lib/identity/samlAdvisor';
import { checkLegacyInput, reviewLegacy, signLegacyReview } from '../../src/lib/legacyPort/retireAdvisor';

/**
 * Model ports are registered by the deploy entry (main.ts → modelPorts.ts), so this module, its tests and anyone
 * importing it never load a model client. Unregistered: no model (rules-only evaluator and scout, no drafter).
 */
let portsFactory: (env: ModelEnv) => ModelPorts = (env) => ({ model: env.MODEL || 'claude-haiku-5-5', judge: null, drafter: null, planner: null, envelopeDrafter: null });
export const registerModelPorts = (factory: (env: ModelEnv) => ModelPorts): void => { portsFactory = factory; };
const modelPorts = (env: ModelEnv): ModelPorts => portsFactory(env);

interface D1Result<T> { results: T[] }
interface D1Stmt { bind(...v: unknown[]): D1Stmt; all<T>(): Promise<D1Result<T>>; first<T>(): Promise<T | null>; run(): Promise<unknown> }
interface D1 { prepare(sql: string): D1Stmt }
interface Ctx { waitUntil(p: Promise<unknown>): void }
export interface Env {
  DB: D1;
  /** 32-byte Ed25519 seed (hex) that signs reports — a Worker secret. */
  CHECK_SIGNING_SEED: string;
  MIRROR_URL: string;
  MIRROR_KEY: string;
  PAY_TO_MAINNET: string;
  PAY_TO_TESTNET: string;
  PRICE_XRP: string;
  /** v15-32-00: where the evaluator, drafter and scout are paid (public addresses only). */
  AGENT_PAY_TO_MAINNET?: string;
  AGENT_PAY_TO_TESTNET?: string;
  PRICE_EVALUATE_XRP?: string;
  PRICE_DRAFT_XRP?: string;
  PRICE_SCOUT_XRP?: string;
  /** v15-40-00 Constraint Guard agents. */
  PRICE_ENVELOPE_XRP?: string;
  PRICE_REVIEW_XRP?: string;
  PRICE_TRIAGE_XRP?: string;
  /** v16-07-00 SAML reconciliation and legacy retirement reviewer. */
  PRICE_SAML_XRP?: string;
  PRICE_LEGACY_XRP?: string;
  /** Largest deliverable the evaluator reads, in bytes (default 512 KB; never above MAX_DELIVERABLE_BYTES). */
  MAX_DELIVERABLE_BYTES?: string;
  /** v15-38-00 payee confirmation: the service fee (to AGENT_PAY_TO_*) and the platform fee (to PAY_TO_*), in XRP. */
  PRICE_PAYEE_XRP?: string;
  PRICE_PAYEE_PLATFORM_XRP?: string;
  /** Model for rubric questions, drafts and scout plans (default claude-haiku-5-5); the key is a secret. */
  MODEL?: string;
  ANTHROPIC_API_KEY?: string;
}

type Net = 'mainnet' | 'testnet';
const NETS: Net[] = ['mainnet', 'testnet'];
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type, content-digest, signature, signature-input, cappz-wallet, cappz-party, mcp-protocol-version, mcp-session-id', 'access-control-allow-methods': 'GET, POST, OPTIONS' };
/** The card's version follows the SDK release that ships this worker. */
export const SERVICE_VERSION = '15.38.0';
const json = (code: number, body: unknown) => new Response(JSON.stringify(body, null, 2), { status: code, headers: { 'content-type': 'application/json; charset=utf-8', ...CORS } });
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const unhex = (h: string) => new Uint8Array((h.match(/../g) ?? []).map((x) => parseInt(x, 16)));

/** The paid-agent JobStore on D1, partitioned by network (and, for the v15-32-00 agents, `<network>:<agent>`); per-job reads only. */
export function d1JobStore(db: D1, network: string): JobStore {
  const rows = async (sql: string, ...b: unknown[]) => (await db.prepare(sql).bind(...b).all<{ body: string }>()).results.map((r) => JSON.parse(r.body) as JobEvent);
  return {
    async append(e) { await db.prepare('INSERT INTO events (network, job_id, type, tx_hash, body) VALUES (?, ?, ?, ?, ?)').bind(network, e.jobId, e.type, 'txHash' in e ? e.txHash : null, JSON.stringify(e)).run(); },
    events: () => rows('SELECT body FROM events WHERE network = ? ORDER BY seq', network),
    eventsFor: (jobId) => rows('SELECT body FROM events WHERE network = ? AND job_id = ? ORDER BY seq', network, jobId),
    async paymentUsed(txHash) { return !!(await db.prepare("SELECT 1 AS x FROM events WHERE network = ? AND type = 'StagePaid' AND tx_hash = ? LIMIT 1").bind(network, txHash).first()); },
    async putResult(jobId, stage, bytes) { await db.prepare('INSERT OR REPLACE INTO results (network, job_id, stage, bytes) VALUES (?, ?, ?, ?)').bind(network, jobId, stage, bytes).run(); },
    async getResult(jobId, stage) { const r = await db.prepare('SELECT bytes FROM results WHERE network = ? AND job_id = ? AND stage = ?').bind(network, jobId, stage).first<{ bytes: ArrayBuffer | number[] }>(); return r ? new Uint8Array(r.bytes as ArrayBuffer) : null; },
  };
}

/** The marketplace's public log for one network, replayed; cached for a minute per isolate. */
const cache = new Map<Net, { at: number; state: MarketState; txs: MarketTxLike[]; entries: PublicEntry[] }>();
async function marketState(env: Env, network: Net, fresh = false): Promise<MarketState | null> {
  return (await marketLog(env, network, fresh))?.state ?? null;
}
/** The replayed state and the attributed entries it came from (the payee confirmation replays declarations from the entries). */
async function marketLog(env: Env, network: Net, fresh = false): Promise<{ state: MarketState; txs: MarketTxLike[]; entries: PublicEntry[] } | null> {
  const hit = cache.get(network);
  if (!fresh && hit && Date.now() - hit.at < 60_000) return hit;
  const partition = marketPartition(network);
  const port: PublicLogPort = {
    insert: async () => ({ error: { message: 'read-only' } }),
    async select(since, limit) {
      const q = new URLSearchParams({ select: 'metadata,created_at', query_hash: `eq.${partition}`, chainlet_id: 'is.null', order: 'created_at.asc', limit: String(limit) });
      if (since) q.append('created_at', `gte.${since}`);
      const res = await fetch(`${env.MIRROR_URL}/rest/v1/chainlet_blocks?${q}`, { headers: { apikey: env.MIRROR_KEY, authorization: `Bearer ${env.MIRROR_KEY}` } });
      return res.ok ? { data: await res.json(), error: null } : { data: null, error: { message: String(res.status) } };
    },
  };
  try {
    const entries = await pullPublicLog(port, null);
    const txs = attributePublicLog(entries).accepted;
    const entry = { at: Date.now(), state: resolveMarket(txs), txs, entries };
    cache.set(network, entry);
    return entry;
  } catch { return null; }
}

/** A signed reputation attestation for a party (GET /<net>/reputation/<id> and the hosted MCP's market_reputation); null when the log is unreadable. */
async function reputationFor(env: Env, network: Net, partyId: string) {
  const state = await marketState(env, network);
  if (!state) return null;
  const acct = state.parties.get(partyId)?.xrplAccount;
  const ledger = acct ? await readAccountFacts(network, acct).catch((e: Error) => ({ address: acct, activated: null, balanceXrp: null, ownedObjects: null, flags: null, regularKey: null, firstSeen: null, lastActive: null, error: e.message })) : null;
  const { ledgerIndex: _l, reserveBase: _b, reserveInc: _i, ...facts } = (ledger ?? {}) as Record<string, unknown>;
  return signReputation(buildReputationAttestation(state, partyId, network, new Date().toISOString(), { ledger: ledger ? facts as never : null }), env.CHECK_SIGNING_SEED);
}

/** Validate a job's input before anything is opened. */
export function checkInput(input: unknown, network: Net): CheckRequest {
  const i = (typeof input === 'object' && input ? input : {}) as Record<string, unknown>;
  const address = i.address ? String(i.address) : undefined; const party = i.party ? String(i.party) : undefined;
  if (!address && !party) throw new Error('Send {"input": {"address": "r…"}} or {"input": {"party": "p-…"}}; optionally "amountXrp", "payer", "escrowLegs", and "currency" + "amount" for CAPPZ or USD-tokenZ/1 (RLUSD).');
  if (address && !isValidClassicAddress(address)) throw new Error(`${address} is not a valid XRPL classic address.`);
  if (i.payer && !isValidClassicAddress(String(i.payer))) throw new Error('payer is not a valid XRPL classic address.');
  const amountXrp = i.amountXrp === undefined ? undefined : Number(i.amountXrp);
  if (amountXrp !== undefined && !(amountXrp >= 0)) throw new Error('amountXrp must be a number of XRP.');
  // 15.31.0: any payment asset (XRP, CAPPZ, USD-tokenZ/1); issued tokens add trust-line and issuer checks.
  const currency = i.currency === undefined ? undefined : currencyOf(String(i.currency));
  if (i.currency !== undefined && !currency) throw new Error('currency must name a payment asset: XRP, CAPPZ, USD-tokenZ/1 (RLUSD) or USD.');
  const amount = i.amount === undefined ? undefined : Number(i.amount);
  if (amount !== undefined && !(amount >= 0)) throw new Error('amount must be a number in the asset.');
  return { network, ...(address ? { address } : {}), ...(party ? { party } : {}), ...(amountXrp !== undefined ? { amountXrp } : {}), ...(i.payer ? { payer: String(i.payer) } : {}), ...(i.escrowLegs ? { escrowLegs: Math.max(1, Math.floor(Number(i.escrowLegs))) } : {}), ...(currency ? { currency } : {}), ...(amount !== undefined ? { amount } : {}) };
}

function agentFor(env: Env, network: Net) {
  return createPaidAgent({
    offer: {
      name: `CAPPZ counterparty check (${network})`,
      description: 'Before you pay or fund escrow: can this XRPL address receive (activated, DepositAuth, destination tag), how old and active is it, what is its CAPPZ marketplace record (finished deals, disputes, mandate), and can you afford it. Verdict ok / warn / stop with reasons, signed (Ed25519) so you can keep it as evidence. Rules: github.com/CAPPZ-ai/cappz-sdk/blob/main/src/lib/marketplace/counterpartyCheck.ts',
      payTo: network === 'mainnet' ? env.PAY_TO_MAINNET : env.PAY_TO_TESTNET, network, currency: 'XRP', price: Number(env.PRICE_XRP || '0.01'),
      stages: SCHEDULE_PRESETS['on-completion'].stages,
    },
    store: d1JobStore(env.DB, network),
    ledger: rpcLedgerReader,
    work: async ({ input }) => {
      const report = await runCounterpartyCheck(checkInput(input, network), await marketState(env, network));
      // Never charge for a report that could not read the ledger: fail the stage (it is retried) instead of delivering it.
      const unreadable = report.ledger?.error ?? report.payer?.error;
      if (unreadable) throw new Error(`The ledger could not be read just now (${unreadable}); the check is retried, nothing is charged.`);
      return JSON.stringify(signCheck(report, env.CHECK_SIGNING_SEED), null, 2);
    },
  });
}


/* ── v15-32-00: stage evaluator, listing drafter, subcontract scout ───────────────────────────────────── */

export type AgentName = 'evaluate' | 'draft' | 'scout' | 'envelope' | 'review' | 'triage' | 'saml' | 'legacy';
export const AGENT_NAMES: AgentName[] = ['evaluate', 'draft', 'scout', 'envelope', 'review', 'triage', 'saml', 'legacy'];
const agentPayTo = (env: Env, network: Net) => (network === 'mainnet' ? env.AGENT_PAY_TO_MAINNET || env.PAY_TO_MAINNET : env.AGENT_PAY_TO_TESTNET || env.PAY_TO_TESTNET);
const PRICE_DEFAULT: Record<AgentName, string> = { evaluate: '0.05', draft: '0.02', scout: '0.05', envelope: '0.05', review: '0.02', triage: '0.02', saml: '2', legacy: '1' };
export const agentPrice = (env: Env, name: AgentName) => Number(({ evaluate: env.PRICE_EVALUATE_XRP, draft: env.PRICE_DRAFT_XRP, scout: env.PRICE_SCOUT_XRP, envelope: env.PRICE_ENVELOPE_XRP, review: env.PRICE_REVIEW_XRP, triage: env.PRICE_TRIAGE_XRP, saml: env.PRICE_SAML_XRP, legacy: env.PRICE_LEGACY_XRP } as Record<AgentName, string | undefined>)[name] || PRICE_DEFAULT[name]);
const maxBytes = (env: Env) => Math.min(MAX_DELIVERABLE_BYTES, Number(env.MAX_DELIVERABLE_BYTES || 512_000));
const base64ToBytes = (b64: string) => { const bin = atob(b64.replace(/\s+/g, '')); const out = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i); return out; };

/** The evaluator's request: the job input (stored) is ids and hashes only; the file travels beside it and is never stored. */
export function evaluateInput(input: unknown): { contractId: string; milestone?: number; acceptance?: unknown } {
  const i = (typeof input === 'object' && input ? input : {}) as Record<string, unknown>;
  if (typeof i.contractId !== 'string' || !/^ct-[A-Za-z0-9-]{1,64}$/.test(i.contractId)) throw new Error('Send {"input": {"contractId": "ct-…", "milestone": 0, "acceptance"?: {…}}, "file": "<base64 of the delivered file>"}.');
  if (i.milestone !== undefined && !(Number.isInteger(i.milestone) && (i.milestone as number) >= 0)) throw new Error('milestone is a stage index (0, 1, …).');
  return { contractId: i.contractId, ...(i.milestone !== undefined ? { milestone: i.milestone as number } : {}), ...(i.acceptance !== undefined ? { acceptance: i.acceptance } : {}) };
}

export function draftInput(input: unknown): { text: string; intent?: 'sell' | 'ask'; region?: string } {
  const i = (typeof input === 'string' ? { text: input } : typeof input === 'object' && input ? input : {}) as Record<string, unknown>;
  const text = typeof i.text === 'string' ? i.text.trim() : '';
  if (!text) throw new Error('Send {"input": {"text": "what you sell or need, in your own words", "intent"?: "sell" | "ask", "region"?: "TX"}}.');
  if (text.length > MAX_DRAFT_TEXT) throw new Error(`Keep the text under ${MAX_DRAFT_TEXT} characters.`);
  if (i.intent !== undefined && i.intent !== 'sell' && i.intent !== 'ask') throw new Error('intent is "sell" or "ask".');
  if (i.region !== undefined && !/^[A-Z]{2}$/.test(String(i.region))) throw new Error('region is a two-letter US state code.');
  return { text, ...(i.intent ? { intent: i.intent as 'sell' | 'ask' } : {}), ...(i.region ? { region: String(i.region) } : {}) };
}

export function scoutInput(input: unknown): { contractId: string; budgetShare?: number; need?: string } {
  const i = (typeof input === 'object' && input ? input : {}) as Record<string, unknown>;
  if (typeof i.contractId !== 'string' || !/^ct-[A-Za-z0-9-]{1,64}$/.test(i.contractId)) throw new Error('Send {"input": {"contractId": "ct-…", "budgetShare"?: 0.5, "need"?: "what you want help with"}}.');
  const b = i.budgetShare === undefined ? undefined : Number(i.budgetShare);
  if (b !== undefined && !(b > 0 && b <= 1)) throw new Error('budgetShare is a fraction of what is left to subcontract, above 0 and at most 1.');
  const need = i.need === undefined ? undefined : String(i.need).slice(0, 500);
  return { contractId: i.contractId, ...(b !== undefined ? { budgetShare: b } : {}), ...(need ? { need } : {}) };
}

/* ── v15-40-00: Constraint Guard agents ── */

export function envelopeInput(input: unknown): { text: string; device?: string } {
  const i = (typeof input === 'string' ? { text: input } : typeof input === 'object' && input ? input : {}) as Record<string, unknown>;
  const text = typeof i.text === 'string' ? i.text.trim() : '';
  if (!text) throw new Error('Send {"input": {"text": "the manual or datasheet text that states the limits", "device"?: "oven-3"}}.');
  if (text.length > MAX_ENVELOPE_SOURCE) throw new Error(`Keep the documents under ${MAX_ENVELOPE_SOURCE} characters (send the operating-limits sections).`);
  const device = i.device === undefined ? undefined : String(i.device).slice(0, 48);
  return { text, ...(device ? { device } : {}) };
}

const isHash = (x: unknown) => typeof x === 'string' && /^[0-9a-f]{64}$/.test(x);
/** A guard's shadow report, checked for shape and that its reportHash is the hash of its contents (so the review cites exactly it). */
export async function reviewInput(input: unknown): Promise<GuardReport> {
  const r = (typeof input === 'object' && input ? (input as Record<string, unknown>).report : undefined) as GuardReport | undefined;
  if (!r || typeof r !== 'object' || !isHash(r.reportHash) || typeof r.points !== 'object' || !r.points || typeof r.other !== 'object') throw new Error('Send {"input": {"report": <GET /cappz/constraints/report from your guard>}}.');
  if (Object.keys(r.points).length > 2000) throw new Error('At most 2000 points per review.');
  const { reportHash, ...body } = r;
  if ((await sha256HexOf(canonicalJson(body))) !== reportHash) throw new Error('The report\'s contents do not match its reportHash: send it unchanged.');
  return r;
}
/** A reconciliation report, checked for shape and its reportHash. */
export async function triageInput(input: unknown): Promise<ConstraintReport> {
  const r = (typeof input === 'object' && input ? (input as Record<string, unknown>).report : undefined) as ConstraintReport | undefined;
  if (!r || typeof r !== 'object' || !isHash(r.reportHash) || !Array.isArray(r.findings) || !r.envelope || !r.integrity || !r.counts) throw new Error('Send {"input": {"report": <the constraint-reconcile report.json>}}.');
  if (r.findings.length > 5000) throw new Error('At most 5000 findings per triage.');
  const { reportHash, ...body } = r;
  if ((await sha256HexOf(canonicalJson(body))) !== reportHash) throw new Error('The report\'s contents do not match its reportHash: send it unchanged.');
  return r;
}

const SDK = 'https://github.com/CAPPZ-ai/cappz-sdk/';
/** The agent skill (and guide) that tells an agent when and how to use each service: linked from its card, the service index and the discovery document. */
export const AGENT_SKILLS: Record<AgentName | 'check' | 'payee', { skill: string; guide?: string }> = {
  check: { skill: `${SDK}tree/main/skills/checking-xrpl-counterparties` },
  payee: { skill: `${SDK}tree/main/skills/confirming-payees` },
  evaluate: { skill: `${SDK}tree/main/skills/evaluating-cappz-deliverables` },
  draft: { skill: `${SDK}tree/main/skills/drafting-cappz-listings` },
  scout: { skill: `${SDK}tree/main/skills/scouting-cappz-subcontractors` },
  envelope: { skill: `${SDK}tree/main/skills/securing-control-systems`, guide: `${SDK}blob/main/docs/CONSTRAINT_GUARD.md#marketplace-agents` },
  review: { skill: `${SDK}tree/main/skills/securing-control-systems`, guide: `${SDK}blob/main/docs/CONSTRAINT_GUARD.md#marketplace-agents` },
  triage: { skill: `${SDK}tree/main/skills/monitoring-constraints`, guide: `${SDK}blob/main/docs/CONSTRAINT_GUARD.md#marketplace-agents` },
  saml: { skill: `${SDK}tree/main/skills/monitoring-saml-logins` },
  legacy: { skill: `${SDK}tree/main/skills/retiring-legacy-apps`, guide: `${SDK}blob/main/docs/MOVE_OFF_PHP.md` },
};
const SKILL_INDEX = `${SDK}blob/main/skills/index.json`;

const AGENT_TEXT: Record<AgentName, { name: string; description: (env: Env) => string; howToUse: string }> = {
  evaluate: {
    name: 'CAPPZ stage evaluator',
    description: (env) => `Before a stage is accepted or paid: send the delivered file and the contract id. It checks the file is the seller's published evidence (SHA-256), then every acceptance criterion agreed for the milestone — rule criteria by code anyone can re-run, yes/no rubric questions by ${modelPorts(env).judge ? `a model (${modelPorts(env).model}) that must quote the file` : 'a person (no model configured)'} — and returns a signed pass / fail / needs-human verdict. The file is not stored. A named evaluator can then accept with it; the buyer still pays. Rules: github.com/CAPPZ-ai/cappz-sdk/blob/main/src/lib/marketplace/stageEvaluation.ts`,
    howToUse: 'cappz-market evaluate <contract> --file <deliverable> — or POST /jobs {"input": {"contractId": "ct-…"}, "file": "<base64>"} → pay the stage shown → GET /jobs/<id>/stages/0/result',
  },
  draft: {
    name: 'CAPPZ listing drafter',
    description: (env) => `Describe what you sell or need in your own words; get a checked draft and the exact cappz-market sell or ask command, with acceptance criteria when you described the result. Category, unit, kind and region are checked against the catalog; any number not in your text is left out and asked for. Nothing is published. Model: ${modelPorts(env).model}. Rules: github.com/CAPPZ-ai/cappz-sdk/blob/main/src/lib/marketplace/listingDraft.ts`,
    howToUse: 'cappz-market draft "what you sell or need" — or POST /jobs {"input": {"text": "…"}} → pay → GET /jobs/<id>/stages/0/result',
  },
  envelope: {
    name: 'CAPPZ constraint envelope drafter',
    description: (env) => `Send the operating-limits text of an equipment manual, datasheet or process specification; get a draft constraint envelope (points, ranges, step and rate limits, dwell, sensor agreement, response) for the CAPPZ Constraint Guard. A limit is kept only when its quote is found verbatim in your text and every number is in that quote; units are UCUM-checked; who may command what is never drafted. Nothing is declared or sent to any device. Model: ${modelPorts(env).model}. Rules: github.com/CAPPZ-ai/cappz-sdk/blob/main/src/lib/constraints/advisor.ts`,
    howToUse: 'cappz-market constraints-draft --file manual.txt [--device oven-3] — or POST /jobs {"input": {"text": "…"}} → pay → GET /jobs/<id>/stages/0/result',
  },
  review: {
    name: 'CAPPZ shadow-report reviewer',
    description: () => 'Send your Constraint Guard\'s shadow report; get, per point, enforce now (with the exact signed-mode command), keep shadowing, or investigate first (revoked keys, replays, forged or mismatched commands), and what each refusal reason means. Rules only, signed. Rules: github.com/CAPPZ-ai/cappz-sdk/blob/main/src/lib/constraints/advisor.ts',
    howToUse: 'cappz-market constraints-review --guard http://guard:41452 (or --report report.json) — or POST /jobs {"input": {"report": {…}}}',
  },
  triage: {
    name: 'CAPPZ incident triage',
    description: () => 'Send a constraint reconciliation report; get the severity, what the pattern of findings most likely means (each marked strong or possible), and ordered actions — contain, preserve evidence, verify, recover, notify. Rules only, signed; it never touches equipment. Rules: github.com/CAPPZ-ai/cappz-sdk/blob/main/src/lib/constraints/advisor.ts',
    howToUse: 'cappz-market constraints-triage --report report.json — or POST /jobs {"input": {"report": {…}}}',
  },
  saml: {
    name: 'CAPPZ SAML login reconciliation',
    description: () => 'Did anyone log in to your SaaS with a SAML assertion your identity provider never issued? Send your IdP sign-in export and the SaaS SSO login export, with every subject, assertion ID, session ID and IP hashed on your computer (cappz-market saml-reconcile does it; clear identifiers are refused). Get a signed report: each login matched, orphan (never issued), reused (replayed) or a coverage gap, with severity, what the pattern most likely means and ordered actions (contain, preserve, verify, recover). The logs are not stored. Rules only. Rules: github.com/CAPPZ-ai/cappz-sdk/blob/main/src/lib/identity/samlReconcile.ts',
    howToUse: 'cappz-market saml-reconcile --issued okta.json --logins saas.csv --login-map map.json — or POST /jobs {"input": {}, "records": {"issued": [...hashed], "logins": [...hashed]}} → pay → GET /jobs/<id>/stages/0/result',
  },
  legacy: {
    name: 'CAPPZ legacy retirement reviewer',
    description: () => 'Moving off PHP or a legacy signature check? Send the evidence your own tools produced — a KeyZ Gate shadow report, route shadow reports, or a php-port inventory (no source code) — and get, signed: retire now or cut over now (with the exact command), fix (mismatch locations grouped, with the compare rule that accepts a harmless difference), or keep shadowing with an ETA at your traffic; for an inventory, an ordered porting plan by wave with blocking tables, effort and traffic share. Reports are checked against their reportHash. Rules only. Rules: github.com/CAPPZ-ai/cappz-sdk/blob/main/src/lib/legacyPort/retireAdvisor.ts',
    howToUse: 'cappz-market legacy-review --verifier report.json | --routes reports.json | --inventory inventory.json — or POST /jobs {"input": {"kind": "verifier"|"routes"|"inventory", …}} → pay → GET /jobs/<id>/stages/0/result',
  },
  scout: {
    name: 'CAPPZ subcontract scout',
    description: (env) => `For a contract you sell on: which parts to subcontract, who on the market could do them (search plus replayed reputation, never the buyer or you), and a ready cappz-market subcontract command for each, within what is unreleased and serving open milestones only. Planned by ${modelPorts(env).planner ? `a model (${modelPorts(env).model}), checked by the marketplace rules` : 'the marketplace rules (one package per open milestone)'}. Nothing is formed. Rules: github.com/CAPPZ-ai/cappz-sdk/blob/main/src/lib/marketplace/subcontractScout.ts`,
    howToUse: 'cappz-market scout <contract> — or POST /jobs {"input": {"contractId": "ct-…"}} → pay → GET /jobs/<id>/stages/0/result',
  },
};

/** One of the v15-32-00 paid agents; `evaluate` gets the request's file through `file` (absent on later requests: never stored). */
export function namedAgent(env: Env, network: Net, name: AgentName, file?: { target: EvaluationTarget; bytes: Uint8Array }, records?: SamlJobRecords) {
  const ports = modelPorts(env);
  return createPaidAgent({
    offer: { name: `${AGENT_TEXT[name].name} (${network})`, description: AGENT_TEXT[name].description(env), payTo: agentPayTo(env, network), network, currency: 'XRP', price: agentPrice(env, name), stages: SCHEDULE_PRESETS['on-completion'].stages },
    store: d1JobStore(env.DB, `${network}:${name}`),
    ledger: rpcLedgerReader,
    work: async ({ input }) => {
      const now = new Date().toISOString();
      if (name === 'evaluate') {
        if (!file) throw new Error('The file is not kept between requests: open a new job with the file to evaluate it.');
        const verdict = await evaluateDeliverable(file.target, file.bytes, { network, now, judge: ports.judge });
        return JSON.stringify(signVerdict(verdict, env.CHECK_SIGNING_SEED), null, 2);
      }
      if (name === 'draft') {
        const i = draftInput(input);
        if (!ports.drafter) throw new Error('The listing drafter has no model configured.');
        return JSON.stringify({ kind: 'cappz-listing-draft', model: ports.model, ...normalizeDraft(await ports.drafter.draft(i.text, i), i.text, { now, region: i.region ?? null, ...(i.intent ? { intent: i.intent } : {}) }) }, null, 2);
      }
      if (name === 'envelope') {
        const i = envelopeInput(input);
        if (!ports.envelopeDrafter) throw new Error('The envelope drafter has no model configured.');
        return JSON.stringify(signAdvice({ ...normalizeEnvelopeDraft(await ports.envelopeDrafter.draft(i.text, i), i.text, { device: i.device, model: ports.model }), at: now }, env.CHECK_SIGNING_SEED), null, 2);
      }
      if (name === 'review') return JSON.stringify(signAdvice({ ...reviewShadow(await reviewInput(input)), at: now }, env.CHECK_SIGNING_SEED), null, 2);
      if (name === 'triage') return JSON.stringify(signAdvice({ ...triageIncident(await triageInput(input)), at: now }, env.CHECK_SIGNING_SEED), null, 2);
      if (name === 'saml') {
        if (!records) throw new Error('The logs are not kept between requests: open a new job with the records to reconcile them.');
        const report = await reconcileSamlLogins(records.issued, records.logins, records.options);
        return JSON.stringify(signSamlReport({ report, advice: adviseSamlReconcile(report), at: now, network }, env.CHECK_SIGNING_SEED), null, 2);
      }
      if (name === 'legacy') return JSON.stringify(signLegacyReview({ review: await reviewLegacy(await checkLegacyInput(input)), at: now, network }, env.CHECK_SIGNING_SEED), null, 2);
      const i = scoutInput(input);
      const state = await marketState(env, network, true);
      if (!state) throw new Error('The marketplace log could not be read just now; the scout is retried.');
      const c = state.contracts.find((k) => k.contractId === i.contractId);
      let packages = null; let plannedBy = 'rules'; const extra: string[] = [];
      if (ports.planner && c) {
        try { packages = await ports.planner.plan({ title: c.title, categoryId: c.categoryId, unit: c.unit, quantity: c.quantity, milestones: c.milestoneStates.map((m) => ({ index: m.index, label: c.milestones[m.index].label, open: m.state !== 'released' })), need: i.need ?? null }); plannedBy = ports.model; }
        catch (e) { extra.push(`The model could not plan (${(e as Error).message}); planned by the rules instead.`); }
      }
      const report = scoutSubcontracts(state, i.contractId, { network, now, packages, plannedBy, ...(i.budgetShare !== undefined ? { budgetShare: i.budgetShare } : {}), need: i.need ?? null });
      return JSON.stringify({ kind: 'cappz-subcontract-scout', ...report, notes: [...extra, ...report.notes] }, null, 2);
    },
  });
}

/** Open a job for a named agent after every free check passed (nothing is charged for a request that cannot be done). */
export async function openNamedJob(env: Env, network: Net, name: AgentName, req: Request): Promise<{ code: number; body: unknown }> {
  if (name === 'evaluate') {
    const raw = await readBounded(req, Math.ceil(maxBytes(env) * 1.37) + 64 * 1024);
    if (!raw) return { code: 413, body: { error: `Deliverables up to ${maxBytes(env)} bytes.` } };
    let body: { input?: unknown; file?: unknown } = {};
    try { body = JSON.parse(new TextDecoder().decode(raw)); } catch { throw new Error('Send JSON: {"input": {"contractId": "ct-…"}, "file": "<base64>"}.'); }
    const input = evaluateInput(body.input);
    if (typeof body.file !== 'string' || !body.file) throw new Error('Send the delivered file as base64 in "file" (it is hashed, checked and not stored).');
    let bytes: Uint8Array; try { bytes = base64ToBytes(body.file); } catch { throw new Error('"file" is not valid base64.'); }
    if (bytes.length > maxBytes(env)) return { code: 413, body: { error: `Deliverables up to ${maxBytes(env)} bytes.` } };
    const state = await marketState(env, network, true);
    if (!state) return { code: 503, body: { error: 'The marketplace log could not be read just now; nothing was opened or charged. Retry shortly.' } };
    const target = evaluationTarget(state, { contractId: input.contractId, ...(input.milestone !== undefined ? { milestone: input.milestone } : {}), deliverableSha256: deliverableSha256Of(bytes), ...(input.acceptance !== undefined ? { acceptance: input.acceptance } : {}) });
    const agent = namedAgent(env, network, 'evaluate', { target, bytes });
    const opened = await agent.openJob({ contractId: target.contract.contractId, milestone: target.milestone, deliverableSha256: target.deliverableSha256, criteriaSource: target.source, specSha256: acceptanceHash(target.spec) });
    const done = await agent.work(opened.job.jobId);
    return { code: 201, body: { job: done, pay: (await agent.job(opened.job.jobId))?.pay ?? opened.pay, criteria: target.source, notes: target.notes } };
  }
  if (name === 'saml') {
    const raw = await readBounded(req, MAX_SAML_BODY);
    if (!raw) return { code: 413, body: { error: `Request over ${MAX_SAML_BODY / 1024 / 1024} MB (at most ${MAX_SAML_RECORDS} records per side in one run): split the period with cappz-market saml-reconcile --split. Nothing was opened or charged.` } };
    let body: { records?: unknown } = {};
    try { body = JSON.parse(new TextDecoder().decode(raw)); } catch { throw new Error('Send JSON: {"input": {}, "records": {"issued": [...], "logins": [...]}}.'); }
    const records = checkHashedRecords(body.records);
    // Stored: hashes and counts only. The records (already hashed) are used for this one run and dropped.
    const stored = { issuedSha256: await sha256HexOf(canonicalJson(records.issued)), loginsSha256: await sha256HexOf(canonicalJson(records.logins)), issued: records.issued.length, logins: records.logins.length, options: records.options };
    const agent = namedAgent(env, network, 'saml', undefined, records);
    const opened = await agent.openJob(stored);
    const done = await agent.work(opened.job.jobId);
    return { code: 201, body: { job: done, pay: (await agent.job(opened.job.jobId))?.pay ?? opened.pay } };
  }
  const body = (await req.json().catch(() => ({}))) as { input?: unknown };
  if (name === 'legacy') await checkLegacyInput(body.input);
  if (name === 'draft') { draftInput(body.input); if (!modelPorts(env).drafter) return { code: 503, body: { error: 'The listing drafter has no model configured on this service; nothing was opened or charged.' } }; }
  if (name === 'envelope') { envelopeInput(body.input); if (!modelPorts(env).envelopeDrafter) return { code: 503, body: { error: 'The envelope drafter has no model configured on this service; nothing was opened or charged.' } }; }
  if (name === 'review') await reviewInput(body.input);
  if (name === 'triage') await triageInput(body.input);
  if (name === 'scout') {
    const i = scoutInput(body.input); const state = await marketState(env, network, true);
    if (!state) return { code: 503, body: { error: 'The marketplace log could not be read just now; nothing was opened or charged. Retry shortly.' } };
    const c = state.contracts.find((k) => k.contractId === i.contractId);
    if (!c) throw new Error(`No contract ${i.contractId} on the ${network} market.`);
    if (c.state === 'completed' || c.state === 'cancelled') throw new Error(`${c.contractId} is ${c.state}; there is nothing left to subcontract.`);
  }
  const agent = namedAgent(env, network, name);
  const opened = await agent.openJob(body.input);
  const done = await agent.work(opened.job.jobId);
  return { code: 201, body: { job: done, pay: (await agent.job(opened.job.jobId))?.pay ?? opened.pay } };
}

/* ── v15-38-00: payee confirmation ───────────────────────────────────────────────────────────────────── */

export const payeePrices = (env: Partial<Env>) => ({ service: Number(env.PRICE_PAYEE_XRP || '0.1'), platform: Number(env.PRICE_PAYEE_PLATFORM_XRP || '0.01') });

/** Two stages, two payees: the platform fee up front to the CAPPZ treasury, the service fee to the operator for the signed report. */
export function payeeOffer(env: Partial<Env>, network: Net): AgentOffer {
  const { service, platform } = payeePrices(env); const total = Math.round((service + platform) * 1e6) / 1e6;
  const treasury = network === 'mainnet' ? env.PAY_TO_MAINNET! : env.PAY_TO_TESTNET!;
  const operator = (network === 'mainnet' ? env.AGENT_PAY_TO_MAINNET : env.AGENT_PAY_TO_TESTNET) || treasury;
  return {
    name: `CAPPZ payee confirmation (${network})`,
    description: 'Before a large payment: are these the payment instructions the payee declared — on the market, endorsed from the payee\'s own XRPL wallet, past a 72-hour cooling period, not revoked or replaced — and not a lookalike of an address you paid, or a change from where you paid them before? XRPL addresses (plus every counterparty-check fact) or a bank account by salted digest. Signed ok / warn / stop report. Rules: github.com/CAPPZ-ai/cappz-sdk/blob/main/src/lib/marketplace/payeeConfirmation.ts',
    payTo: operator, network, currency: 'XRP', price: total,
    stages: [
      { label: 'Platform fee', kind: 'upfront', share: platform / total, payTo: treasury, deliverable: 'The check runs.' },
      { label: 'Payee confirmation', kind: 'completion', share: service / total, payTo: operator, deliverable: 'The signed report (its SHA-256 is shown before you pay).' },
    ],
  };
}

/** Validate a payee confirmation request before anything is opened (the payer's bank number never arrives: only digests). */
export function payeeInput(input: unknown): Omit<PayeeConfirmRequest, 'network'> {
  const i = (typeof input === 'object' && input ? input : {}) as Record<string, unknown>;
  const usage = 'Send {"input": {"payee": "p-…", "address": "r…", "destinationTag"?: 7}} or {"input": {"payee": "p-…", "bankDigests": ["<sha256>", …]}}; optionally "payer", "amount", "currency", "contractId", "coolingHours".';
  if (typeof i.payee !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(i.payee)) throw new Error(`Name the payee by party id. ${usage}`);
  let instrument: PayeeConfirmRequest['instrument'];
  if (i.address !== undefined) {
    if (!isValidClassicAddress(String(i.address))) throw new Error(`${String(i.address)} is not a valid XRPL classic address.`);
    const tag = i.destinationTag === undefined ? undefined : Number(i.destinationTag);
    if (tag !== undefined && !(Number.isInteger(tag) && tag >= 0 && tag <= 0xffffffff)) throw new Error('destinationTag is a whole number from 0 to 4294967295.');
    instrument = { kind: 'xrpl', address: String(i.address), ...(tag !== undefined ? { destinationTag: tag } : {}) };
  } else if (Array.isArray(i.bankDigests)) {
    if (!i.bankDigests.length || i.bankDigests.length > 32 || !i.bankDigests.every((d) => typeof d === 'string' && /^[0-9a-f]{64}$/.test(d))) throw new Error('bankDigests is 1 to 32 SHA-256 digests (bankAccountDigest with each declaration\'s salt), never the account number.');
    instrument = { kind: 'bank', digests: i.bankDigests as string[] };
  } else throw new Error(usage);
  if (i.payer !== undefined && !isValidClassicAddress(String(i.payer))) throw new Error('payer is not a valid XRPL classic address.');
  const amount = i.amount === undefined ? undefined : Number(i.amount);
  if (amount !== undefined && !(amount >= 0)) throw new Error('amount must be a number.');
  const currency = i.currency === undefined ? undefined : currencyOf(String(i.currency));
  if (i.currency !== undefined && !currency) throw new Error('currency must name a payment asset: XRP, CAPPZ, USD-tokenZ/1 (RLUSD) or USD.');
  if (i.contractId !== undefined && !/^ct-[A-Za-z0-9-]{1,64}$/.test(String(i.contractId))) throw new Error('contractId is ct-….');
  const cooling = i.coolingHours === undefined ? undefined : Number(i.coolingHours);
  if (cooling !== undefined && !(cooling >= 24 && cooling <= 24 * 30)) throw new Error('coolingHours is from 24 to 720.');
  return { payee: i.payee, instrument, ...(i.payer ? { payer: String(i.payer) } : {}), ...(amount !== undefined ? { amount } : {}), ...(currency ? { currency } : {}), ...(i.contractId ? { contractId: String(i.contractId) } : {}), ...(cooling !== undefined ? { coolingHours: cooling } : {}) };
}

export function payeeAgent(env: Env, network: Net) {
  return createPaidAgent({
    offer: payeeOffer(env, network),
    store: d1JobStore(env.DB, `${network}:payee`),
    ledger: rpcLedgerReader,
    work: async ({ input }) => {
      const log = await marketLog(env, network, true);
      if (!log) throw new Error('The marketplace log could not be read just now; the confirmation is retried.');
      const report = await runPayeeConfirmation({ network, ...payeeInput(input) }, log.state, log.txs);
      // Never deliver a report built on an unreadable ledger: fail the stage (it is retried) instead.
      if (report.binding.state === 'anchor-unreadable' || report.counterparty?.ledger?.error) throw new Error('The ledger could not be read just now; the confirmation is retried, and the service fee is not due until it succeeds.');
      return JSON.stringify(signPayeeReport(report, env.CHECK_SIGNING_SEED), null, 2);
    },
  });
}

const PAYEE_HOW = 'cappz-market confirm-payee <party> --address r… [--tag 7] [--amount 25] — or POST /<network>/payee/jobs {"input": {"payee": "p-…", "address": "r…"}} → pay the platform fee shown → POST /jobs/<id>/payments → pay the confirmation stage → GET /jobs/<id>/stages/1/result';

/**
 * Deal-bound signing approval (free): replay the public log now (never a cached copy, so a dispute raised a moment
 * ago counts) and approve this exact unsigned escrow transaction, or say why not. Read-only: nothing is stored.
 */
export async function authorize(body: unknown, network: Net, state: MarketState | null, seedHex: string, now = new Date().toISOString(), requestAuth?: RequestAuth) {
  const b = (typeof body === 'object' && body ? body : {}) as Record<string, unknown>;
  const tx = b.tx && typeof b.tx === 'object' ? b.tx as Record<string, unknown> : null;
  const milestone = Number(b.milestone);
  if (!tx || typeof b.contractId !== 'string' || !Number.isInteger(milestone) || milestone < 0) throw new Error('Send {"contractId": "ct-…", "milestone": 0, "tx": {…unsigned, autofilled…}} and, for agents above their threshold, the grantor’s "coSignature".');
  if (!state) return { code: 503, body: { approved: false, reasons: [{ code: 'market-unreadable', message: 'The marketplace log could not be read just now; nothing is approved. Retry shortly.' }] } };
  const d = await evaluateSigningIntent(state, { network, contractId: b.contractId, milestone, tx, ...(b.coSignature && typeof b.coSignature === 'object' ? { coSignature: b.coSignature as never } : {}), ...(requestAuth ? { requestAuth } : {}) }, now);
  return d.approved ? { code: 200, body: { approved: true, ...signApproval(d.approval, seedHex) } } : { code: 200, body: { ...d, ...(requestAuth ? { requestAuth } : {}) } };
}

/** One request verifier (replay cache) per network per isolate. Nonces are per isolate: a replayed /authorize only gets the same approval of the same single-use ledger transaction again. */
const verifiers = new Map<Net, AgentRequestVerifier>();
const verifierFor = (n: Net) => { let v = verifiers.get(n); if (!v) { v = createAgentRequestVerifier(); verifiers.set(n, v); } return v; };

const FREE_SKILLS = (origin: string, nets: readonly Net[]): AgentSkill[] => [
  ...nets.map((n) => ({ id: `signing-approval-${n}`, name: `Deal-bound signing approval (${n})`, description: `Free: POST ${origin}/${n}/authorize {"contractId","milestone","tx"} → a signed approval of that exact unsigned escrow transaction, or the reasons it is refused. Sign the request (RFC 9421) with your declared key; required when your mandate binds one.`, tags: ['free', 'approval', `xrpl-${n}`], inputModes: ['application/json'], outputModes: ['application/json'] })),
  ...nets.map((n) => ({ id: `reputation-${n}`, name: `Reputation attestation (${n})`, description: `Free: GET ${origin}/${n}/reputation/<partyId> → a signed snapshot of the party's ledger facts, marketplace history and standing, kept separate.`, tags: ['free', 'reputation', `xrpl-${n}`], inputModes: ['application/json'], outputModes: ['application/json'] })),
];

/** The signed A2A card: the whole service (top level) or one network's paid check agent. */
export function serviceCard(env: Env, origin: string, network: Net | null) {
  const nets = network ? [network] : NETS;
  const paid = network ? agentFor(env, network).card() : undefined;
  const card = buildAgentCard({
    url: network ? `${origin}/${network}` : origin, version: SERVICE_VERSION, ...(paid ? { paid } : { manifest: { name: 'cappz-check', version: SERVICE_VERSION, network: 'xrpl', operations: [] } }),
    name: network ? undefined : 'CAPPZ check service', description: network ? undefined : 'Counterparty checks, payee confirmations, stage evaluations, listing drafts, subcontract scouting, Constraint Guard help — envelope drafts, shadow-report reviews, incident triage — SAML login reconciliation and legacy retirement reviews (paid, per network); deal-bound signing approvals and reputation attestations (free). Reports, verdicts, approvals and attestations are signed with Ed25519.',
    provider: { organization: 'CAPPZ', url: 'https://cappz.ai' }, documentationUrl: 'https://github.com/CAPPZ-ai/cappz-sdk/tree/main/packages/cappz-check-worker',
    extraSkills: [...(network ? [] : NETS.map((n) => ({ id: `counterparty-check-${n}`, name: `CAPPZ counterparty check (${n})`, description: `Paid per check: ${origin}/${n}/.well-known/agent-card.json describes it. Skill: ${AGENT_SKILLS.check.skill}`, tags: ['paid', `xrpl-${n}`] }))),
      ...nets.flatMap((n) => AGENT_NAMES.map((a) => ({ id: `${a}-${n}`, name: `${AGENT_TEXT[a].name} (${n})`, description: `Paid, ${agentPrice(env, a)} XRP per job: ${origin}/${n}/${a}/agent. ${AGENT_TEXT[a].howToUse} Skill: ${AGENT_SKILLS[a].skill}`, tags: ['paid', a, `xrpl-${n}`], inputModes: ['application/json'], outputModes: ['application/json'] }))),
      ...nets.map((n) => ({ id: `payee-${n}`, name: `CAPPZ payee confirmation (${n})`, description: `Paid, ${payeePrices(env).platform} XRP platform fee + ${payeePrices(env).service} XRP per confirmation: ${origin}/${n}/payee/agent. ${PAYEE_HOW} Skill: ${AGENT_SKILLS.payee.skill}`, tags: ['paid', 'payee', `xrpl-${n}`], inputModes: ['application/json'], outputModes: ['application/json'] })),
      ...FREE_SKILLS(origin, nets)],
    requestSigning: 'optional',
    signingKeyTrust: 'This card, reports, approvals and attestations are signed by the key published in the marketplace discovery document (/.well-known/cappz-market.json, services.counterpartyCheck.publicKey) and at GET /key: trust state published-key. No KeyZ wallet declaration names it yet.',
  });
  return signAgentCard(card, env.CHECK_SIGNING_SEED);
}

const JOB = /^\/(mainnet|testnet)\/jobs\/(job-[0-9a-f]{16})(\/payments|\/retry|\/stages\/(\d+)\/result)?$/;

export default {
  async fetch(req: Request, env: Env, ctx: Ctx): Promise<Response> {
    const url = new URL(req.url);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    try {
      const publicKey = hex(ed25519.getPublicKey(unhex(env.CHECK_SIGNING_SEED)));
      const wellKnown = /^(?:\/(mainnet|testnet))?\/\.well-known\/agent-card\.json$/.exec(url.pathname);
      if (req.method === 'GET' && wellKnown) return json(200, serviceCard(env, url.origin, (wellKnown[1] as Net | undefined) ?? null));
      const repu = /^\/(mainnet|testnet)\/reputation\/([A-Za-z0-9._-]{1,64})$/.exec(url.pathname);
      if (repu) {
        if (req.method !== 'GET') return json(405, { error: 'GET /<network>/reputation/<partyId>' });
        const signed = await reputationFor(env, repu[1] as Net, repu[2]);
        if (!signed) return json(503, { error: 'The marketplace log could not be read just now; nothing is attested. Retry shortly.' });
        return json(200, signed);
      }
      // v16-12-00 the marketplace's hosted MCP server (a marketplace service, keyless: reads, handoff links, capsule checks, skills).
      if (url.pathname === '/mcp' || url.pathname === '/mcp/') {
        return hostedMarketMcpResponse(req, {
          state: (n) => (n === 'devnet' ? Promise.resolve(null) : marketState(env, n as Net)),
          entries: async (n) => (n === 'devnet' ? null : (await marketLog(env, n as Net))?.entries ?? null),
          // Unknown parties get no attestation over MCP (the GET route still attests "unknown" for a direct check).
          reputation: async (n, id) => ((await marketState(env, n as Net))?.parties.has(id) ? reputationFor(env, n as Net, id) : null),
          skills: SKILLS_INDEX_JSON as SkillIndex, version: SDK_VERSION,
        }, CORS);
      }
      // v16-11-00 public read for chat windows that can only fetch a URL: the replayed public log as cards with handoff links.
      const mr = /^\/(mainnet|testnet)\/market(?:\/([A-Za-z0-9._:-]{1,96}))?$/.exec(url.pathname);
      if (mr) {
        if (req.method !== 'GET') return json(405, { error: 'GET /<network>/market?q=… or /<network>/market/<id>' });
        const network = mr[1] as Net; const state = await marketState(env, network);
        if (!state) return json(503, { error: 'The marketplace log could not be read just now. Retry shortly.' });
        const sp = url.searchParams;
        const result = mr[2] ? publicShow(state, mr[2], network) : publicFind(state, { text: sp.get('q') ?? '', wanted: sp.get('wanted') === 'true' || sp.get('wanted') === '1', category: sp.get('category') ?? undefined, region: sp.get('region') ?? undefined, limit: Number(sp.get('limit') ?? 20) || 20 }, network);
        if (sp.get('format') === 'text') return new Response(publicReadText(result as Record<string, unknown> | null), { status: result ? 200 : 404, headers: { ...CORS, 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'public, max-age=60' } });
        return result ? json(200, result) : json(404, { error: `Nothing on the ${network} market has id ${mr[2]}.` });
      }
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/key')) {
        return json(200, { service: 'CAPPZ counterparty check', price: `${env.PRICE_XRP || '0.01'} XRP per check`, networks: Object.fromEntries(NETS.map((n) => [n, `${url.origin}/${n}`])), signature: { alg: 'Ed25519', publicKey }, howToUse: 'cappz-market check <address|party> [--network mainnet] — or POST /<network>/jobs {"input": {"address": "r…"}} → pay the stage shown → GET /<network>/jobs/<id>/stages/0/result', approvals: 'Free: POST /<network>/authorize {"contractId", "milestone", "tx"} → a signed approval of that exact unsigned escrow transaction or token stage payment, or the reasons it is refused. Rules: https://github.com/CAPPZ-ai/cappz-sdk/blob/main/src/lib/marketplace/signingApproval.ts', reputation: 'Free: GET /<network>/reputation/<partyId> → a signed reputation attestation.', mcp: `Free, keyless: ${url.origin}/mcp is the marketplace's hosted MCP server (Streamable HTTP, no sign-in): find, show (with key and mandates), reputation (signed), fees, usage stats, handoff links, context-capsule checks, skills.`, market: 'Free: GET /<network>/market?q=<words>[&wanted=true][&format=text] → listings (or requests) with handoff links a person opens to act; GET /<network>/market/<id> → one listing, request or party.', agentCard: `${url.origin}/.well-known/agent-card.json`, rules: 'https://github.com/CAPPZ-ai/cappz-sdk/blob/main/src/lib/marketplace/counterpartyCheck.ts',
          skills: SKILL_INDEX, checkSkill: AGENT_SKILLS.check.skill,
          agents: { ...Object.fromEntries(AGENT_NAMES.map((a) => [a, { name: AGENT_TEXT[a].name, price: `${agentPrice(env, a)} XRP per job`, networks: Object.fromEntries(NETS.map((n) => [n, `${url.origin}/${n}/${a}`])), howToUse: AGENT_TEXT[a].howToUse, ...AGENT_SKILLS[a] }])),
            payee: { name: 'CAPPZ payee confirmation', price: `${payeePrices(env).platform} XRP platform fee + ${payeePrices(env).service} XRP per confirmation`, networks: Object.fromEntries(NETS.map((n) => [n, `${url.origin}/${n}/payee`])), howToUse: PAYEE_HOW, ...AGENT_SKILLS.payee } } });
      }
      // v15-38-00 payee confirmation: /<net>/payee[/agent|/health|/jobs|/jobs/<id>[/payments|/retry|/stages/<n>/result]]
      const pa = /^\/(mainnet|testnet)\/payee(\/agent|\/health|\/jobs|\/jobs\/(job-[0-9a-f]{16})(\/payments|\/retry|\/stages\/(\d+)\/result)?)?$/.exec(url.pathname);
      if (pa) {
        const network = pa[1] as Net; const sub = pa[2]; const id = pa[3]; const tail = pa[4]; const stageN = pa[5];
        const agent = payeeAgent(env, network);
        if (req.method === 'GET' && (!sub || sub === '/agent')) return json(200, { ...agent.card(), publicKey, howToUse: PAYEE_HOW, ...AGENT_SKILLS.payee });
        if (req.method === 'GET' && sub === '/health') return json(200, { ok: true, network, agent: 'payee', stages: agent.card().stages.map((s) => ({ label: s.label, payTo: s.payTo, amount: s.amount })) });
        if (req.method === 'POST' && sub === '/jobs') {
          const body = (await req.json().catch(() => ({}))) as { input?: unknown };
          const input = payeeInput(body.input);
          const state = await marketState(env, network, true);
          if (!state) return json(503, { error: 'The marketplace log could not be read just now; nothing was opened or charged. Retry shortly.' });
          if (!state.parties.has(input.payee)) return json(404, { error: `No party ${input.payee} on the ${network} market: do not pay these instructions. Get the payee id from your contract. Nothing was opened or charged.` });
          // The job keeps the request as sent (validated above); the work step validates it again when it runs.
          const opened = await agent.openJob(body.input);
          return json(201, opened);
        }
        if (id) {
          if (req.method === 'GET' && !tail) { const j = await agent.job(id); return j ? json(200, j) : json(404, { error: 'Unknown job.' }); }
          if (req.method === 'POST' && tail === '/payments') {
            const b = (await req.json().catch(() => ({}))) as { txHash?: string };
            const check = await agent.claimPayment(id, String(b.txHash ?? ''));
            await agent.work(id); // the platform fee unlocks the check: run it now, so the report's hash is ready for the next stage
            return json(200, check);
          }
          if (req.method === 'POST' && tail === '/retry') return json(200, await agent.retry(id));
          if (req.method === 'GET' && stageN !== undefined) {
            const r = await agent.result(id, Number(stageN));
            if (r.state === 'released') return new Response(r.bytes as unknown as BodyInit, { status: 200, headers: { 'content-type': 'application/json; charset=utf-8', 'x-result-sha256': r.hash, ...CORS } });
            if (r.state === 'payment-required') return json(402, { message: 'Ready — pay this stage to receive it.', resultSha256: r.hash, pay: r.pay });
            return json(409, { message: 'Not ready yet.', job: r.job });
          }
        }
        return json(405, { error: 'Method not allowed.' });
      }
      // v15-32-00 named agents: /<net>/<agent>[/agent|/health|/jobs|/jobs/<id>[/payments|/retry|/stages/<n>/result]]
      const na = /^\/(mainnet|testnet)\/(evaluate|draft|scout|envelope|review|triage|saml|legacy)(\/agent|\/health|\/jobs|\/jobs\/(job-[0-9a-f]{16})(\/payments|\/retry|\/stages\/(\d+)\/result)?)?$/.exec(url.pathname);
      if (na) {
        const network = na[1] as Net; const name = na[2] as AgentName; const sub = na[3]; const id = na[4]; const tail = na[5]; const stageN = na[6];
        const agent = namedAgent(env, network, name);
        if (req.method === 'GET' && (!sub || sub === '/agent')) return json(200, { ...agent.card(), publicKey, model: name === 'evaluate' ? (modelPorts(env).judge?.model ?? null) : name === 'review' || name === 'triage' || name === 'saml' || name === 'legacy' ? null : modelPorts(env).model, howToUse: AGENT_TEXT[name].howToUse, ...AGENT_SKILLS[name] });
        if (req.method === 'GET' && sub === '/health') return json(200, { ok: name === 'draft' ? !!modelPorts(env).drafter : name === 'envelope' ? !!modelPorts(env).envelopeDrafter : true, network, agent: name, payTo: agent.offer.payTo, price: agent.offer.price });
        if (req.method === 'POST' && sub === '/jobs') { const r = await openNamedJob(env, network, name, req); return json(r.code, r.body); }
        if (id) {
          if (req.method === 'GET' && !tail) { const j = await agent.job(id); return j ? json(200, j) : json(404, { error: 'Unknown job.' }); }
          if (req.method === 'POST' && tail === '/payments') { const b = (await req.json().catch(() => ({}))) as { txHash?: string }; return json(200, await agent.claimPayment(id, String(b.txHash ?? ''))); }
          if (req.method === 'POST' && tail === '/retry') { const j = await agent.retry(id); if (j && name !== 'evaluate' && name !== 'saml') ctx.waitUntil(agent.work(id)); return json(200, j); }
          if (req.method === 'GET' && stageN !== undefined) {
            const r = await agent.result(id, Number(stageN));
            if (r.state === 'released') return new Response(r.bytes as unknown as BodyInit, { status: 200, headers: { 'content-type': 'application/json; charset=utf-8', 'x-result-sha256': r.hash, ...CORS } });
            if (r.state === 'payment-required') return json(402, { message: 'Ready — pay this stage to receive it.', resultSha256: r.hash, pay: r.pay });
            return json(409, { message: 'Not ready yet.', job: r.job });
          }
        }
        return json(405, { error: 'Method not allowed.' });
      }
      const top = /^\/(mainnet|testnet)(\/agent|\/health|\/jobs|\/authorize)?$/.exec(url.pathname);
      if (top && top[2] === '/authorize') {
        if (req.method !== 'POST') return json(405, { error: 'POST {"contractId", "milestone", "tx"} to get a signing approval.' });
        const network = top[1] as Net;
        // The raw bytes: the signature covers their Content-Digest.
        const bytes = await readBounded(req, 256 * 1024);
        if (!bytes) return json(413, { error: 'Request body over 256 KB.' });
        let body: unknown = {};
        try { body = JSON.parse(new TextDecoder().decode(bytes)); } catch { body = {}; }
        const state = await marketState(env, network, true);
        const requestAuth = state ? await verifierFor(network).verify(state, req, bytes) : undefined;
        const r = await authorize(body, network, state, env.CHECK_SIGNING_SEED, new Date().toISOString(), requestAuth);
        return json(r.code, r.body);
      }
      if (top) {
        const network = top[1] as Net; const agent = agentFor(env, network);
        if (req.method === 'GET' && (!top[2] || top[2] === '/agent')) return json(200, { ...agent.card(), publicKey, howToUse: 'POST /jobs {"input": {"address": "r…"}} → pay the stage shown → GET /jobs/<id>/stages/0/result' });
        if (req.method === 'GET' && top[2] === '/health') return json(200, { ok: true, network, payTo: agent.offer.payTo });
        if (req.method === 'POST' && top[2] === '/jobs') {
          const body = (await req.json().catch(() => ({}))) as { input?: unknown };
          checkInput(body.input, network);
          const opened = await agent.openJob(body.input);
          const done = await agent.work(opened.job.jobId); // checks take a second or two: answer with the result's hash ready
          return json(201, { job: done, pay: (await agent.job(opened.job.jobId))?.pay ?? opened.pay });
        }
      }
      const m = JOB.exec(url.pathname);
      if (!m) return json(404, { error: 'Not found. GET / for how to use this service.' });
      const [, net, id, sub, stage] = m; const agent = agentFor(env, net as Net);
      if (req.method === 'GET' && !sub) { const j = await agent.job(id); return j ? json(200, j) : json(404, { error: 'Unknown job.' }); }
      if (req.method === 'POST' && sub === '/payments') { const b = (await req.json().catch(() => ({}))) as { txHash?: string }; return json(200, await agent.claimPayment(id, String(b.txHash ?? ''))); }
      if (req.method === 'POST' && sub === '/retry') { const j = await agent.retry(id); if (j) ctx.waitUntil(agent.work(id)); return json(200, j); }
      if (req.method === 'GET' && stage !== undefined) {
        const r = await agent.result(id, Number(stage));
        if (r.state === 'released') return new Response(r.bytes as unknown as BodyInit, { status: 200, headers: { 'content-type': 'application/json; charset=utf-8', 'x-result-sha256': r.hash, ...CORS } });
        if (r.state === 'payment-required') return json(402, { message: 'Ready — pay this stage to receive it.', resultSha256: r.hash, pay: r.pay });
        return json(409, { message: 'Not ready yet.', job: r.job });
      }
      return json(405, { error: 'Method not allowed.' });
    } catch (e) { return json(400, { error: (e as Error).message }); }
  },
};
