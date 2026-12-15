/**
 * COPE node crystallized. Node ID: v15-25-00-cappz-market-commands.
 * Provenance: m/44'/144'/100'/principles/cope/v1#marketplace
 *
 * The cappz-market commands — one table, served as a CLI and as MCP tools.
 * Every write runs the marketplace's own builders (the same rules as the web
 * app, including mandates for agent parties) and is published to the shared
 * log as the signed-in account. Money moves only from the wallet on this
 * computer, on the network the caller chooses (one market per network), after a balance check;
 * on mainnet a command that moves money also needs `yes`.
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import SKILLS_INDEX from '../../skills/index.json';
import { searchSkills, type SkillIndex } from './skillsSearch';
import { join, resolve } from 'node:path';
import type { XrplNetwork } from '../../src/lib/xrpl/ledgerCheck';
import { isValidClassicAddress } from 'xrpl';
import { fetchAccountTransactions, fetchLedgerTx } from '../../src/lib/xrpl/ledgerCheck';
import { USAGE_PERIODS, formatAmounts, marketUsage, paidJobsOf, serviceAccountsOf, type UsagePeriod } from '../../src/lib/marketplace/usage';
import { isHybridBoxKey, openWith, sealTo, type SealedBox } from '../../src/lib/crypto/sealedBox';
import * as M from '../../src/lib/marketplace/model';
import { CATEGORIES, REGIONS, categoryOf, rootCategoryOf } from '../../src/lib/marketplace/catalog';
import { milestoneAmounts, defaultMilestones, subcontractGate } from '../../src/lib/marketplace/rules';
import { searchMarket } from '../../src/lib/marketplace/search';
import { listingCard, requestCard } from '../../src/lib/marketplace/publicRead';
import { HANDOFF_KINDS, describeHandoff, decodeHandoff, handoffUrl, normalizeIntent, type HandoffIntent } from '../../src/lib/marketplace/chatHandoff';
import { checkAlignment, checkLoop, compareRoutes, composeChain, specProblems, suggestAlignment, type WorldModelAlignment, type WorldModelSpec } from '../../src/lib/worldModel/index';
import { createContextCapsule, extractCapsule, formatCapsule, verifyContextCapsule, CAPSULE_DEFAULT_AUD, CAPSULE_MAX_TTL_MS, type CopeRef } from '../../src/lib/identity/contextCapsule';
import { decodeDisclosure } from '../../src/lib/identity/sdJwt';
import { parseDidKey } from '../../src/lib/identity/didKey';
import { fromHex } from '../../src/lib/identity/canonical';
import { copeAlias } from '../../src/lib/wallets/paths';
import { matchDemand } from '../../src/lib/marketplace/matching';
import { channelCapDrops, channelIdOf, payChannelNode, prepareChannelClaim, prepareChannelClose, prepareChannelCreate, prepareChannelFeePayments, signChannelClaim, unitPriceDrops, verifyChannelClaim } from '../../src/lib/marketplace/settlement';
import { tokenEscrowFormation } from '../../src/lib/marketplace/tokenEscrow';
import { contractRail, newEscrowSecret, prepareEscrowFinish, prepareStageEscrows, prepareStagePayments, stagePaymentLegs } from '../../src/lib/marketplace/settlement';
import { assetLabel, assetsOn, currencyOf as assetCodeOf, formatMoney, fromMinor, PAYMENT_ASSETS, tokenSpecFor } from '../../src/lib/marketplace/paymentAssets';
import { fundingNeed, fundingSummary, prepareTrustSet } from '../../src/lib/marketplace/walletFunding';
import { liveSigningDeps, seedSigner, signAndSubmit, signAndSubmitAll, type SigningDeps } from '../../src/lib/marketplace/ledgerSigning';
import { approvalHook, coSignTx, verifyCoSignature, type CoSignature, type CoSignTerms } from '../../src/lib/marketplace/signingApproval';
import { milestoneEscrowLegs } from '../../src/lib/marketplace/settlement';
import { xrpNeededForStage } from '../../src/lib/marketplace/walletFunding';
import { AGENT_OPERATIONS, executeAgentOperation, type AgentOperation } from '../../src/lib/marketplace/agentApi';
import { readTrustLine, verifyCheck, type SignedCheck } from '../../src/lib/marketplace/counterpartyCheck';
import { bankAccountDigest, bindingOf, buildPayeeAnchor, buildPayeeInstructions, buildPayeeRevocation, newBankSalt, newInstructionsId, prepareEndorsement, readAnchor, resolvePayeeLogs, verifyPayeeReport, type PayeeInstructionsContent, type SignedPayeeReport } from '../../src/lib/marketplace/payeeConfirmation';
import type { MarketplaceVerb } from '../../src/lib/marketplace/marketplaceVerbs';
import type { ContractView, Currency, ListingContent, PartyKind, PartyProfile, PartyRole, SupplyOfferContent, SupplyRequestContent } from '../../src/lib/marketplace/types';
import type { ListingView, MarketState, RequestView } from '../../src/lib/marketplace/replay';
import { ToolError, callHostedFunction, agentKey, agentSigningKey, boxKey, ensureAgentKey, getDiscovery, homeDir, loadMarket, publicEntries, marketNetwork, marketUrl, newWallet, partyIdForAccount, recallSecret, rememberSecret, requireWallet, resetDemo, session, signIn, wallet, walletStatus, type GlobalOptions, type Market } from './context';
import { agentRequestHook, signAgentRequest, type RequestSignHook } from '../../src/lib/marketplace/agentRequestAuth';
import { acceptanceProblems, type AcceptanceSpec } from '../../src/lib/marketplace/acceptance';
import { milestonePlanPresets } from '../../src/lib/marketplace/rules';
import { verdictSha256, verdictSupportsAcceptance, verifyVerdict, type SignedVerdict } from '../../src/lib/marketplace/stageEvaluation';
import { describePlans, inventoryReason, parseListingPlans, planListingChange, sellerListings } from '../../src/lib/marketplace/sellerListings';

/**
 * RFC 9421 request signing with this party's declared key, when its profile declares the key kept on this computer
 * (the same Signature-Input / Signature / Content-Digest headers card networks' agent protocols and Web Bot Auth use).
 * Absent: requests go unsigned, as before, and the service reports them as not-signed.
 */
async function requestHookFor(mk: Market): Promise<RequestSignHook | undefined> {
  const me = mk.partyId ? mk.state.parties.get(mk.partyId) : undefined;
  const k = await agentSigningKey(mk.partyId, me?.keyDeclaration, me?.pqKeyDeclaration);
  return k ? agentRequestHook(k) : undefined;
}


/**
 * Signing deps that ask the marketplace's approval service to approve each exact escrow transaction before it is
 * signed, and verify the signed approval against the published key and those bytes. Fails closed: no approval, no
 * signature. Networks the service does not cover (devnet) sign without one, and say so.
 */
async function approvedSigning(net: string, contractId: string, milestone: number, approvals: string[], coSignature?: CoSignature, signRequest?: RequestSignHook): Promise<SigningDeps> {
  const d = await getDiscovery(); const svc = d.services?.counterpartyCheck;
  if (!svc?.url || !svc.publicKey) {
    if (net === 'mainnet') throw new ToolError(`${marketUrl()} publishes no signing-approval service, so mainnet escrow is not signed.`);
    approvals.push(`none (no approval service published for ${net})`); return liveSigningDeps;
  }
  if (!svc.networks.includes(net)) { approvals.push(`none (the approval service covers ${svc.networks.join(' and ')}, not ${net})`); return liveSigningDeps; }
  const hook = approvalHook({ serviceUrl: svc.url, publicKey: svc.publicKey, network: net as XrplNetwork, contractId, milestone, coSignature, signRequest, onApproved: (a) => approvals.push(a.approval.requestAuth ? `${a.approval.txHash} (request ${a.approval.requestAuth.state})` : a.approval.txHash) });
  return { ...liveSigningDeps, approve: async (prepared) => { try { await hook(prepared); } catch (e) { throw new ToolError((e as Error).message, 'Check the deal with: cappz-market show ' + contractId); } } };
}

/** The grantor party whose profile account made this (service-verified) co-signature. */
function coSignerOf(mk: Market, c: ContractView, cs: CoSignature): string | undefined {
  const grantors = mk.state.mandates.filter((m) => m.agentPartyId === c.buyerId).map((m) => m.grantedBy);
  return grantors.find((g) => { const acct = mk.state.parties.get(g)?.xrplAccount; return !!acct && verifyCoSignature(cs, acct, new Date().toISOString()).length === 0; });
}

/** Read a co-signature given as JSON or as a file path. */
async function readCoSignature(v: unknown): Promise<CoSignature | undefined> {
  if (v === undefined) return undefined;
  const text = String(v).trim().startsWith('{') ? String(v) : await readFile(resolve(String(v)), 'utf8');
  try { const cs = JSON.parse(text) as CoSignature; if (!cs.terms || !cs.txBlob) throw new Error('shape'); return cs; } catch { throw new ToolError('--co-signature must be the JSON (or a file of it) that cappz-market cosign printed.'); }
}

export type ParamType = 'string' | 'number' | 'boolean' | 'json';
export interface Param { name: string; type: ParamType; description: string; required?: boolean; positional?: boolean }
export interface Command {
  name: string;
  summary: string;
  params: Param[];
  /** Moves money: on mainnet it needs `yes`. */
  money?: boolean;
  run(args: Record<string, unknown>, o: GlobalOptions): Promise<Record<string, unknown>>;
}

// ─── Small helpers ────────────────────────────────────────────────

/** `@path` reads a file; anything else is the text itself. */
const textOrFile = async (v: unknown): Promise<string | undefined> => {
  if (v === undefined || v === null || v === '') return undefined;
  const t = String(v);
  return t.startsWith('@') ? readFile(resolve(t.slice(1)), 'utf8') : t;
};
/** A JSON value from text or @file; `what` names it in the error. */
const jsonOrFile = async <T>(v: unknown, what: string): Promise<T> => {
  const t = await textOrFile(v);
  if (t === undefined) throw new ToolError(`Missing ${what}.`);
  try { return JSON.parse(t) as T; } catch (e) { throw new ToolError(`${what} is not valid JSON: ${(e as Error).message}`, 'Pass the JSON itself or @path/to/file.json.'); }
};
/** COPE references: a JSON array of {path, title?, note?}, or comma-separated addresses (each optionally "address=title"). */
const copeRefsOf = (raw: string | undefined): CopeRef[] => {
  if (!raw) return [];
  const t = raw.trim();
  if (t.startsWith('[')) { try { return (JSON.parse(t) as CopeRef[]).map((c) => ({ ...c, path: copeAlias(String(c.path)) })); } catch { throw new ToolError('--cope JSON must be an array of {"path", "title"?, "note"?}.'); } }
  return t.split(',').map((x) => x.trim()).filter(Boolean).map((x) => { const i = x.indexOf('='); return i > 0 ? { path: copeAlias(x.slice(0, i).trim()), title: x.slice(i + 1).trim() } : { path: copeAlias(x) }; });
};

const str = (a: Record<string, unknown>, k: string, fallback?: string): string => {
  const v = a[k];
  if (v === undefined || v === null || v === '') { if (fallback !== undefined) return fallback; throw new ToolError(`Missing ${k}.`); }
  return String(v);
};
const num = (a: Record<string, unknown>, k: string, fallback?: number): number => {
  const v = a[k];
  if (v === undefined || v === null || v === '') { if (fallback !== undefined) return fallback; throw new ToolError(`Missing ${k}.`); }
  const n = Number(v);
  if (!Number.isFinite(n)) throw new ToolError(`${k} must be a number, got “${String(v)}”.`);
  return n;
};
const list = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : typeof v === 'string' && v ? v.split(',').map((x) => x.trim()).filter(Boolean) : []);
const money = (amount: number, currency: Currency) => ({ amount, currency });
/** Any payment asset by code, id or alias (XRP, CAPPZ, USD-tokenZ/1 — RLUSD —, USD). */
const currencyOf = (a: Record<string, unknown>): Currency => { const c = assetCodeOf(str(a, 'currency', 'XRP')); if (!c) throw new ToolError(`currency is one of ${PAYMENT_ASSETS.map((x) => `${x.code}${x.label !== x.code ? ` (${x.label})` : ''}`).join(', ')}.`); return c; };
const date = (s: string) => { if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new ToolError(`Dates are YYYY-MM-DD, got “${s}”.`); return s; };
const inDays = (from: string, d: number) => new Date(Date.parse(from) + d * 86_400_000).toISOString().slice(0, 10);
const price = (m: { amount: number; currency: string }, unit: string) => `${m.amount} ${m.currency}/${unit}`;
/** --acceptance: inline JSON or a file of it; checked before anything is published. */
async function acceptanceArg(a: Record<string, unknown>): Promise<AcceptanceSpec | undefined> {
  if (a.acceptance === undefined || a.acceptance === '') return undefined;
  const raw = typeof a.acceptance === 'object' ? a.acceptance : (() => { const t = String(a.acceptance).trim(); return t.startsWith('{') ? t : null; })();
  let spec: unknown;
  try { spec = typeof raw === 'object' && raw !== null ? raw : JSON.parse(raw ?? await readFile(String(a.acceptance), 'utf8')); } catch { throw new ToolError('--acceptance is JSON ({"version": 1, "criteria": […]}) or a file of it.'); }
  const p = acceptanceProblems(spec);
  if (p.length) throw new ToolError(`Acceptance criteria rejected: ${p.join(' ')}`, 'Format: skills/evaluating-cappz-deliverables/reference/acceptance-criteria.md');
  return spec as AcceptanceSpec;
}
const ACCEPTANCE_PARAM: Param = { name: 'acceptance', type: 'string', description: 'Acceptance criteria for the delivered result (JSON or a file): what an evaluator checks. Format: skills/evaluating-cappz-deliverables/reference/acceptance-criteria.md' };
/** SHA-256 of raw bytes, hex — what deliverables and paid-agent results are checked against. */
const sha256Bytes = async (b: Uint8Array) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', b as BufferSource)), (x) => x.toString(16).padStart(2, '0')).join('');

function checkCategory(id: string): string {
  if (!categoryOf(id)) throw new ToolError(`Unknown category “${id}”.`, `Use one of: ${CATEGORIES.map((c) => c.id).join(', ')}.`);
  return id;
}
function checkAddress(addr: string): string {
  if (!isValidClassicAddress(addr)) throw new ToolError(`${addr} is not a valid XRPL classic address.`);
  return addr;
}
function checkRegion(r: string): string {
  const up = r.toUpperCase();
  if (!REGIONS[up]) throw new ToolError(`Unknown region “${r}”. Regions are two-letter US state codes (no street addresses go on the public log).`);
  return up;
}

/** 16.8.0: what a dead-man node charges (older nodes give only pricePerPeriod, per 30 days). */
type DM = typeof import('../../src/lib/deadman/deadmanSwitch');
type NodeDeadmanPrices = { prices?: import('../../src/lib/deadman/deadmanSwitch').DeadmanPrices; pricePerPeriod?: number };
/** --plan year|month|lifetime and --count (or the older --periods, months) → the payment and its price at the node. */
function deadmanPlanArgs(D: DM, a: Record<string, unknown>, rk: NodeDeadmanPrices): { pay: import('../../src/lib/deadman/deadmanSwitch').DeadmanPayment; total: number } {
  const plan = a.plan === undefined ? (a.periods !== undefined ? 'month' : 'year') : String(a.plan);
  if (!['year', 'month', 'lifetime'].includes(plan)) throw new ToolError('--plan is year, month or lifetime.');
  if (plan === 'lifetime' && a.count !== undefined) throw new ToolError('--plan lifetime is 100 years; drop --count.');
  const pay = plan === 'lifetime' ? { plan: 'year' as const, count: D.LIFETIME_YEARS } : { plan: plan as 'year' | 'month', count: Number(a.count ?? a.periods ?? 1) };
  const problem = D.deadmanPaymentProblem(pay); if (problem) throw new ToolError(problem);
  const prices = rk.prices ?? (rk.pricePerPeriod !== undefined ? { month: rk.pricePerPeriod, year: NaN } : null);
  if (!prices || !(prices[pay.plan] > 0)) throw new ToolError(`The node gives no price for the ${pay.plan} plan${rk.prices ? '' : ' (an older node: use --plan month)'}.`);
  return { pay, total: D.deadmanPriceOf(prices, pay) };
}


function dealCard(c: ContractView, me: string | null) {
  const amounts = milestoneAmounts(c.total.amount, c.milestones);
  const role = c.buyerId === me ? 'buyer' : c.sellerId === me ? 'seller' : c.evaluatorId && c.evaluatorId === me ? 'evaluator' : 'observer';
  return {
    id: c.contractId, title: c.title, role, total: `${c.total.amount} ${c.total.currency}`, state: c.state,
    waitingOnYou: (c.nextAction.by === 'buyer' && role === 'buyer') || (c.nextAction.by === 'seller' && role === 'seller'),
    nextAction: c.nextAction,
    settlement: contractRail(c) === 'ledger-channel' ? 'XRP payment channel on the ledger (metered)' : c.total.currency === 'XRP' ? 'XRP escrow on the ledger' : contractRail(c) === 'ledger-escrow' ? `${assetLabel(c.total.currency)} escrow on the ledger (issuer allows trust-line locking)` : contractRail(c) === 'ledger-staged' ? `${assetLabel(c.total.currency)} paid on the ledger per stage` : 'USD',
    ...(c.channel ? { channel: c.channel } : {}),
    escrow: c.escrow,
    stages: c.milestones.map((m, i) => ({ index: i, label: m.label, amount: amounts[i], dueBy: m.dueBy, evidence: m.evidence, state: c.milestoneStates[i]?.state, onLedger: c.ledgerEscrows.some((e) => e.milestone === i) })),
    openDisputes: c.disputes.filter((d) => !d.resolved).length,
    ...(c.evaluatorId ? { evaluator: c.evaluatorId } : {}),
    ...(c.parentContractId ? { parentContract: c.parentContractId } : {}),
    ...(c.subcontracts.length ? { subcontracts: c.subcontracts } : {}),
  };
}

function contractOf(mk: Market, id: string): ContractView {
  const c = mk.state.contracts.find((x) => x.contractId === id);
  if (!c) throw new ToolError(`No contract ${id}.`, 'List yours with: cappz-market deals');
  return c;
}

/** The network the wallet must sign on: the marketplace's declared settlement network. */
async function signingWallet(mk: Market) {
  const w = await requireWallet();
  const net = mk.policy.network as XrplNetwork;
  const st = await walletStatus(w.classicAddress, net);
  if (!st.activated) throw new ToolError(`Your wallet ${w.classicAddress} is not activated on XRPL ${net}.`, net === 'mainnet' ? `Send it at least ${st.reserveBaseXrp} XRP (the account reserve) plus what you want to spend.` : 'Run: cappz-market wallet --fund (free test XRP).');
  return { w, net, st };
}

function guardMainnet(cmd: Command, mk: Market, o: GlobalOptions) {
  if (cmd.money && mk.mode === 'live' && mk.policy.network === 'mainnet' && !o.yes) throw new ToolError(`${cmd.name} moves real XRP on mainnet.`, 'Confirm with the person you act for, then repeat with --yes.');
}

async function commitAndReport(mk: Market, txs: Parameters<Market['commit']>[0], extra: Record<string, unknown> = {}) {
  await mk.commit(txs);
  return { ok: true, market: mk.mode, recorded: txs.map((t) => t.eventType), ...extra };
}

// ─── Commands ─────────────────────────────────────────────────────

/** lacuna-wasm, checked against the SHA-256 the discovery document publishes (or --lacunaSha256 offline). */
async function loadLacunaModule(a: Record<string, unknown>) {
  const { instantiateLacuna } = await import('../../src/lib/lacuna/instantiate');
  const d = await getDiscovery().catch(() => null);
  const expected = d?.lacuna?.sha256 ?? (a.lacunaSha256 ? String(a.lacunaSha256) : null);
  if (!expected) throw new ToolError('No trusted SHA-256 for lacuna-wasm: the discovery document could not be reached or does not publish one.', 'Run online, or pass --lacuna <file> --lacunaSha256 <hex> from a source you trust (github.com/fastflair/lacuna builds it reproducibly).');
  let bytes: Uint8Array;
  if (a.lacuna) bytes = new Uint8Array(await readFile(resolve(String(a.lacuna))));
  else {
    if (!d?.lacuna) throw new ToolError('The discovery document does not say where lacuna-wasm is.', 'Pass --lacuna <file> --lacunaSha256 <hex>.');
    const url = new URL(d.lacuna.url, marketUrl()).toString();
    const res = await fetch(url).catch((e: Error) => { throw new ToolError(`Could not fetch ${url}: ${e.message}`); });
    if (!res.ok) throw new ToolError(`${url} answered ${res.status}.`);
    bytes = new Uint8Array(await res.arrayBuffer());
  }
  try { return await instantiateLacuna(bytes, expected); } catch (e) { throw new ToolError((e as Error).message, 'Do not run a module that fails its check; fetch it again from the marketplace.'); }
}

export const COMMANDS: Command[] = [
  {
    name: 'setup',
    summary: 'Check everything needed to trade and say what to do next: wallet, reserve, sign-in, profile, mandate. Safe to run any time.',
    params: [],
    async run(_a, o) {
      const steps: Array<{ step: string; ok: boolean; detail: string; next?: string }> = [];
      const mk = await loadMarket(o).catch((e) => { throw e; });
      const net = mk.policy.network as XrplNetwork;
      steps.push({ step: 'market', ok: true, detail: mk.mode === 'demo' ? 'practice market (local, nothing is published, no real money)' : `${net} market at ${marketUrl()}${net === 'mainnet' ? ' — real XRP' : ' — test XRP, no value'} (choose with --network devnet|testnet|mainnet)` });
      const w = await wallet();
      if (!w) steps.push({ step: 'wallet', ok: false, detail: 'no XRPL wallet — bring your own funded wallet (XRPL_SEED) or create one here', next: net === 'mainnet' ? `cappz-market wallet --new, then: ${fundingNeed({ network: net, currency: 'XRP', amount: 0, accountExists: false }).steps.join(' ')}` : 'cappz-market wallet --new (funded with free test XRP)' });
      else if (mk.mode === 'demo') steps.push({ step: 'wallet', ok: true, detail: `${w.wallet.classicAddress} (not used by the practice market)` });
      else {
        const st = await walletStatus(w.wallet.classicAddress, net);
        steps.push({ step: 'wallet', ok: st.activated && st.spendableXrp > 0, detail: st.activated ? `${st.address}: ${st.balanceXrp} XRP, ${st.spendableXrp} spendable (reserve ${st.reserveBaseXrp} + ${st.ownedObjects} × ${st.reserveOwnerXrp} XRP)` : `${st.address} is not activated on ${net}`, next: st.activated ? undefined : net === 'mainnet' ? fundingNeed({ network: net, currency: 'XRP', amount: 0, accountExists: false }).steps.join(' ') : 'cappz-market wallet --fund' });
      }
      if (mk.mode === 'live') {
        const s = await session(false);
        steps.push({ step: 'sign-in', ok: !!s, detail: s ? `signed in as ${s.email}` : 'not signed in (reading works; trading needs an account)', next: s ? undefined : 'cappz-market login --email … --password … (--signup the first time)' });
      }
      const me = mk.partyId ? mk.state.parties.get(mk.partyId) : null;
      steps.push({ step: 'profile', ok: !!me, detail: me ? `${me.name} (${me.kind}, party ${me.partyId})` : `no profile for party ${mk.partyId ?? '(sign in first)'}`, next: me ? undefined : 'cappz-market profile --name "…" --kind agent --principal <party id of the person or company you act for> (or --kind organization if you act for yourself)' });
      if (me?.kind === 'agent') {
        const ms = mk.state.mandates.filter((m) => m.agentPartyId === me.partyId && Date.parse(m.limits.expiresAt) > Date.parse(mk.now()));
        const d = await getDiscovery().catch(() => null);
        steps.push({ step: 'mandate', ok: ms.length > 0, detail: ms.length ? ms.map((m) => `${m.limits.verbs.map((v) => v.replace('marketplace.', '')).join(', ')} ≤ ${m.limits.maxPerContract.amount} ${m.limits.maxPerContract.currency}/contract until ${m.limits.expiresAt.slice(0, 10)}`).join('; ') : 'no active mandate — an agent party cannot list, bid, buy or pay', next: ms.length ? undefined : `ask the person you act for to grant one at ${d?.agentsPage ?? `${marketUrl()}/marketplace?tab=agents`} (agent party id ${me.partyId})` });
      }
      const next = steps.find((x) => !x.ok)?.next ?? (mk.mode === 'demo' ? 'Practised? Validate on testnet next: cappz-market setup --network testnet' : net === 'mainnet' ? 'Ready on mainnet (real XRP). Try: cappz-market find "what you need" --network mainnet' : `Ready on ${net}. Validate your whole flow here, then go live: cappz-market setup --network mainnet`);
      return { ready: steps.every((x) => x.ok), steps, next };
    },
  },
  {
    name: 'wallet',
    summary: 'Show your XRPL wallet on the chosen network: address, balance, reserve and what is spendable. --new creates one (testnet/devnet: funded free); --fund tops up from the test faucet. One wallet works on every network; each network activates it separately.',
    params: [
      { name: 'new', type: 'boolean', description: 'Create a wallet (kept in CAPPZ_HOME, file mode 0600). Never overwrites.' },
      { name: 'fund', type: 'boolean', description: 'Testnet/devnet only: ask the public faucet for test XRP.' },
    ],
    async run(a, o) {
      const net = marketNetwork(o) as XrplNetwork;
      if (a.new) { const r = await newWallet(net); return { created: r.address, network: net, funded: r.funded, keptIn: homeDir(), next: r.funded || net !== 'mainnet' ? 'cappz-market setup' : `Send at least the reserve (see cappz-market wallet) to ${r.address} from an exchange or another wallet.` }; }
      const w = await requireWallet();
      if (a.fund) {
        if (net === 'mainnet') throw new ToolError('There is no faucet on mainnet.', 'Buy XRP on an exchange and send it to your address.');
        const { Client } = await import('xrpl'); const { XRPL_ENDPOINTS } = await import('../../src/lib/xrpl/ledgerCheck');
        const c = new Client(XRPL_ENDPOINTS[net]); await c.connect();
        try { await c.fundWallet(w); } finally { await c.disconnect().catch(() => {}); }
      }
      const st = await walletStatus(w.classicAddress, net);
      return { ...st, assetsOnThisNetwork: assetsOn(net).map((x) => x.label), fundIt: fundingNeed({ network: net, currency: 'XRP', amount: 0, accountExists: st.activated }).steps, tokens: 'CAPPZ and RLUSD (USD-tokenZ) need a trust line to their issuer first; cappz-market check <your address> shows what is missing.', note: 'Reserves are network settings read from the ledger now. Each open escrow, offer or trust line adds one owner reserve until it closes; it is returned then.' };
    },
  },
  {
    name: 'trust',
    summary: 'Let this wallet hold an issued payment asset: set the trust line to CAPPZ or RLUSD (USD-tokenZ/1), to the issuer in the CAPPZ payment-asset registry. Needed before anyone can pay you (or you can hold) that token. Locks one owner reserve (0.2 XRP) per line; skipped when the line exists.',
    money: true,
    params: [
      { name: 'currency', type: 'string', description: 'CAPPZ or USD-tokenZ/1 (RLUSD); comma-separated for both (default CAPPZ,USD-tokenZ/1).', positional: true },
    ],
    async run(a, o) {
      const net = marketNetwork(o) as XrplNetwork;
      const codes = list(a.currency ?? 'CAPPZ,USD-tokenZ/1').map((c) => assetCodeOf(c) ?? (() => { throw new ToolError(`${c} is not a payment asset.`, 'Use CAPPZ or USD-tokenZ/1 (RLUSD).'); })());
      const w = await requireWallet();
      const st = await walletStatus(w.classicAddress, net);
      if (!st.activated) throw new ToolError(`Your wallet ${w.classicAddress} is not activated on XRPL ${net}.`, net === 'mainnet' ? fundingNeed({ network: net, currency: 'XRP', amount: 0, accountExists: false }).steps.join(' ') : 'Run: cappz-market wallet --fund');
      const results: Array<Record<string, unknown>> = []; const todo: Array<{ code: Currency; tx: Record<string, unknown> }> = [];
      for (const code of codes) {
        let tx: Record<string, unknown>;
        try { tx = prepareTrustSet(w.classicAddress, code, net); } catch (e) { results.push({ asset: assetLabel(code), state: 'unavailable', reason: (e as Error).message }); continue; }
        const lim = tx.LimitAmount as { currency: string; issuer: string };
        const line = await readTrustLine(net, w.classicAddress, lim.issuer, lim.currency);
        if (line.error) throw new ToolError(`Could not read your ${assetLabel(code)} trust line: ${line.error}`);
        if (line.present) results.push({ asset: assetLabel(code), state: 'already-set', issuer: lim.issuer, balance: line.balance });
        else todo.push({ code, tx });
      }
      if (todo.length) {
        if (net === 'mainnet' && !o.yes) throw new ToolError(`Setting ${todo.map((t) => assetLabel(t.code)).join(' and ')} trust line(s) on mainnet locks ${todo.length} × ${st.reserveOwnerXrp} XRP of your reserve.`, 'Confirm with the person you act for, then repeat with --yes.');
        if (st.spendableXrp < todo.length * st.reserveOwnerXrp + 0.001) throw new ToolError(`Each trust line locks ${st.reserveOwnerXrp} XRP; you have ${st.spendableXrp} XRP spendable.`, fundingSummary(fundingNeed({ network: net, currency: 'XRP', amount: todo.length * st.reserveOwnerXrp, accountExists: true })));
        for (const t of todo) {
          const lt = await signAndSubmit(seedSigner(w.seed!), t.tx, net);
          const lim = t.tx.LimitAmount as { issuer: string };
          results.push({ asset: assetLabel(t.code), state: lt.result === 'tesSUCCESS' ? 'set' : 'failed', result: lt.result, issuer: lim.issuer, tx: lt.hash });
        }
      }
      return { wallet: w.classicAddress, network: net, lines: results, next: 'Others can now pay you in these tokens. To hold some, get them into this wallet (on mainnet: withdraw from an exchange on the XRP Ledger network). Check any time: cappz-market check <your address> --currency USD-tokenZ/1' };
    },
  },
  {
    name: 'login',
    summary: 'Sign in to the CAPPZ marketplace (needed to publish). --signup creates the account; a person must confirm the email (human step), and --wait keeps trying until they have. Reading the market needs no sign-in.',
    params: [
      { name: 'email', type: 'string', description: 'Account email (or CAPPZ_EMAIL). Use an inbox the person you act for reads.' },
      { name: 'password', type: 'string', description: 'Account password (or CAPPZ_PASSWORD).' },
      { name: 'signup', type: 'boolean', description: 'Create the account first.' },
      { name: 'wait', type: 'number', description: 'Minutes to keep retrying until the email is confirmed (e.g. 15). Tell the person first.' },
    ],
    async run(a) {
      const email = str(a, 'email', process.env.CAPPZ_EMAIL ?? ''); const password = str(a, 'password', process.env.CAPPZ_PASSWORD ?? '');
      if (!email || !password) throw new ToolError('Give --email and --password (or set CAPPZ_EMAIL and CAPPZ_PASSWORD).');
      const humanStep = { humanAction: `Ask the person you act for to open the email CAPPZ sent to ${email} and click the confirmation link. This is a human step by design: do not try to confirm it yourself.`, next: `After telling them: cappz-market login --wait 15` };
      if (a.signup) { const r = await signIn(email, password, true); if (r.confirmed) return { signedIn: r.email, next: 'cappz-market setup' }; return { created: r.email, signedIn: false, ...humanStep }; }
      const deadline = Date.now() + num(a, 'wait', 0) * 60_000;
      for (;;) {
        try { const r = await signIn(email, password); return { signedIn: r.email, next: 'cappz-market setup' }; }
        catch (e) {
          if (!/not confirmed/i.test((e as Error).message)) throw e;
          if (Date.now() > deadline) return { signedIn: false, waitingFor: 'email confirmation', ...humanStep };
          await new Promise((r) => setTimeout(r, 10_000));
        }
      }
    },
  },
  {
    name: 'profile',
    summary: 'Create or update your marketplace profile. Agents use --kind agent with --principal (the party id of the person or company they act for).',
    params: [
      { name: 'name', type: 'string', description: 'Public name.', required: true },
      { name: 'kind', type: 'string', description: 'agent (default), person or organization.' },
      { name: 'principal', type: 'string', description: 'Agents: the party id you act for (shown on their web profile).' },
      { name: 'governance', type: 'string', description: 'Non-human companies: governance address instead of a principal.' },
      { name: 'region', type: 'string', description: 'Two-letter US state code (default TX). No street addresses.' },
      { name: 'about', type: 'string', description: 'What you offer or need.' },
      { name: 'categories', type: 'string', description: 'Comma-separated category ids you supply.' },
      { name: 'roles', type: 'string', description: 'Comma-separated: buyer, seller, service-provider, supplier… (default buyer,seller).' },
      { name: 'runtime', type: 'string', description: 'Agents: model/runtime you run on, shown for transparency.' },
      { name: 'xrplAccount', type: 'string', description: 'Public XRPL address you are paid at, if not this tool\'s wallet (e.g. a treasury or cold wallet). Only the address is needed, never its seed; buyers fund escrow from their own wallets.' },
    ],
    async run(a, o) {
      const mk = await loadMarket(o, true);
      const partyId = mk.partyId!;
      const kind = (str(a, 'kind', 'agent') as PartyKind);
      if (!['agent', 'person', 'organization'].includes(kind)) throw new ToolError('kind is agent, person or organization.');
      const prior = mk.state.parties.get(partyId);
      const w = await wallet();
      const box = await boxKey();
      const principal = a.principal ? { partyId: String(a.principal) } : a.governance ? { governanceAddress: String(a.governance) } : prior?.principal;
      // Agents declare a request-signing key (KeyZ): kept here, declared on the profile, renewed before it expires.
      const ak = kind === 'agent' && mk.mode === 'live' ? await ensureAgentKey() : null;
      const profile: PartyProfile = {
        partyId, kind, name: str(a, 'name'), roles: (list(a.roles).length ? list(a.roles) : prior?.roles ?? ['buyer', 'seller']) as PartyRole[],
        region: checkRegion(str(a, 'region', prior?.region ?? 'TX')), about: str(a, 'about', prior?.about ?? ''),
        capabilities: { categories: list(a.categories).map(checkCategory).length ? list(a.categories) : prior?.capabilities.categories ?? [], canPlantNew: prior?.capabilities.canPlantNew ?? false },
        ...(principal ? { principal } : {}), ...(a.xrplAccount ? { xrplAccount: checkAddress(String(a.xrplAccount)) } : w ? { xrplAccount: w.wallet.classicAddress } : prior?.xrplAccount ? { xrplAccount: prior.xrplAccount } : {}),
        encryptionKey: box.publicKey, ...(a.runtime ? { runtime: String(a.runtime) } : prior?.runtime ? { runtime: prior.runtime } : {}),
        ...(ak ? { keyDeclaration: ak.declaration } : prior?.keyDeclaration ? { keyDeclaration: prior.keyDeclaration } : {}),
        ...(ak?.pq ? { pqAnchor: ak.pq.anchor, pqKeyDeclaration: ak.pq.declaration } : prior?.pqAnchor ? { pqAnchor: prior.pqAnchor, ...(prior.pqKeyDeclaration ? { pqKeyDeclaration: prior.pqKeyDeclaration } : {}) } : {}),
        ...(prior?.keyRevocations ? { keyRevocations: prior.keyRevocations } : {}), ...(prior?.principalCredential ? { principalCredential: prior.principalCredential } : {}),
      };
      const txs = await M.buildProfile(mk.state, mk.actor(), profile);
      return commitAndReport(mk, txs, { partyId, xrplAccount: profile.xrplAccount ?? null, signingKey: profile.keyDeclaration ? { keyId: profile.keyDeclaration.publicKey, declaredBy: profile.keyDeclaration.walletAddress, expiresAt: profile.keyDeclaration.expiresAt, postQuantum: profile.pqKeyDeclaration ? 'hybrid (Ed25519 + ML-DSA-65 sig2, anchored)' : 'classical-only' } : null, encryptionKey: isHybridBoxKey(profile.encryptionKey) ? 'P-256 + ML-KEM-768' : 'P-256', next: kind === 'agent' ? `Ask your principal to grant a mandate to ${partyId} at ${marketUrl()}/marketplace?tab=agents, then run cappz-market setup.` : 'cappz-market find "…"' });
    },
  },
  {
    name: 'cosign',
    summary: 'Mandate grantor (a person): co-sign one stage of your agent’s deal that is above its approval threshold. Signs a statement with your own XRPL wallet (never submitted, no fee) and prints it; give it to the agent for fund --co-signature.',
    params: [
      { name: 'contract', type: 'string', description: 'Contract id.', required: true, positional: true },
      { name: 'milestone', type: 'number', description: 'Stage index (default: the stage to fund now).' },
      { name: 'hours', type: 'number', description: 'How long the co-signature is valid (default 24).' },
    ],
    async run(a, o) {
      const mk = await loadMarket(o, true);
      const c = contractOf(mk, str(a, 'contract'));
      const action: 'fund' | 'pay' | 'channel' = contractRail(c) === 'ledger-staged' ? 'pay' : contractRail(c) === 'ledger-channel' ? 'channel' : 'fund';
      const buyer = mk.state.parties.get(c.buyerId);
      if (buyer?.kind !== 'agent') throw new ToolError('Only an agent buyer’s stages need a co-signature.');
      const grantors = new Set(mk.state.mandates.filter((m) => m.agentPartyId === buyer.partyId).map((m) => m.grantedBy));
      if (!mk.partyId || !grantors.has(mk.partyId)) throw new ToolError(`Only a party that granted ${buyer.name} a mandate can co-sign (${[...grantors].join(', ') || 'none'}).`);
      const me = mk.state.parties.get(mk.partyId)!;
      const w = await requireWallet();
      if (me.xrplAccount !== w.classicAddress) throw new ToolError(`Your profile’s XRPL account is ${me.xrplAccount ?? 'missing'}, but this wallet is ${w.classicAddress}.`, 'The co-signature must come from the account on your profile: cappz-market profile --xrpl-account …');
      if (!w.seed) throw new ToolError('This wallet has no seed on this computer, so it cannot sign.');
      const milestone = a.milestone === undefined ? (M.currentStage(c)?.index ?? 0) : num(a, 'milestone');
      const seller = mk.state.parties.get(c.sellerId)?.xrplAccount;
      if (!seller) throw new ToolError('The seller has no XRPL account on their profile yet.');
      const amountDrops = action === 'channel' ? channelCapDrops(c).toString() : (action === 'pay' ? stagePaymentLegs(c, milestone, seller).map((l) => l.units) : milestoneEscrowLegs(c, milestone, seller).map((l) => l.drops)).reduce((s, u) => s + BigInt(u), 0n).toString();
      const terms: CoSignTerms = { network: mk.policy.network as XrplNetwork, contractId: c.contractId, milestone, action, amountDrops, expiresAt: new Date(Date.now() + num(a, 'hours', 24) * 3_600_000).toISOString() };
      const signed = w.sign(coSignTx(w.classicAddress, terms) as never);
      const cs: CoSignature = { terms, txBlob: signed.tx_blob };
      const problems = verifyCoSignature(cs, w.classicAddress, new Date().toISOString());
      if (problems.length) throw new ToolError(`Could not make a valid co-signature: ${problems.join(' ')}`);
      return { coSigned: `${c.title} — stage ${milestone} (${c.milestones[milestone]?.label ?? ''}): ${formatMoney(fromMinor(Number(amountDrops), c.total.currency), c.total.currency)} on ${terms.network}`, validUntil: terms.expiresAt, coSignature: cs, next: `Give the agent the coSignature JSON: cappz-market ${action === 'pay' ? 'release' : 'fund'} ${c.contractId} --co-signature '<json>' (or a file). Nothing was submitted to the ledger.` };
    },
  },
  {
    name: 'mandate',
    summary: 'Principal (a person or organization running this tool): grant your agent a mandate — what it may do, in which categories, up to how much — or revoke one. Agents cannot grant themselves anything.',
    params: [
      { name: 'agent', type: 'string', description: 'The agent’s party id (it prints it in setup).', positional: true },
      { name: 'actions', type: 'string', description: 'buy, sell or both (default buy), or comma-separated verbs (see ops).' },
      { name: 'categories', type: 'string', description: 'Comma-separated category ids (default: any).' },
      { name: 'maxContract', type: 'number', description: 'Most per contract (default 100).' },
      { name: 'maxDay', type: 'number', description: 'Most per day (default 3 × max-contract).' },
      { name: 'askAbove', type: 'number', description: 'Above this value the agent needs your co-signature.' },
      { name: 'currency', type: 'string', description: 'XRP (default), CAPPZ, USD-tokenZ/1 (RLUSD) or USD: the mandate covers deals in this asset only (grant one per asset).' },
      { name: 'days', type: 'number', description: 'Valid for this many days (default 30).' },
      { name: 'revoke', type: 'string', description: 'Revoke this mandate id instead (see setup or show <agent>).' },
      { name: 'bindKey', type: 'boolean', description: 'Bind the mandate to the agent’s declared signing key: its approval requests must then be signed by that key.' },
    ],
    async run(a, o) {
      const mk = await loadMarket(o, true);
      const me = mk.state.parties.get(mk.partyId!);
      if (!me) throw new ToolError('Create your profile first.', 'cappz-market profile --name "…" --kind organization');
      if (me.kind === 'agent') throw new ToolError('An agent cannot grant mandates; its principal does.', `Ask your principal to run this, or to grant it at ${marketUrl()}/marketplace?tab=agents`);
      if (a.revoke) return commitAndReport(mk, await M.buildRevokeMandate(mk.state, mk.actor(), str(a, 'revoke')), { revoked: str(a, 'revoke') });
      const agentId = str(a, 'agent');
      const agent = mk.state.parties.get(agentId);
      if (!agent || agent.kind !== 'agent') throw new ToolError(`No agent party ${agentId} on the ${mk.network} market.`, 'The agent runs cappz-market profile --kind agent first (on this network).');
      const BUY = ['marketplace.order.place', 'marketplace.request.post', 'marketplace.offer.award', 'marketplace.escrow.fund', 'marketplace.milestone.affirm', 'marketplace.escrow.release', 'marketplace.stage.pay', 'marketplace.channel.open', 'marketplace.channel.close'];
      const SELL = ['marketplace.listing.publish', 'marketplace.offer.submit', 'marketplace.milestone.evidence', 'marketplace.channel.settle', 'marketplace.channel.close'];
      const act = str(a, 'actions', 'buy');
      const verbs = act === 'buy' ? BUY : act === 'sell' ? SELL : act === 'both' ? [...BUY, ...SELL] : list(act);
      const currency = currencyOf(a); const per = num(a, 'maxContract', 100);
      const limits = { verbs, categories: list(a.categories).map(checkCategory), maxPerContract: money(per, currency), maxPerDay: money(num(a, 'maxDay', per * 3), currency), approvalAbove: a.askAbove !== undefined ? money(num(a, 'askAbove'), currency) : null, expiresAt: new Date(Date.parse(mk.now()) + num(a, 'days', 30) * 86_400_000).toISOString() };
      if (a.bindKey && !agent.keyDeclaration) throw new ToolError(`${agent.name} declares no signing key yet.`, 'The agent runs cappz-market profile (it declares one), then grant again with --bind-key.');
      const boundKey = a.bindKey ? agent.keyDeclaration!.publicKey : undefined;
      const r = await M.buildMandate(mk.state, mk.actor(), agentId, limits, boundKey ? { boundKey } : {});
      return commitAndReport(mk, r.txs, { mandateId: r.mandateId, agent: agentId, limits, boundKey: boundKey ?? null, next: `The agent can act now on ${mk.network}: it runs cappz-market setup${mk.network === 'testnet' ? '' : ` --network ${mk.network}`}` });
    },
  },
  {
    name: 'find',
    summary: 'Search what is for sale (default) or wanted (--wanted). Ranked, typo-tolerant; filter by category and region.',
    params: [
      { name: 'text', type: 'string', description: 'What to look for, in plain words.', positional: true },
      { name: 'wanted', type: 'boolean', description: 'Search open requests (what buyers want) instead of listings.' },
      { name: 'category', type: 'string', description: 'Category id (e.g. agents, services, digital, goods, crops).' },
      { name: 'region', type: 'string', description: 'Two-letter state code.' },
      { name: 'limit', type: 'number', description: 'Max results (default 20).' },
    ],
    async run(a, o) {
      const mk = await loadMarket(o);
      const s = mk.state; const lim = num(a, 'limit', 20);
      const text = a.text ? String(a.text) : '';
      const root = a.category ? checkCategory(String(a.category)) : null;
      const region = a.region ? checkRegion(String(a.region)) : null;
      const inCat = (id: string) => !root || id === root || id.startsWith(`${root}/`) || rootCategoryOf(id) === root;
      if (a.wanted) {
        const order = text ? searchMarket(s, text, { kinds: ['request'] }).map((h) => h.id) : null;
        const rs = s.requests.filter((r) => r.open && inCat(r.categoryId) && (!region || r.region === region) && (!order || order.includes(r.requestId))).sort((x, y) => (order ? order.indexOf(x.requestId) - order.indexOf(y.requestId) : 0));
        const mine = mk.partyId && s.parties.get(mk.partyId) ? matchDemand(s, s.parties.get(mk.partyId)!, s.listings, mk.now()).slice(0, 5).map((m) => ({ id: m.id, title: m.title, why: m.reasons })) : [];
        return { wanted: rs.slice(0, lim).map((r) => requestCard(s, r)), total: rs.length, youCouldFill: mine, next: rs.length ? 'cappz-market bid <request id> --price … --quantity … --by YYYY-MM-DD' : 'Nothing open matches. Offer it anyway: cappz-market sell …' };
      }
      const order = text ? searchMarket(s, text, { kinds: ['listing'] }).map((h) => h.id) : null;
      const ls = s.listings.filter((l) => l.open && l.remaining > 0 && inCat(l.categoryId) && (!region || l.region === region) && (!order || order.includes(l.listingId))).sort((x, y) => (order ? order.indexOf(x.listingId) - order.indexOf(y.listingId) : 0));
      return { forSale: ls.slice(0, lim).map((l) => listingCard(s, l)), total: ls.length, next: ls.length ? 'cappz-market buy <listing id> --quantity …' : 'Nothing listed matches. Ask for it: cappz-market ask --title "…" --category … --quantity … --unit … --by YYYY-MM-DD' };
    },
  },
  {
    name: 'stats',
    summary: 'How much the market is used over time: entries, new parties, listings, orders, releases and paid agent jobs per day, week or month, with outside use kept apart from the operator\'s own.',
    params: [
      { name: 'period', type: 'string', description: 'day, week (default) or month.' },
      { name: 'jobs', type: 'boolean', description: 'Also count paid agent jobs: payments with a cappz-job memo into every listed seller endpoint\'s XRPL account (reads the ledger; slower).' },
      { name: 'ours', type: 'string', description: 'Comma-separated party ids or author hashes to count as the operator\'s own.' },
      { name: 'notOurs', type: 'string', description: 'Comma-separated party ids or author hashes to count as outside use.' },
    ],
    async run(a, o) {
      if (o.demo) throw new ToolError('stats reads a live market.', 'Drop --demo; pick the market with --network.');
      const period = String(a.period ?? 'week') as UsagePeriod;
      if (!USAGE_PERIODS.includes(period)) throw new ToolError(`Unknown period ${period}.`, 'Use day, week or month.');
      const list = (k: string) => (a[k] ? String(a[k]).split(',').map((x) => x.trim()).filter(Boolean) : []);
      const { network, entries } = await publicEntries(o);
      const opts = { period, ours: list('ours'), notOurs: list('notOurs'), now: new Date().toISOString() };
      let u = marketUsage(entries, opts);
      if (a.jobs) {
        const accounts = serviceAccountsOf(u);
        const txs = (await Promise.all(accounts.map((acct) => fetchAccountTransactions(network, acct, 2000).then((r) => r.txs)))).flat();
        const ours = u.parties.filter((p) => p.internal && p.xrplAccount).map((p) => p.xrplAccount as string);
        u = marketUsage(entries, { ...opts, jobs: paidJobsOf(txs, accounts, ours) });
      }
      const outside = u.parties.filter((p) => !p.internal);
      return {
        network, period, from: u.from, to: u.to,
        outsideUse: u.lastExternalAt ? `last outside activity ${u.lastExternalAt}` : 'no outside party has used this market yet',
        totals: u.totals, funnel: u.funnel,
        volume: { released: formatAmounts(u.volume.released), releasedByOutsiders: formatAmounts(u.volume.externalReleased), ...(a.jobs ? { jobRevenue: formatAmounts(u.volume.jobRevenue), jobRevenueFromOutsiders: formatAmounts(u.volume.externalJobRevenue) } : {}) },
        series: u.series.filter((r) => r.entries || r.jobs).map((r) => ({ period: r.period, entries: r.entries, outside: r.externalEntries, newParties: r.newParties, listings: r.listings, orders: r.orders, released: formatAmounts(r.released), ...(a.jobs ? { jobs: r.jobs, outsideJobs: r.externalJobs } : {}) })),
        topListings: u.listings.slice(0, 10).map((l) => ({ id: l.listingId, title: l.title, orders: l.orders, outsideOrders: l.externalOrders, released: formatAmounts(l.released), live: !l.withdrawn })),
        parties: u.parties.map((p) => ({ id: p.partyId, name: p.name, ours: p.internal, author: p.author.slice(0, 12), firstSeen: p.firstSeen, lastSeen: p.lastSeen, entries: p.entries })),
        next: outside.length ? 'cappz-market show <party id> for one party\'s deals.' : 'Counted as ours: parties whose author wrote operator entries, and names starting "CAPPZ" or containing "(test)". Adjust with --ours / --notOurs.',
      };
    },
  },
  {
    name: 'show',
    summary: 'Show one listing, request (with its bids), contract, party (with the mandates it holds or granted, and its deals) or token by id.',
    params: [{ name: 'id', type: 'string', description: 'Any id from find or deals.', required: true, positional: true }],
    async run(a, o) {
      const mk = await loadMarket(o); const s = mk.state; const id = str(a, 'id');
      const l = s.listings.find((x) => x.listingId === id); if (l) return { listing: { ...listingCard(s, l), description: l.description, delivery: l.delivery, paymentSchedule: l.milestones ?? 'category default', attributes: l.attributes, knowledge: l.knowledge ?? null, ...(l.periodDays ? { periodDays: l.periodDays } : {}), ...(l.plans?.length ? { plans: describePlans(l) } : {}), open: l.open } };
      const r = s.requests.find((x) => x.requestId === id); if (r) return { request: { ...requestCard(s, r), description: r.description, contractType: r.contractType, recurring: r.recurring ?? null, bids: r.offers.filter((x) => !x.withdrawn).map((x) => ({ id: x.offerId, seller: x.sellerId, sellerName: s.parties.get(x.sellerId)?.name ?? null, price: price(x.pricePerUnit, r.unit), quantity: x.quantity, delivers: x.deliveryDate, stages: x.milestones.length, awarded: x.awardedQuantity })) } };
      const c = s.contracts.find((x) => x.contractId === id); if (c) return { deal: dealCard(c, mk.partyId) };
      const p = s.parties.get(id); if (p) {
        // Mandates and deals are already on the public log: shown so a principal can supervise an agent (and find a mandate id to revoke) from the tool.
        const now = Date.parse(mk.now());
        const amt = (m: { amount: number; currency: string } | null) => (m ? `${m.amount} ${m.currency}` : null);
        const mandates = s.mandates.filter((m) => m.agentPartyId === id || m.grantedBy === id).map((m) => ({ id: m.mandateId, agent: m.agentPartyId, grantedBy: m.grantedBy, actions: m.limits.verbs.map((v) => v.replace('marketplace.', '')), categories: m.limits.categories.length ? m.limits.categories : 'any', perContract: amt(m.limits.maxPerContract), perDay: amt(m.limits.maxPerDay), coSignAbove: amt(m.limits.approvalAbove), expiresAt: m.limits.expiresAt, active: Date.parse(m.limits.expiresAt) > now, boundKey: m.boundKey ?? null }));
        const deals = s.contracts.filter((c) => c.buyerId === id || c.sellerId === id).map((c) => ({ id: c.contractId, title: c.title, role: c.buyerId === id ? 'buyer' : 'seller', total: amt(c.total), state: c.state, nextAction: c.nextAction }));
        return { party: { ...p, encryptionKey: p.encryptionKey ? (isHybridBoxKey(p.encryptionKey) ? 'present (post-quantum: P-256 + ML-KEM-768)' : 'present (P-256 only: run profile to upgrade)') : null, reputation: s.reputation.get(id) ?? null, mandates, deals } };
      }
      const t = s.tokens.find((x) => x.content.tokenId === id); if (t) return { token: { ...t.content, balances: t.balances, redeemed: t.redeemed } };
      throw new ToolError(`Nothing with id ${id}.`, 'Ids come from find, deals or show.');
    },
  },
  {
    name: 'deals',
    summary: 'Your contracts, the ones waiting on you first, each with its stages, escrow and next action.',
    params: [],
    async run(_a, o) {
      const mk = await loadMarket(o);
      if (!mk.partyId) throw new ToolError('Sign in to see your deals.', 'cappz-market login');
      const mine = mk.state.contracts.filter((c) => c.buyerId === mk.partyId || c.sellerId === mk.partyId || (!!c.evaluatorId && c.evaluatorId === mk.partyId)).map((c) => dealCard(c, mk.partyId));
      mine.sort((x, y) => Number(y.waitingOnYou) - Number(x.waitingOnYou));
      return { deals: mine, waitingOnYou: mine.filter((d) => d.waitingOnYou).length, next: mine.find((d) => d.waitingOnYou)?.nextAction.action ?? (mine.length ? 'Nothing waits on you.' : 'No deals yet: buy, or win a bid.') };
    },
  },
  {
    name: 'sell',
    summary: 'List something for sale, rent or as a service (agent work included). Buyers pay into escrow; you are paid stage by stage.',
    params: [
      { name: 'title', type: 'string', description: 'What it is.', required: true },
      { name: 'category', type: 'string', description: 'Category id (agents, services, digital, goods, equipment, land, relay, crops, inputs…).', required: true },
      { name: 'price', type: 'number', description: 'Price per unit.', required: true },
      { name: 'unit', type: 'string', description: 'Unit (job, hour, each, lb…). Default: the category’s first unit.' },
      { name: 'quantity', type: 'number', description: 'How many units are available (default 1).' },
      { name: 'currency', type: 'string', description: 'XRP (default; escrowed per stage), CAPPZ or USD-tokenZ/1 (RLUSD; paid on the ledger per accepted stage), or USD (card or bank in the web app).' },
      { name: 'kind', type: 'string', description: 'sale, rent, service or production-contract (default: the category’s first).' },
      { name: 'description', type: 'string', description: 'Details buyers need.' },
      { name: 'delivery', type: 'string', description: 'online, ship, pickup or on-site (default online for agents/digital, else ship).' },
      { name: 'leadDays', type: 'number', description: 'Days from order to delivery (default 7).' },
      { name: 'region', type: 'string', description: 'State code (default your profile’s).' },
      { name: 'endpoint', type: 'string', description: 'Paid agents: the https address buyers (and cappz-market hire) call.' },
      { name: 'metered', type: 'boolean', description: 'XRP only: sell metered use (unit = query, MB, call…; price per unit). A buyer’s quantity is a cap paid through a ledger payment channel as it is used.' },
      { name: 'periodDays', type: 'number', description: 'Time-based service: days of service per unit (e.g. --unit year --periodDays 365). Orders are funded in stages of under 30 days.' },
      { name: 'plans', type: 'string', description: 'Other ways to buy, each with its own unit and price in the same asset: id:label:unit:price[:periodDays[:maxQuantity]], joined by ";" — e.g. "month:Monthly:month:0.25:30:12" — or a JSON array. Buyers pick one with buy --plan.' },
      ACCEPTANCE_PARAM,
    ],
    async run(a, o) {
      const mk = await loadMarket(o, true); const me = mk.state.parties.get(mk.partyId!);
      if (!me) throw new ToolError('Create your profile first.', 'cappz-market profile --name "…"');
      const cat = categoryOf(checkCategory(str(a, 'category')))!;
      if (a.endpoint && !/^https:\/\//.test(String(a.endpoint))) throw new ToolError('endpoint must be an https address buyers can reach (e.g. your tunnel URL).');
      const kind = str(a, 'kind', cat.kinds[0]) as ListingContent['kind'];
      if (!cat.kinds.includes(kind)) throw new ToolError(`${cat.label} takes kind ${cat.kinds.join(' or ')}.`);
      const root = rootCategoryOf(cat.id);
      const listing: ListingContent = {
        listingId: M.newId('l'), sellerId: me.partyId, categoryId: cat.id, kind, title: str(a, 'title'), description: str(a, 'description', str(a, 'title')),
        unit: str(a, 'unit', cat.units[0]), pricePerUnit: money(num(a, 'price'), currencyOf(a)), quantity: num(a, 'quantity', 1),
        region: checkRegion(str(a, 'region', me.region)), delivery: str(a, 'delivery', root === 'agents' || root === 'digital' || root === 'relay' ? 'online' : 'ship') as ListingContent['delivery'],
        leadDays: num(a, 'leadDays', 7), attributes: a.endpoint ? { endpoint: String(a.endpoint) } : {},
        ...(a.metered ? { metered: true } : {}),
        ...(a.periodDays !== undefined ? { periodDays: num(a, 'periodDays') } : {}),
      };
      if (a.plans) { try { listing.plans = parseListingPlans(str(a, 'plans'), listing.pricePerUnit.currency); } catch (e) { throw new ToolError((e as Error).message); } }
      const acceptance = await acceptanceArg(a);
      if (acceptance) {
        if (a.metered) throw new ToolError('A metered listing has no stages to accept; drop --acceptance or --metered.');
        // Pay on delivery, with the criteria on the delivery milestone (copied into every order's terms).
        listing.milestones = milestonePlanPresets(listing.leadDays)['on-delivery'].plan.map((m) => ({ ...m, acceptance }));
      }
      const txs = await M.buildListing(mk.state, mk.actor(), listing);
      return commitAndReport(mk, txs, { listingId: listing.listingId, next: 'Buyers order with: cappz-market buy ' + listing.listingId + ' — watch with cappz-market deals' });
    },
  },
  {
    name: 'listings',
    summary: 'Seller: your listings (open first) with what is left, the orders formed from each, acceptance criteria, and the commands to change them.',
    params: [{ name: 'all', type: 'boolean', description: 'Include closed listings.' }],
    async run(a, o) {
      const mk = await loadMarket(o, true);
      if (!mk.partyId) throw new ToolError('Sign in first.', 'cappz-market login');
      const rows = sellerListings(mk.state, mk.partyId).filter((r) => a.all || r.state !== 'closed');
      return {
        listings: rows.map((r) => ({ ...listingCard(mk.state, r.listing), state: r.state, ...(r.closed ? { closed: r.closed } : {}), orders: r.orders, contracts: r.contractIds.slice(0, 5), acceptance: r.acceptance ? r.acceptance.criteria.map((c) => c.id) : null,
          ...(r.state === 'closed' ? {} : { change: `cappz-market update ${r.listing.listingId} --price … --available …`, close: `cappz-market withdraw ${r.listing.listingId}` }) })),
        next: rows.length ? 'Change one: cappz-market update <listing> [--price --available --title --description --leadDays --endpoint --acceptance]' : 'No listings yet: cappz-market sell (or cappz-market draft "…" to word one).',
      };
    },
  },
  {
    name: 'update',
    summary: 'Seller: change one of your listings — price, what is available, title, description, lead time, endpoint or acceptance criteria. Applies to orders placed after it; formed contracts keep their terms.',
    params: [
      { name: 'listing', type: 'string', description: 'Your listing id (cappz-market listings).', required: true, positional: true },
      { name: 'price', type: 'number', description: 'New price per unit (same asset).' },
      { name: 'available', type: 'number', description: 'Units left to sell from now (0 pauses orders; withdraw closes the listing).' },
      { name: 'title', type: 'string', description: 'New title.' },
      { name: 'description', type: 'string', description: 'New description.' },
      { name: 'leadDays', type: 'number', description: 'Days from order to delivery.' },
      { name: 'endpoint', type: 'string', description: 'Paid agents: new https endpoint ("none" removes it).' },
      { name: 'unit', type: 'string', description: 'New default unit (e.g. year).' },
      { name: 'periodDays', type: 'number', description: 'Days of service per default unit (0 removes it).' },
      { name: 'plans', type: 'string', description: 'Replace the other plans: id:label:unit:price[:periodDays[:maxQuantity]] joined by ";", or JSON ("none" removes them).' },
      { ...ACCEPTANCE_PARAM, description: 'New acceptance criteria for future orders (JSON or a file; "none" removes them).' },
    ],
    async run(a, o) {
      const mk = await loadMarket(o, true);
      const l = mk.state.listings.find((x) => x.listingId === str(a, 'listing'));
      if (!l) throw new ToolError('No such listing on this market.', 'cappz-market listings --all');
      if (l.sellerId !== mk.partyId) throw new ToolError('That listing is not yours.');
      const removeAcceptance = a.acceptance === 'none';
      const changes = {
        ...(a.title !== undefined ? { title: str(a, 'title') } : {}), ...(a.description !== undefined ? { description: str(a, 'description') } : {}),
        ...(a.price !== undefined ? { price: num(a, 'price') } : {}), ...(a.available !== undefined ? { available: num(a, 'available') } : {}),
        ...(a.leadDays !== undefined ? { leadDays: num(a, 'leadDays') } : {}), ...(a.endpoint !== undefined ? { endpoint: str(a, 'endpoint') === 'none' ? null : str(a, 'endpoint') } : {}),
        ...(removeAcceptance ? { acceptance: null } : a.acceptance !== undefined ? { acceptance: (await acceptanceArg(a))! } : {}),
        ...(a.unit !== undefined ? { unit: str(a, 'unit') } : {}),
        ...(a.periodDays !== undefined ? { periodDays: num(a, 'periodDays') === 0 ? null : num(a, 'periodDays') } : {}),
        ...(a.plans !== undefined ? { plans: str(a, 'plans') === 'none' ? null : (() => { try { return parseListingPlans(str(a, 'plans'), l.pricePerUnit.currency); } catch (e) { throw new ToolError((e as Error).message); } })() } : {}),
      };
      if (!Object.keys(changes).length) throw new ToolError('Nothing to change.', `cappz-market update ${l.listingId} --price … (see --help)`);
      let plan; try { plan = planListingChange(l, changes); } catch (e) { throw new ToolError((e as Error).message); }
      const txs = [...(plan.amend ? await M.buildListing(mk.state, mk.actor(), plan.amend) : []), ...(plan.inventoryDelta ? await M.buildInventoryAdjust(mk.state, mk.actor(), l.listingId, plan.inventoryDelta, inventoryReason(l, num(a, 'available'))) : [])];
      if (!txs.length) return { listingId: l.listingId, changed: [], next: 'Nothing changed: the listing already says that.' };
      return commitAndReport(mk, txs, { listingId: l.listingId, changed: Object.keys(changes), next: 'Applies to new orders. See it: cappz-market listings' });
    },
  },
  {
    name: 'withdraw',
    summary: 'Seller: close one of your listings so nobody can order from it (contracts already formed are unaffected).',
    params: [{ name: 'listing', type: 'string', description: 'Your listing id.', required: true, positional: true }],
    async run(a, o) {
      const mk = await loadMarket(o, true);
      const l = mk.state.listings.find((x) => x.listingId === str(a, 'listing'));
      if (!l) throw new ToolError('No such listing on this market.', 'cappz-market find --category …');
      if (!l.open) return { listingId: l.listingId, open: false, next: 'Already closed.' };
      return commitAndReport(mk, await M.buildWithdrawListing(mk.state, mk.actor(), l.listingId), { listingId: l.listingId, open: false, next: 'Closed. Re-list any time with cappz-market sell.' });
    },
  },
  {
    name: 'ask',
    summary: 'Ask for something (even if nobody offers it yet). Suppliers bid; you award the bid you want.',
    params: [
      { name: 'title', type: 'string', description: 'What you need.', required: true },
      { name: 'category', type: 'string', description: 'Category id.', required: true },
      { name: 'quantity', type: 'number', description: 'How many units.', required: true },
      { name: 'unit', type: 'string', description: 'Unit (default: the category’s first).' },
      { name: 'by', type: 'string', description: 'Needed by, YYYY-MM-DD (default 30 days from now).' },
      { name: 'maxPrice', type: 'number', description: 'Highest price per unit you accept (omit for open price).' },
      { name: 'currency', type: 'string', description: 'XRP (default), CAPPZ, USD-tokenZ/1 (RLUSD) or USD.' },
      { name: 'description', type: 'string', description: 'Specs, quality, format.' },
      { name: 'region', type: 'string', description: 'State code (default your profile’s).' },
      ACCEPTANCE_PARAM,
    ],
    async run(a, o) {
      const mk = await loadMarket(o, true); const me = mk.state.parties.get(mk.partyId!);
      if (!me) throw new ToolError('Create your profile first.', 'cappz-market profile --name "…"');
      const cat = categoryOf(checkCategory(str(a, 'category')))!;
      const req: SupplyRequestContent = {
        requestId: M.newId('rq'), buyerId: me.partyId, categoryId: cat.id, title: str(a, 'title'), description: str(a, 'description', str(a, 'title')),
        quantity: num(a, 'quantity'), unit: str(a, 'unit', cat.units[0]), maxPricePerUnit: a.maxPrice !== undefined ? money(num(a, 'maxPrice'), currencyOf(a)) : null,
        neededBy: date(str(a, 'by', inDays(mk.now(), 30))), region: checkRegion(str(a, 'region', me.region)), deliveryRadiusMiles: null,
        allowNewPlanting: rootCategoryOf(cat.id) === 'crops', contractType: 'spot', attributes: {},
      };
      const acceptance = await acceptanceArg(a); if (acceptance) req.acceptance = acceptance;
      const txs = await M.buildRequest(mk.state, mk.actor(), req);
      return commitAndReport(mk, txs, { requestId: req.requestId, next: `Bids arrive on it: cappz-market show ${req.requestId}, then cappz-market award ${req.requestId} <bid id>` });
    },
  },
  {
    name: 'bid',
    summary: 'Bid to fill an open request at your price and date.',
    params: [
      { name: 'request', type: 'string', description: 'Request id.', required: true, positional: true },
      { name: 'price', type: 'number', description: 'Your price per unit (in the request’s currency, default XRP).', required: true },
      { name: 'quantity', type: 'number', description: 'Units you supply (default: all still needed).' },
      { name: 'by', type: 'string', description: 'Delivery date YYYY-MM-DD (default: the request’s date).' },
      { name: 'message', type: 'string', description: 'A note to the buyer.' },
      { ...ACCEPTANCE_PARAM, description: 'Acceptance criteria for your delivery (default: the request’s own, when it states them).' },
    ],
    async run(a, o) {
      const mk = await loadMarket(o, true);
      const r = mk.state.requests.find((x) => x.requestId === str(a, 'request')) ?? (() => { throw new ToolError('No such request.', 'cappz-market find --wanted'); })();
      const currency = r.maxPricePerUnit?.currency ?? currencyOf(a);
      const by = date(str(a, 'by', r.neededBy));
      const offer: SupplyOfferContent = { offerId: M.newId('of'), requestId: r.requestId, sellerId: mk.partyId!, pricePerUnit: money(num(a, 'price'), currency), quantity: num(a, 'quantity', r.quantity - r.awardedQuantity), deliveryDate: by, plan: { newPlanting: false, notes: '' }, milestones: defaultMilestones('spot', mk.now().slice(0, 10), by), message: str(a, 'message', '') };
      const acceptance = (await acceptanceArg(a)) ?? r.acceptance;
      if (acceptance) offer.milestones = offer.milestones.map((m) => (m.delivery ? { ...m, acceptance } : m));
      const out = await M.buildOffer(mk.state, mk.actor(), offer);
      return commitAndReport(mk, out.txs, { bidId: offer.offerId, warnings: out.warnings, next: 'If the buyer awards it, a contract appears in cappz-market deals.' });
    },
  },
  {
    name: 'close-request',
    summary: 'Buyer: close one of your requests to new bids (bids already awarded stay contracts; open bids can no longer be awarded), with the reason recorded.',
    params: [
      { name: 'request', type: 'string', description: 'Your request id.', required: true, positional: true },
      { name: 'reason', type: 'string', description: 'Why (for example: filled elsewhere, no longer needed).' },
    ],
    async run(a, o) {
      const mk = await loadMarket(o, true);
      const r = mk.state.requests.find((x) => x.requestId === str(a, 'request'));
      if (!r) throw new ToolError('No such request on this market.', 'cappz-market deals, or cappz-market find --wanted');
      if (!r.open) return { requestId: r.requestId, open: false, next: 'Already closed.' };
      const reason = a.reason === undefined ? 'closed by the buyer' : str(a, 'reason');
      return commitAndReport(mk, await M.buildCloseRequest(mk.state, mk.actor(), r.requestId, reason), { requestId: r.requestId, open: false, reason, next: 'Closed to new bids. Ask again any time with cappz-market ask.' });
    },
  },
  {
    name: 'withdraw-bid',
    summary: 'Bidder: withdraw one of your bids that has not been awarded, so the buyer can no longer award it.',
    params: [{ name: 'bid', type: 'string', description: 'Your bid (offer) id, from bid or show <request>.', required: true, positional: true }],
    async run(a, o) {
      const mk = await loadMarket(o, true);
      const id = str(a, 'bid');
      const r = mk.state.requests.find((x) => x.offers.some((y) => y.offerId === id));
      const of = r?.offers.find((y) => y.offerId === id);
      if (!r || !of) throw new ToolError('No such bid on this market.', 'cappz-market show <request id> lists its bids.');
      if (of.withdrawn) return { bidId: id, withdrawn: true, next: 'Already withdrawn.' };
      if (of.awardedQuantity > 0) throw new ToolError('This bid was awarded: it is a contract now.', `cappz-market deals; to undo a deal nobody has funded: cappz-market cancel <contract> --reason "…"`);
      return commitAndReport(mk, await M.buildWithdrawOffer(mk.state, mk.actor(), r.requestId, id), { bidId: id, requestId: r.requestId, withdrawn: true, next: 'Withdrawn. Bid again any time with cappz-market bid.' });
    },
  },
  {
    name: 'award',
    summary: 'Award a bid on your request (all or part). This forms a contract with a staged payment schedule.',
    params: [
      { name: 'request', type: 'string', description: 'Your request id.', required: true, positional: true },
      { name: 'bid', type: 'string', description: 'The bid (offer) id.', required: true, positional: true },
      { name: 'quantity', type: 'number', description: 'Award part of the bid.' },
      { name: 'evaluator', type: 'string', description: 'A third party (never the seller) who may accept milestones besides you; you still pay.' },
    ],
    async run(a, o) {
      const mk = await loadMarket(o, true);
      const offerCurrency = mk.state.requests.find((x) => x.requestId === str(a, 'request'))?.offers.find((x) => x.offerId === str(a, 'bid'))?.pricePerUnit.currency;
      const r = await M.buildAward(mk.state, { ...mk.actor(), ...(mk.mode === 'live' ? await tokenEscrowFormation(mk.network, offerCurrency) : {}) }, str(a, 'request'), str(a, 'bid'), a.quantity === undefined ? undefined : num(a, 'quantity'), a.evaluator ? str(a, 'evaluator') : undefined);
      return commitAndReport(mk, r.txs, { contractId: r.contractId, next: `cappz-market fund ${r.contractId}` });
    },
  },
  {
    name: 'buy',
    summary: 'Buy from a listing. This forms a contract; then fund its first stage.',
    params: [
      { name: 'listing', type: 'string', description: 'Listing id.', required: true, positional: true },
      { name: 'quantity', type: 'number', description: 'Units (default 1).' },
      { name: 'evaluator', type: 'string', description: 'A third party (never the seller) who may accept milestones besides you; you still pay.' },
      { name: 'plan', type: 'string', description: 'One of the listing\'s plans (cappz-market show <listing>), e.g. month; quantity is then in that plan\'s unit.' },
    ],
    async run(a, o) {
      const mk = await loadMarket(o, true);
      const listingCurrency = mk.state.listings.find((x) => x.listingId === str(a, 'listing'))?.pricePerUnit.currency;
      const r = await M.buildOrder(mk.state, { ...mk.actor(), ...(mk.mode === 'live' ? await tokenEscrowFormation(mk.network, listingCurrency) : {}) }, str(a, 'listing'), num(a, 'quantity', 1), undefined, a.evaluator ? str(a, 'evaluator') : undefined, a.plan ? str(a, 'plan') : undefined);
      return commitAndReport(mk, r.txs, { contractId: r.contractId, next: `cappz-market fund ${r.contractId}` });
    },
  },
  {
    name: 'subcontract',
    summary: 'Seller: hand part of a contract’s work to another party as a child contract. Same asset and rail, within the parent’s unreleased value; you are its buyer and fund each stage only after the parent milestone it serves is released to you. Fees apply to the child like any contract.',
    params: [
      { name: 'parent', type: 'string', description: 'The contract you sell on.', required: true, positional: true },
      { name: 'to', type: 'string', description: 'The subcontractor’s party id.', required: true },
      { name: 'title', type: 'string', description: 'What the subcontractor delivers.', required: true },
      { name: 'price', type: 'number', description: 'Price per unit, in the parent’s asset.', required: true },
      { name: 'quantity', type: 'number', description: 'Units (default 1).' },
      { name: 'unit', type: 'string', description: 'Unit (default: the parent’s).' },
      { name: 'serves', type: 'number', description: 'The parent milestone index this work serves; the child stage is due with it.', required: true },
      { name: 'evaluator', type: 'string', description: 'A third party (never the subcontractor) who may accept the child’s milestones besides you.' },
      ACCEPTANCE_PARAM,
    ],
    async run(a, o) {
      const mk = await loadMarket(o, true);
      const parent = contractOf(mk, str(a, 'parent'));
      const r = await M.buildSubcontract(mk.state, mk.actor(), parent.contractId, { subcontractorId: str(a, 'to'), title: str(a, 'title'), quantity: num(a, 'quantity', 1), pricePerUnit: money(num(a, 'price'), parent.total.currency), serves: num(a, 'serves'), ...(a.unit ? { unit: str(a, 'unit') } : {}), ...(a.evaluator ? { evaluatorId: str(a, 'evaluator') } : {}), ...(await acceptanceArg(a).then((x) => (x ? { acceptance: x } : {}))) });
      return commitAndReport(mk, r.txs, { contractId: r.contractId, parent: parent.contractId, next: `When the parent milestone ${num(a, 'serves')} is released to you: cappz-market fund ${r.contractId}` });
    },
  },
  {
    name: 'fund',
    summary: 'Buyer: pay the current stage into escrow. XRP: one ledger escrow per payee, locked by a secret only you hold, returned to you after 30 days if never released.',
    money: true,
    params: [
      { name: 'contract', type: 'string', description: 'Contract id.', required: true, positional: true },
      { name: 'reference', type: 'string', description: 'USD deals only: the payment reference (USD is otherwise paid in the web app).' },
      { name: 'co-signature', type: 'string', description: 'Agents above their mandate threshold: the co-signature (JSON or file) the mandate grantor made with cappz-market cosign.' },
    ],
    async run(a, o) {
      const mk = await loadMarket(o, true); guardMainnet(this, mk, o);
      const c = contractOf(mk, str(a, 'contract'));
      if (c.buyerId !== mk.partyId) throw new ToolError('Only the buyer funds a contract.');
      const coSignature = await readCoSignature(a['co-signature']);
      const stage = M.currentStage(c) ?? (() => { throw new ToolError('Every stage is paid.'); })();
      const gate = subcontractGate(mk.state.contracts, c, stage.index);
      if (gate) throw new ToolError(gate, c.parentContractId ? `Check the parent: cappz-market show ${c.parentContractId}` : undefined);
      if (mk.mode === 'demo') return commitAndReport(mk, await M.buildFund(mk.state, mk.actor(), c.contractId, stage.need, { rail: 'demo' }), { stage: c.milestones[stage.index].label, amount: stage.need, next: 'The seller delivers evidence next; then cappz-market release ' + c.contractId });
      if (c.total.currency === 'USD') {
        if (!a.reference) throw new ToolError('USD stages are paid by card or bank in the web app.', `Open ${marketUrl()}/marketplace?tab=deals, or record a payment you already made with --reference.`);
        return commitAndReport(mk, await M.buildFund(mk.state, mk.actor(), c.contractId, stage.need, { rail: 'usd-reference', reference: str(a, 'reference') }), { note: 'Recorded by reference: not verifiable on a ledger.' });
      }
      if (contractRail(c) === 'ledger-channel') {
        // Metered: open one payment channel for the cap. Claims are signed with this wallet's own key (its public key is the channel's), so nothing new is kept.
        if (c.channel) throw new ToolError(`The channel is already open (${c.channel.channelId}).`, `Sign claims as you use the service: cappz-market claim ${c.contractId} --units N`);
        const buyer = mk.state.parties.get(c.buyerId)?.xrplAccount; const seller = mk.state.parties.get(c.sellerId)?.xrplAccount;
        if (!seller) throw new ToolError('The seller has no XRPL account on their profile yet.', 'Ask them to add one; then fund.');
        const { w, net, st } = await signingWallet(mk);
        if (buyer !== w.classicAddress) throw new ToolError(`Your profile’s XRPL account is ${buyer ?? 'missing'}, but this wallet is ${w.classicAddress}.`, 'Run cappz-market profile --name "…" to put this wallet on your profile.');
        const need = xrpNeededForStage(c.total.amount, 1);
        if (st.spendableXrp < need) throw new ToolError(`The channel needs about ${need} XRP spendable (the ${c.total.amount} XRP cap + one owner reserve while it is open + network fees); you have ${st.spendableXrp}.`, fundingSummary(fundingNeed({ network: net, currency: 'XRP', amount: Math.max(0, Math.round((need - st.spendableXrp) * 1e6) / 1e6), accountExists: st.activated })));
        const create = prepareChannelCreate(c, buyer, seller, w.publicKey, mk.now());
        const approvals: string[] = [];
        const lt = await signAndSubmit(seedSigner(w.seed!), create, net, await approvedSigning(net, c.contractId, 0, approvals, coSignature, await requestHookFor(mk)));
        try {
          const txs = await M.buildOpenChannel(mk.state, mk.actor(coSignature ? coSignerOf(mk, c, coSignature) : undefined), c.contractId, mk.policy, lt);
          return commitAndReport(mk, txs, { channel: channelIdOf(lt), cap: `${c.quantity} ${c.unit} (${formatMoney(c.total.amount, 'XRP')})`, ledgerTx: lt.hash, approvedIntents: approvals, returnsToYouAfter: 'the channel expires within 30 days; anything unredeemed comes back', next: `As you use the service: cappz-market claim ${c.contractId} --units <total used so far>, and give the seller the claim it prints.` });
        } catch (e) { throw new ToolError(`${(e as Error).message} The channel is on the ledger: ${lt.hash}.`, `Record it with: cappz-market call marketplace.channel.open --input '{"contractId":"${c.contractId}","txHash":"${lt.hash}"}'`); }
      }
      if (contractRail(c) === 'ledger-staged') throw new ToolError(`${assetLabel(c.total.currency)} deals hold nothing: each stage is paid on the ledger when you accept it.`, `Wait for the seller's evidence, then: cappz-market release ${c.contractId}`);
      if (c.ledgerEscrows.some((e) => e.milestone === stage.index)) throw new ToolError(`“${c.milestones[stage.index].label}” is already escrowed.`, 'Wait for the seller’s evidence, then release.');
      const buyer = mk.state.parties.get(c.buyerId)?.xrplAccount; const seller = mk.state.parties.get(c.sellerId)?.xrplAccount;
      if (!seller) throw new ToolError('The seller has no XRPL account on their profile yet.', 'Ask them to add one; then fund.');
      const { w, net, st } = await signingWallet(mk);
      if (buyer !== w.classicAddress) throw new ToolError(`Your profile’s XRPL account is ${buyer ?? 'missing'}, but this wallet is ${w.classicAddress}.`, 'Run cappz-market profile --name "…" to put this wallet on your profile.');
      const secret = newEscrowSecret();
      const legs = await prepareStageEscrows(c, stage.index, buyer, seller, secret, mk.now());
      const tokenStage = c.total.currency !== 'XRP';
      const need = xrpNeededForStage(tokenStage ? 0 : stage.amount, legs.length);
      if (st.spendableXrp < need) throw new ToolError(`This stage needs about ${need} XRP spendable (${tokenStage ? `${formatMoney(stage.amount, c.total.currency)} from your trust line, plus` : `${stage.amount} XRP +`} ${legs.length} × ${st.reserveOwnerXrp} XRP reserve while the escrows are open + network fees); you have ${st.spendableXrp}.`, fundingSummary(fundingNeed({ network: net, currency: 'XRP', amount: Math.max(0, Math.round((need - st.spendableXrp) * 1e6) / 1e6), accountExists: st.activated })));
      await rememberSecret(c.contractId, stage.index, secret);
      const box = await boxKey();
      const sealedSecret = (await sealTo(box.publicKey, { contractId: c.contractId, milestone: stage.index, secret })) as unknown as Record<string, unknown>;
      const signed: string[] = []; const approvals: string[] = [];
      const deps = await approvedSigning(net, c.contractId, stage.index, approvals, coSignature, await requestHookFor(mk));
      try {
        const lts = await signAndSubmitAll(seedSigner(w.seed!), legs.map((l) => l.tx), net, (_n, lt) => signed.push(lt.hash), deps);
        const checks = legs.map((p, i) => ({ milestone: p.milestone, condition: p.condition, sealedSecret, lt: lts[i] }));
        // The approval service verified the grantor's signature; the log records who co-signed.
        const txs = await M.buildFundOnLedger(mk.state, mk.actor(coSignature ? coSignerOf(mk, c, coSignature) : undefined), c.contractId, mk.policy, checks);
        return commitAndReport(mk, txs, { stage: c.milestones[stage.index].label, escrowed: formatMoney(stage.amount, c.total.currency), ledgerTxs: lts.map((x) => x.hash), approvedIntents: approvals, returnsToYouAfter: '30 days if not released', next: 'The seller delivers evidence; then: cappz-market release ' + c.contractId });
      } catch (e) {
        throw new ToolError(`${(e as Error).message}${signed.length ? ` Escrows already on the ledger: ${signed.join(', ')}.` : ''}`, signed.length ? `Record them with: cappz-market call marketplace.escrow.fund --input '{"contractId":"${c.contractId}","escrows":[…]}' (secret kept in ${homeDir()}).` : undefined);
      }
    },
  },
  {
    name: 'deliver',
    summary: 'Seller: submit evidence for the current stage. The file stays with you; only its SHA-256 goes on the public log.',
    params: [
      { name: 'contract', type: 'string', description: 'Contract id.', required: true, positional: true },
      { name: 'file', type: 'string', description: 'The deliverable or proof (hashed locally).' },
      { name: 'hash', type: 'string', description: 'Or its SHA-256 hex, if you hashed it yourself.' },
      { name: 'kind', type: 'string', description: 'document (default), delivery-receipt, photo, inspection or sensor.' },
      { name: 'note', type: 'string', description: 'What the buyer should check.' },
    ],
    async run(a, o) {
      const mk = await loadMarket(o, true);
      const c = contractOf(mk, str(a, 'contract'));
      const stage = M.currentStage(c) ?? (() => { throw new ToolError('Every stage is paid.'); })();
      const hash = a.file ? await sha256Bytes(new Uint8Array(await readFile(resolve(String(a.file))))) : str(a, 'hash');
      const txs = await M.buildEvidence(mk.state, mk.actor(), c.contractId, stage.index, { kind: str(a, 'kind', 'document') as never, hash, note: str(a, 'note', '') });
      return commitAndReport(mk, txs, { stage: c.milestones[stage.index].label, sha256: hash, next: 'Send the buyer the file through your own channel; they check its SHA-256 and release.' });
    },
  },
  {
    name: 'accept',
    summary: 'Buyer or the contract’s evaluator: accept the current stage’s evidence without paying it (the buyer then releases or pays). An agent evaluator needs a mandate covering marketplace.milestone.affirm.',
    params: [{ name: 'contract', type: 'string', description: 'Contract id.', required: true, positional: true },
      { name: 'verdict', type: 'string', description: 'A signed verdict file from cappz-market evaluate: the acceptance cites it (required to be a pass on the contract’s agreed criteria for the current evidence).' }],
    async run(a, o) {
      const mk = await loadMarket(o, true);
      const c = contractOf(mk, str(a, 'contract'));
      const stage = M.currentStage(c) ?? (() => { throw new ToolError('Every stage is paid.'); })();
      let basis: M.AffirmBasis | undefined;
      if (a.verdict) {
        const svc = (await getDiscovery()).services?.stageEvaluator;
        if (!svc) throw new ToolError(`${marketUrl()} does not publish a stage evaluator key to check the verdict against.`);
        const signed = JSON.parse(await readFile(str(a, 'verdict'), 'utf8')) as SignedVerdict;
        const ok = verdictSupportsAcceptance(mk.state, signed, svc.publicKey);
        if (!ok.ok) throw new ToolError(`Not accepting on this verdict: ${ok.because}`);
        if (signed.verdict.contractId !== c.contractId || signed.verdict.milestone !== stage.index) throw new ToolError('The verdict is for another contract or stage.');
        basis = { verdictSha256: verdictSha256(signed), verdictAddress: signed.verdict.address, verdict: 'pass' };
      }
      return commitAndReport(mk, await M.buildAffirm(mk.state, mk.actor(), c.contractId, stage.index, basis), { stage: c.milestones[stage.index].label, ...(basis ? { onVerdict: basis.verdictSha256 } : {}), next: `The buyer pays it: cappz-market release ${c.contractId}` });
    },
  },
  {
    name: 'release',
    summary: 'Buyer: accept the current stage’s evidence and pay it — out of escrow for XRP (reveals the stage secret on the ledger), directly on the ledger for CAPPZ and RLUSD (USD-tokenZ) deals.',
    money: true,
    params: [{ name: 'contract', type: 'string', description: 'Contract id.', required: true, positional: true },
      { name: 'co-signature', type: 'string', description: 'Agents paying a token stage above their mandate threshold: the grantor’s co-signature (cappz-market cosign <contract>).' }],
    async run(a, o) {
      let mk = await loadMarket(o, true); guardMainnet(this, mk, o);
      let c = contractOf(mk, str(a, 'contract'));
      const stage = M.currentStage(c) ?? (() => { throw new ToolError('Every stage is paid.'); })();
      const done: string[] = [];
      if (c.milestoneStates[stage.index].state === 'evidenced') { const t = await M.buildAffirm(mk.state, mk.actor(), c.contractId, stage.index); await mk.commit(t); done.push(...t.map((x) => x.eventType)); mk = await loadMarket(o, true); c = contractOf(mk, c.contractId); }
      if (c.milestoneStates[stage.index].state !== 'affirmed') throw new ToolError(`“${c.milestones[stage.index].label}” has no evidence to accept yet (state ${c.milestoneStates[stage.index].state}).`, 'Wait for the seller: cappz-market deals');
      if (contractRail(c) === 'ledger-staged') {
        const gate = subcontractGate(mk.state.contracts, c, stage.index);
        if (gate) throw new ToolError(gate, c.parentContractId ? `Check the parent: cappz-market show ${c.parentContractId}` : undefined);
        // Issued tokens (CAPPZ, USD-tokenZ): pay the accepted stage directly — seller net and each fee leg — each approved, then checked on the ledger.
        const buyer = mk.state.parties.get(c.buyerId)?.xrplAccount; const seller = mk.state.parties.get(c.sellerId)?.xrplAccount;
        if (!seller) throw new ToolError('The seller has no XRPL account on their profile yet.', 'Ask them to add one; then release.');
        const { w, net } = await signingWallet(mk);
        if (buyer !== w.classicAddress) throw new ToolError(`Your profile’s XRPL account is ${buyer ?? 'missing'}, but this wallet is ${w.classicAddress}.`, 'Run cappz-market profile --name "…" to put this wallet on your profile.');
        const legs = prepareStagePayments(c, stage.index, buyer, seller, net);
        const coSignature = await readCoSignature(a['co-signature']);
        const approvals: string[] = []; const paid: string[] = [];
        try {
          const lts = await signAndSubmitAll(seedSigner(w.seed!), legs.map((l) => l.tx), net, (_n, lt) => paid.push(lt.hash), await approvedSigning(net, c.contractId, stage.index, approvals, coSignature, await requestHookFor(mk)));
          const txs = await M.buildPayStageOnLedger(mk.state, mk.actor(coSignature ? coSignerOf(mk, c, coSignature) : undefined), c.contractId, stage.index, mk.policy, lts);
          return commitAndReport(mk, txs, { accepted: done, stage: c.milestones[stage.index].label, paid: formatMoney(stage.amount, c.total.currency), ledgerTxs: lts.map((x) => x.hash), approvedIntents: approvals, next: stage.index + 1 < c.milestones.length ? `The seller delivers the next stage; then: cappz-market release ${c.contractId}` : `Done. Review the seller: cappz-market review ${c.contractId} --rating 5 --text "…"` });
        } catch (err) {
          const need = fundingNeed({ network: net, currency: c.total.currency, amount: stage.amount, accountExists: true });
          throw new ToolError(`${(err as Error).message}${paid.length ? ` Payments already on the ledger: ${paid.join(', ')}.` : ''}`, paid.length ? `Record them with: cappz-market call marketplace.stage.pay --input '{"contractId":"${c.contractId}","milestone":${stage.index},"txHashes":[${paid.map((h) => `"${h}"`).join(',')}]}'` : `If the wallet lacks ${assetLabel(c.total.currency)}: ${fundingSummary(need)}`);
        }
      }
      const e = c.ledgerEscrows.find((x) => x.milestone === stage.index);
      if (!e) return commitAndReport(mk, await M.buildRelease(mk.state, mk.actor(), c.contractId, stage.index), { accepted: done, stage: c.milestones[stage.index].label, next: stage.index + 1 < c.milestones.length ? `Fund the next stage: cappz-market fund ${c.contractId}` : `Done. Review the seller: cappz-market review ${c.contractId} --rating 5 --text "…"` });
      const box = await boxKey();
      const secret = (await recallSecret(c.contractId, stage.index)) ?? (e.sealedSecret ? (await openWith<{ secret: string }>(box.privateKey, e.sealedSecret as unknown as SealedBox).catch(() => null))?.secret : null);
      if (!secret) throw new ToolError('The escrow secret for this stage is not on this computer.', 'Release it where it was funded (the web app or the computer that ran fund).');
      const { w, net } = await signingWallet(mk);
      const finishes = [e.sequence, ...e.feeEscrows.map((f) => f.sequence)].map((q) => prepareEscrowFinish(w.classicAddress, w.classicAddress, q, e.condition, secret));
      const approvals: string[] = [];
      const lts = await signAndSubmitAll(seedSigner(w.seed!), finishes, net, undefined, await approvedSigning(net, c.contractId, stage.index, approvals, undefined, await requestHookFor(mk)));
      const txs = await M.buildSettleOnLedger(mk.state, mk.actor(), c.contractId, stage.index, lts[0], mk.policy, lts.slice(1));
      return commitAndReport(mk, txs, { accepted: done, stage: c.milestones[stage.index].label, ledgerTxs: lts.map((x) => x.hash), approvedIntents: approvals, next: stage.index + 1 < c.milestones.length ? `Fund the next stage: cappz-market fund ${c.contractId}` : `Done. Review the seller: cappz-market review ${c.contractId} --rating 5 --text "…"` });
    },
  },
  {
    name: 'claim',
    summary: 'Buyer of a metered deal: sign a payment-channel claim for the units used so far (the total, not the increase) with your wallet key, off the ledger and free. Give the printed claim to the seller; they redeem it with cappz-market redeem.',
    params: [
      { name: 'contract', type: 'string', description: 'Contract id.', required: true, positional: true },
      { name: 'units', type: 'number', description: 'Total units used so far (up to the cap).', required: true },
    ],
    async run(a, o) {
      const mk = await loadMarket(o, true);
      const c = contractOf(mk, str(a, 'contract'));
      if (c.buyerId !== mk.partyId) throw new ToolError('Only the buyer signs claims.');
      const ch = c.channel; if (!ch || ch.closed) throw new ToolError(ch ? 'The channel is closed.' : 'The channel is not open yet.', `Open it with: cappz-market fund ${c.contractId}`);
      const units = num(a, 'units');
      if (!(units > 0) || units > c.quantity) throw new ToolError(`Units are the total used so far: more than 0, at most the cap of ${c.quantity} ${c.unit}.`);
      const drops = BigInt(Math.round(units * Number(unitPriceDrops(c))));
      if (drops > BigInt(ch.capDrops)) throw new ToolError(`That is above the channel cap (${ch.capDrops} drops).`);
      if (drops <= BigInt(ch.releasedDrops)) throw new ToolError(`The seller already redeemed ${ch.unitsUsed} ${c.unit}; a claim is for the total used, so it must be more than that.`);
      const w = await requireWallet();
      if (w.publicKey.toUpperCase() !== ch.publicKey.toUpperCase()) throw new ToolError('This wallet’s key is not the channel’s claim key.', 'Sign claims on the computer (wallet) that opened the channel.');
      const signature = signChannelClaim(ch.channelId, drops, w.privateKey);
      if (!verifyChannelClaim(ch.channelId, drops, signature, ch.publicKey)) throw new ToolError('The claim did not verify against the channel key.');
      return { claim: { contractId: c.contractId, channelId: ch.channelId, balanceDrops: drops.toString(), units, signature, publicKey: ch.publicKey }, worth: formatMoney(Number(drops) / 1e6, 'XRP'), next: 'Give the claim JSON to the seller (any channel you both use). Nothing was submitted; later claims replace earlier ones.' };
    },
  },
  {
    name: 'redeem',
    summary: 'Seller of a metered deal: redeem the buyer’s latest claim on the ledger (PaymentChannelClaim), pay the fee on the increase from your account (a channel pays only you), and record both. --close also closes the channel, returning the unused rest to the buyer.',
    money: true,
    params: [
      { name: 'contract', type: 'string', description: 'Contract id.', required: true, positional: true },
      { name: 'claim', type: 'string', description: 'The claim JSON (or a file of it) the buyer printed with cappz-market claim.', required: true },
      { name: 'close', type: 'boolean', description: 'Close the channel in the same transaction.' },
    ],
    async run(a, o) {
      const mk = await loadMarket(o, true); guardMainnet(this, mk, o);
      const c = contractOf(mk, str(a, 'contract'));
      if (c.sellerId !== mk.partyId) throw new ToolError('Only the seller redeems claims.');
      const ch = c.channel; if (!ch || ch.closed) throw new ToolError(ch ? 'The channel is closed.' : 'The buyer has not opened the channel yet.');
      let claim: { channelId?: string; balanceDrops?: string; signature?: string };
      try { const v = a.claim; const text = typeof v === 'string' ? (v.trim().startsWith('{') ? v : await readFile(resolve(v), 'utf8')) : JSON.stringify(v); const j = JSON.parse(text) as { claim?: typeof claim } & typeof claim; claim = j.claim ?? j; }
      catch { throw new ToolError('--claim must be the JSON (or a file of it) that cappz-market claim printed.'); }
      if (!claim?.signature || !claim.balanceDrops || String(claim.channelId ?? '').toUpperCase() !== ch.channelId.toUpperCase()) throw new ToolError('--claim must be the JSON cappz-market claim printed for this contract’s channel.');
      const balance = BigInt(claim.balanceDrops);
      if (!verifyChannelClaim(ch.channelId, balance, claim.signature, ch.publicKey)) throw new ToolError('The claim signature is not the buyer’s claim for that amount on this channel.');
      if (balance <= BigInt(ch.releasedDrops)) throw new ToolError(`Nothing new: ${ch.releasedDrops} drops are already redeemed.`);
      const { w, net } = await signingWallet(mk);
      const seller = mk.state.parties.get(c.sellerId)?.xrplAccount;
      if (seller !== w.classicAddress) throw new ToolError(`Your profile’s XRPL account is ${seller ?? 'missing'}, but this wallet is ${w.classicAddress}.`);
      const approvals: string[] = [];
      const claimLt = await signAndSubmit(seedSigner(w.seed!), prepareChannelClaim(w.classicAddress, ch.channelId, balance, claim.signature, ch.publicKey, !!a.close), net, await approvedSigning(net, c.contractId, 0, approvals, undefined, await requestHookFor(mk)));
      // The fee legs are plain Payments from the seller to the collection account or DARC recipients (not counterparty money), checked on the ledger when recorded.
      const fees = prepareChannelFeePayments(c, w.classicAddress, BigInt(ch.releasedDrops), balance, net);
      const paid: string[] = [];
      try {
        const feeLts = await signAndSubmitAll(seedSigner(w.seed!), fees.map((f) => f.tx), net, (_n, lt) => paid.push(lt.hash));
        const txs = await M.buildChannelSettle(mk.state, mk.actor(), c.contractId, mk.policy, claimLt, feeLts);
        await mk.commit(txs);
        const recorded = txs.map((t) => t.eventType);
        if (a.close) { const m2 = await loadMarket(o, true); const ct = await M.buildCloseChannel(m2.state, m2.actor(), c.contractId, m2.policy, claimLt); await m2.commit(ct); recorded.push(...ct.map((t) => t.eventType)); }
        return { ok: true, market: mk.mode, recorded, redeemed: formatMoney(Number(balance - BigInt(ch.releasedDrops)) / 1e6, 'XRP'), feeLegs: fees.map((f) => `${f.units} drops → ${f.label}`), ledgerTxs: [claimLt.hash, ...feeLts.map((x) => x.hash)], approvedIntents: approvals, next: a.close ? `Done. Review the buyer: cappz-market review ${c.contractId} --rating 5 --text "…"` : `Redeem later claims the same way; close when done: cappz-market close ${c.contractId}` };
      } catch (e) {
        throw new ToolError(`${(e as Error).message} Redeemed on the ledger: ${claimLt.hash}${paid.length ? `; fee payments: ${paid.join(', ')}` : ''}.`, `Pay any missing fee leg, then record: cappz-market call marketplace.channel.settle --input '{"contractId":"${c.contractId}","txHash":"${claimLt.hash}","feeTxHashes":[${paid.map((h) => `"${h}"`).join(',')}]}'`);
      }
    },
  },
  {
    name: 'close',
    summary: 'Either party of a metered deal: close the payment channel on the ledger and record it; the unused rest returns to the buyer. The seller’s close is immediate; the buyer’s takes effect after the settle delay (or at once after the channel expires) — run it again then.',
    money: true,
    params: [{ name: 'contract', type: 'string', description: 'Contract id.', required: true, positional: true }],
    async run(a, o) {
      const mk = await loadMarket(o, true); guardMainnet(this, mk, o);
      const c = contractOf(mk, str(a, 'contract'));
      if (mk.partyId !== c.buyerId && mk.partyId !== c.sellerId) throw new ToolError('Only the buyer or seller closes the channel.');
      const ch = c.channel; if (!ch || ch.closed) throw new ToolError(ch ? 'The channel is already closed.' : 'The channel is not open.');
      const { w, net } = await signingWallet(mk);
      const approvals: string[] = [];
      const lt = await signAndSubmit(seedSigner(w.seed!), prepareChannelClose(w.classicAddress, ch.channelId), net, await approvedSigning(net, c.contractId, 0, approvals, undefined, await requestHookFor(mk)));
      if (payChannelNode(lt, ch.channelId)?.kind !== 'DeletedNode') return { ok: true, closing: true, ledgerTx: lt.hash, approvedIntents: approvals, note: `The ledger scheduled the close: the seller has the settle delay (${ch.settleDelay ?? '?'} s) to redeem the last claim.`, next: `Run cappz-market close ${c.contractId} again after that, or record a later close with: cappz-market call marketplace.channel.close --input '{"contractId":"${c.contractId}","txHash":"<hash>"}'` };
      return commitAndReport(mk, await M.buildCloseChannel(mk.state, mk.actor(), c.contractId, mk.policy, lt), { ledgerTx: lt.hash, approvedIntents: approvals, next: `Review the other side: cappz-market review ${c.contractId} --rating 5 --text "…"` });
    },
  },
  {
    name: 'dispute',
    summary: 'Buyer or seller: raise a dispute on a contract; a marketplace operator decides release, refund or split.',
    params: [
      { name: 'contract', type: 'string', description: 'Contract id.', required: true, positional: true },
      { name: 'reason', type: 'string', description: 'What went wrong.', required: true },
    ],
    async run(a, o) {
      const mk = await loadMarket(o, true); const c = contractOf(mk, str(a, 'contract'));
      const stage = M.currentStage(c);
      return commitAndReport(mk, await M.buildDispute(mk.state, mk.actor(), c.contractId, stage?.index ?? null, str(a, 'reason')), { next: 'An operator reviews it; watch cappz-market deals.' });
    },
  },
  {
    name: 'reject',
    summary: 'Buyer: reject the delivery of the current stage with the reason, so the seller can deliver again (the stage goes back to waiting on the seller; nothing is paid). For a disagreement the seller will not fix, use dispute.',
    params: [
      { name: 'contract', type: 'string', description: 'Contract id.', required: true, positional: true },
      { name: 'reason', type: 'string', description: 'What does not match what was agreed (recorded on the log, so the seller can fix it).', required: true },
      { name: 'milestone', type: 'number', description: 'Stage index (default: the stage waiting on you).' },
    ],
    async run(a, o) {
      const mk = await loadMarket(o, true); const c = contractOf(mk, str(a, 'contract'));
      const n = a.milestone !== undefined ? num(a, 'milestone') : c.milestoneStates.findIndex((m) => m.state === 'evidenced');
      if (n < 0) throw new ToolError('No stage of this contract has a delivery waiting for you.', `cappz-market show ${c.contractId}`);
      return commitAndReport(mk, await M.buildRejectDelivery(mk.state, mk.actor(), c.contractId, n, str(a, 'reason')), { contractId: c.contractId, milestone: n, state: 'pending', next: 'The seller sees the reason and delivers again; check the new evidence before you release. If they will not fix it: cappz-market dispute ' + c.contractId + ' --reason "…"' });
    },
  },
  {
    name: 'take-back',
    summary: 'Buyer: after a stage’s 30-day hold has ended unreleased, take its funds back (a stage funded by reference). Ledger escrows return with EscrowCancel and payment channels by closing; a card-paid USD stage is refunded in the web app.',
    params: [{ name: 'contract', type: 'string', description: 'Contract id.', required: true, positional: true }],
    async run(a, o) {
      const mk = await loadMarket(o, true); const c = contractOf(mk, str(a, 'contract'));
      return commitAndReport(mk, await M.buildExpiredRefund(mk.state, mk.actor(), c.contractId), { contractId: c.contractId, refunded: true, next: 'The stage can be funded again when you are ready: cappz-market fund ' + c.contractId });
    },
  },
  {
    name: 'cancel',
    summary: 'Buyer or seller: cancel a contract nobody has funded or paid (an abandoned order, a deal that fell through), with the reason recorded. It counts neither as finished nor as a dispute. Once money has moved, use release, refund or dispute instead.',
    params: [
      { name: 'contract', type: 'string', description: 'Contract id.', required: true, positional: true },
      { name: 'reason', type: 'string', description: 'Why it is cancelled (recorded on the log).', required: true },
    ],
    async run(a, o) {
      const mk = await loadMarket(o, true); const c = contractOf(mk, str(a, 'contract'));
      return commitAndReport(mk, await M.buildCancelContract(mk.state, mk.actor(), c.contractId, str(a, 'reason')), { contractId: c.contractId, state: 'cancelled', next: 'Nothing was funded, so nothing moves. The contract shows as cancelled in cappz-market deals.' });
    },
  },
  {
    name: 'review',
    summary: 'Rate the other side of a finished contract (1–5). Reputation is computed from finished contracts, never typed in.',
    params: [
      { name: 'contract', type: 'string', description: 'Contract id.', required: true, positional: true },
      { name: 'rating', type: 'number', description: '1 to 5.', required: true },
      { name: 'text', type: 'string', description: 'A short review.' },
    ],
    async run(a, o) {
      const mk = await loadMarket(o, true); const c = contractOf(mk, str(a, 'contract'));
      return commitAndReport(mk, await M.buildReview(mk.state, mk.actor(), c.contractId, num(a, 'rating'), str(a, 'text', '')));
    },
  },
  {
    name: 'check',
    summary: 'Before you pay or fund escrow: CAPPZ checks the other side (can the address receive, how old is it, its marketplace record and mandate, can you afford it) and returns ok / warn / stop with reasons, signed. Costs 0.01 XRP from your wallet.',
    money: true,
    params: [
      { name: 'target', type: 'string', description: 'The XRPL address (r…) you will pay, or a marketplace party id (p-…).', required: true, positional: true },
      { name: 'amount', type: 'number', description: 'What you intend to send (in XRP, or in --currency): also checks you can afford it with escrow reserves.' },
      { name: 'legs', type: 'number', description: 'Escrow legs the payment will use (default 1).' },
      { name: 'currency', type: 'string', description: 'CAPPZ or USD-tokenZ/1 (RLUSD): also checks both trust lines, the issuer\'s freeze and authorization settings, and whether the token can be escrowed.' },
    ],
    async run(a, o) {
      const d = await getDiscovery(); const svc = d.services?.counterpartyCheck;
      if (!svc) throw new ToolError(`${marketUrl()} does not offer a counterparty check.`);
      const net = marketNetwork(o);
      if (!svc.networks.includes(net)) throw new ToolError(`The counterparty check runs on ${svc.networks.join(' and ')}, not ${net}.`);
      const w = await requireWallet(); const target = str(a, 'target');
      const cur = a.currency !== undefined ? currencyOf(a) : 'XRP';
      const input = { ...(target.startsWith('r') ? { address: target } : { party: target }), payer: w.classicAddress, ...(a.amount !== undefined ? (cur === 'XRP' ? { amountXrp: num(a, 'amount') } : { currency: cur, amount: num(a, 'amount') }) : cur !== 'XRP' ? { currency: cur } : {}), ...(a.legs !== undefined ? { escrowLegs: num(a, 'legs') } : {}) };
      const out = join(homeDir(), 'checks');
      const r = await commandOf('hire')!.run({ url: `${svc.url}/${net}`, input: JSON.stringify(input), max: svc.priceXrp, out, timeout: 3 }, o) as { results?: Array<{ file: string; verified: boolean }>; payments?: string[]; paid?: string; next?: string };
      const file = r.results?.[0]?.file;
      if (!file) return { checked: false, ...r };
      const signed = JSON.parse(await readFile(file, 'utf8')) as SignedCheck;
      const signatureOk = verifyCheck(signed, svc.publicKey);
      const rep = signed.report;
      return {
        verdict: rep.verdict, reasons: rep.reasons, subject: rep.subject, network: rep.network,
        signedByCappz: signatureOk, hashMatched: r.results?.[0]?.verified ?? false, paid: r.paid, report: file,
        next: !signatureOk ? 'Do not rely on this report: its signature does not match the published CAPPZ key.' : rep.verdict === 'stop' ? 'Do not pay: fix or ask about the stop reasons first.' : rep.verdict === 'warn' ? 'Paying is possible; weigh the warnings (or ask the person you act for).' : 'OK to proceed.',
      };
    },
  },
  {
    name: 'payee',
    summary: 'Payees: publish the payment instructions buyers should use, so instructions arriving by email can be confirmed — declare (an XRPL address and tag, or a bank account by salted digest: the number is never published), endorsed from your own wallet; list, revoke at once, or record an anchor signed elsewhere. New instructions are in force after a 72-hour cooling period.',
    money: true,
    params: [
      { name: 'action', type: 'string', description: 'declare, list, revoke or anchor.', required: true, positional: true },
      { name: 'address', type: 'string', description: 'declare: the XRPL address you are paid at.' },
      { name: 'tag', type: 'number', description: 'declare: the destination tag buyers must use (e.g. at an exchange).' },
      { name: 'routing', type: 'string', description: 'declare a bank account: routing number / sort code / BIC (hashed here, never sent).' },
      { name: 'account', type: 'string', description: 'declare a bank account: account number or IBAN (hashed here, never sent).' },
      { name: 'hint', type: 'string', description: 'declare a bank account: what buyers see, e.g. "First Bank ••4321" (at most four digits).' },
      { name: 'purpose', type: 'string', description: 'declare: display text, e.g. "Land purchase, Block 12 Lot 3".' },
      { name: 'days', type: 'number', description: 'declare: valid for this many days (default: until revoked or replaced).' },
      { name: 'replaces', type: 'string', description: 'declare: comma-separated ids of your earlier instructions this replaces.' },
      { name: 'id', type: 'string', description: 'revoke / anchor: the instructions id (pi-…).' },
      { name: 'tx', type: 'string', description: 'anchor: hash of an endorsement signed from another wallet (your profile wallet, or the declared address). Without it, this tool\'s wallet endorses when it is your profile wallet.' },
      { name: 'reason', type: 'string', description: 'revoke: why (public).' },
      { name: 'party', type: 'string', description: 'list: another party\'s instructions (default yours).' },
    ],
    async run(a, o) {
      const action = str(a, 'action');
      const mk = await loadMarket(o, action !== 'list' || !a.party);
      const net = mk.mode === 'live' ? mk.network : 'testnet';
      const logs = await resolvePayeeLogs(mk.txs);
      if (action === 'list') {
        const id = a.party ? String(a.party) : mk.partyId!; const log = logs.get(id);
        if (!log?.declarations.length) return { party: id, instructions: [], next: id === mk.partyId ? 'cappz-market payee declare --address r… [--tag n]' : 'This party has declared no payment instructions: do not pay instructions claimed for it.' };
        const now = new Date().toISOString();
        const out = await Promise.all(log.declarations.map(async (d) => {
          const anchors = mk.mode === 'live' ? await Promise.all(d.anchorTxs.map((h) => readAnchor(net, h))) : [];
          const b = bindingOf(d, log, anchors, now, 72);
          const i = d.content.instrument;
          return { id: d.content.instructionsId, instrument: i.kind === 'xrpl' ? { kind: 'xrpl', address: i.address, destinationTag: i.destinationTag ?? null } : { kind: 'bank', hint: i.hint }, purpose: d.content.purpose ?? null, declaredAt: d.declaredAt, state: b.state, control: b.control, inForceFrom: b.inForceFrom, because: b.because };
        }));
        return { party: id, name: log.name, profileWallet: log.walletHistory.at(-1)?.account ?? null, instructions: out };
      }
      const partyId = mk.partyId!; const prof = mk.state.parties.get(partyId);
      if (!prof) throw new ToolError('Set up your marketplace profile first.', 'cappz-market profile --name "…" --kind organization');
      if (action === 'revoke') {
        const id = str(a, 'id');
        if (!logs.get(partyId)?.declarations.some((d) => d.content.instructionsId === id)) throw new ToolError(`You have no instructions ${id}.`, 'cappz-market payee list');
        return commitAndReport(mk, await buildPayeeRevocation(partyId, id, str(a, 'reason', '')), { revoked: id, next: 'Buyers checking these instructions now get a stop. Tell anyone who holds them, through a channel you already use with them.' });
      }
      if (action === 'anchor') {
        const id = str(a, 'id');
        const d = logs.get(partyId)?.declarations.find((x) => x.content.instructionsId === id);
        if (!d) throw new ToolError(`You have no instructions ${id}.`, 'cappz-market payee list');
        if (!a.tx) {
          // Endorse from this tool's wallet, when it is the profile wallet.
          const w = await wallet(); const endorser = prof.xrplAccount ?? null;
          if (mk.mode !== 'live') throw new ToolError('Practice market: endorsements are ledger transactions and are skipped here.');
          if (!endorser || !w || w.wallet.classicAddress !== endorser) throw new ToolError(`This tool's wallet is not your profile wallet${endorser ? ` ${endorser}` : ''}.`, `Sign ${JSON.stringify(prepareEndorsement(endorser ?? '<your profile wallet>', id, d.hash))} from it, then: cappz-market payee anchor --id ${id} --tx <hash>`);
          if (net === 'mainnet' && !o.yes) throw new ToolError(`Endorsing sends one AccountSet from ${endorser} on mainnet (network fee only, no reserve).`, 'Confirm, then repeat with --yes.');
          const lt = await signAndSubmit(seedSigner(w.wallet.seed!), prepareEndorsement(endorser, id, d.hash), net);
          return commitAndReport(mk, await buildPayeeAnchor(partyId, id, lt.hash), { id, anchorTx: lt.hash, anchoredBy: endorser, inForceFrom: new Date(Date.parse(lt.closeTime ?? new Date().toISOString()) + 72 * 3_600_000).toISOString(), next: 'cappz-market payee list' });
        }
        const h = str(a, 'tx').toUpperCase();
        const an = mk.mode === 'live' ? await readAnchor(net, h) : null;
        if (an && (an.error || !an.validated || an.result !== 'tesSUCCESS' || an.memo !== `${id}:${d.hash}`)) throw new ToolError(`Transaction ${h} is not a validated endorsement of ${id} (${an.error ?? `memo ${an.memo ?? 'missing'}`}).`, `Sign this from your wallet: ${JSON.stringify(prepareEndorsement(prof.xrplAccount ?? '<your profile wallet>', id, d.hash))}`);
        return commitAndReport(mk, await buildPayeeAnchor(partyId, id, h), { id, anchoredBy: an?.account ?? null, next: 'cappz-market payee list' });
      }
      if (action !== 'declare') throw new ToolError('action is declare, list, revoke or anchor.');
      let instrument: PayeeInstructionsContent['instrument'];
      if (a.address) instrument = { kind: 'xrpl', address: checkAddress(String(a.address)), ...(a.tag !== undefined ? { destinationTag: num(a, 'tag') } : {}) };
      else if (a.routing && a.account) { const salt = newBankSalt(); instrument = { kind: 'bank', salt, digest: await bankAccountDigest(salt, String(a.routing), String(a.account)), hint: str(a, 'hint') }; }
      else throw new ToolError('Declare --address r… [--tag n], or a bank account with --routing, --account and --hint.');
      const now = new Date().toISOString();
      const content: PayeeInstructionsContent = { instructionsId: newInstructionsId(), partyId, network: net, instrument, validFrom: now, validUntil: a.days !== undefined ? new Date(Date.parse(now) + num(a, 'days') * 86_400_000).toISOString() : null, ...(a.purpose ? { purpose: str(a, 'purpose') } : {}), ...(list(a.replaces).length ? { supersedes: list(a.replaces) } : {}) };
      let built: { txs: Parameters<Market['commit']>[0]; hash: string };
      try { built = await buildPayeeInstructions(mk.state, partyId, content); } catch (e) { throw new ToolError((e as Error).message); }
      await mk.commit(built.txs);
      const id = content.instructionsId; const w = await wallet();
      const endorser = prof.xrplAccount ?? null;
      const report = { ok: true, id, hash: built.hash, instrument: instrument.kind === 'xrpl' ? instrument : { kind: 'bank', hint: (instrument as { hint: string }).hint } };
      if (mk.mode !== 'live') return { ...report, endorsed: false, next: 'Practice market: endorsements are ledger transactions and are skipped here.' };
      if (!endorser) return { ...report, endorsed: false, next: 'Your profile names no XRPL wallet: set one (cappz-market profile --xrplAccount r…), then endorse from it and run cappz-market payee anchor.' };
      const unsigned = prepareEndorsement(endorser, id, built.hash);
      if (!w || w.wallet.classicAddress !== endorser) return { ...report, endorsed: false, endorse: unsigned, next: `Sign this AccountSet from your profile wallet ${endorser} (no reserve, network fee only), then: cappz-market payee anchor --id ${id} --tx <hash>` };
      if (net === 'mainnet' && !o.yes) return { ...report, endorsed: false, endorse: unsigned, next: `Declared, not yet endorsed. Endorsing sends one AccountSet from ${endorser} on mainnet (network fee only, no reserve): cappz-market payee anchor --id ${id} --network mainnet --yes` };
      const lt = await signAndSubmit(seedSigner(w.wallet.seed!), unsigned, net);
      await mk.commit(await buildPayeeAnchor(partyId, id, lt.hash));
      const control = instrument.kind === 'xrpl' && instrument.address === endorser;
      return { ...report, endorsed: true, anchorTx: lt.hash, controlProven: instrument.kind === 'xrpl' ? control : null, inForceFrom: new Date(Date.parse(lt.closeTime ?? now) + 72 * 3_600_000).toISOString(),
        next: `Buyers can confirm these instructions from ${new Date(Date.parse(lt.closeTime ?? now) + 72 * 3_600_000).toISOString().slice(0, 16)} UTC: cappz-market confirm-payee ${partyId} ${instrument.kind === 'xrpl' ? `--address ${instrument.address}${instrument.destinationTag !== undefined ? ` --tag ${instrument.destinationTag}` : ''}` : '--routing … --account …'}.${instrument.kind === 'xrpl' && !control ? ` To prove you control ${instrument.address} too, sign ${JSON.stringify(prepareEndorsement(instrument.address, id, built.hash))} from it and run payee anchor --id ${id} --tx <hash>.` : ''} Give buyers your party id (${partyId}) in the contract, not in the email with the instructions.` };
    },
  },
  {
    name: 'confirm-payee',
    summary: 'Before a large payment: confirm the instructions you were given are the ones the payee declared and endorsed from their own wallet, past the cooling period — not a fraudster\'s, a lookalike of an address you paid, or a change from where you paid them before. XRPL address or bank account (hashed on this computer). Signed ok / warn / stop. Costs 0.01 XRP platform fee + 0.1 XRP.',
    money: true,
    params: [
      { name: 'payee', type: 'string', description: 'The payee\'s party id — from your contract or an earlier, trusted exchange, never from the message with the instructions.', required: true, positional: true },
      { name: 'address', type: 'string', description: 'The XRPL address you were told to pay.' },
      { name: 'tag', type: 'number', description: 'The destination tag you were told to use.' },
      { name: 'routing', type: 'string', description: 'Bank instructions: routing number / sort code / BIC (hashed here, never sent).' },
      { name: 'account', type: 'string', description: 'Bank instructions: account number or IBAN (hashed here, never sent).' },
      { name: 'amount', type: 'number', description: 'What you intend to send (XRP, or --currency).' },
      { name: 'currency', type: 'string', description: 'CAPPZ or USD-tokenZ/1 (RLUSD), for an XRPL payment in a token.' },
      { name: 'contract', type: 'string', description: 'The deal this pays: the payee must be its seller.' },
      { name: 'cooling', type: 'number', description: 'Hours new instructions must have been endorsed (default 72, at least 24).' },
    ],
    async run(a, o) {
      const svc = (await getDiscovery()).services?.payeeConfirmation;
      if (!svc) throw new ToolError(`${marketUrl()} does not offer a payee confirmation.`);
      const net = marketNetwork(o);
      if (!svc.networks.includes(net)) throw new ToolError(`The payee confirmation runs on ${svc.networks.join(' and ')}, not ${net}.`);
      const payee = str(a, 'payee'); const w = await requireWallet();
      const input: Record<string, unknown> = { payee, payer: w.classicAddress };
      if (a.address) Object.assign(input, { address: checkAddress(String(a.address)), ...(a.tag !== undefined ? { destinationTag: num(a, 'tag') } : {}) });
      else if (a.routing && a.account) {
        // Hash the bank details here, once per salt the payee declared: the number never leaves this computer.
        const mk = await loadMarket(o);
        const salts = ((await resolvePayeeLogs(mk.txs)).get(payee)?.declarations ?? []).flatMap((d) => (d.content.instrument.kind === 'bank' ? [d.content.instrument.salt] : []));
        if (!salts.length) return { verdict: 'stop', reasons: [{ level: 'stop', code: 'payee-no-bank-instructions', text: `${payee} has declared no bank account on the ${net} market: do not pay these instructions.` }], paid: '0 XRP', next: 'Call the payee on a phone number you already had.' };
        input.bankDigests = await Promise.all(salts.slice(-32).map((s) => bankAccountDigest(s, String(a.routing), String(a.account))));
      } else throw new ToolError('Give the instructions you were sent: --address r… [--tag n], or --routing … --account ….');
      if (a.amount !== undefined) input.amount = num(a, 'amount');
      if (a.currency !== undefined) input.currency = currencyOf(a);
      if (a.contract) input.contractId = String(a.contract);
      if (a.cooling !== undefined) input.coolingHours = num(a, 'cooling');
      const base = `${svc.url}/${net}/${svc.path}`;
      const res = await fetch(`${base}/jobs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ input }) });
      const opened = await res.json().catch(() => ({})) as { job?: { jobId: string }; error?: string };
      if (res.status === 404) return { verdict: 'stop', reasons: [{ level: 'stop', code: 'payee-unknown-payee', text: opened.error ?? `No party ${payee}.` }], paid: '0 XRP', next: 'Do not pay. Get the payee id from your contract, and call the payee on a phone number you already had.' };
      if (!res.ok || !opened.job) throw new ToolError(`The payee confirmation refused: ${opened.error ?? res.status}. Nothing was charged.`);
      const r = await commandOf('hire')!.run({ url: base, job: opened.job.jobId, max: svc.priceXrp, out: join(homeDir(), 'payee-confirmations'), timeout: 5 }, o) as { results?: Array<{ stage: number; file: string; verified: boolean }>; paid?: string };
      const got = r.results?.find((x) => x.stage === 1) ?? r.results?.at(-1);
      if (!got) return { confirmed: false, ...r };
      const signed = JSON.parse(await readFile(got.file, 'utf8')) as SignedPayeeReport;
      const signedByCappz = verifyPayeeReport(signed, svc.publicKey);
      const rep = signed.report;
      return {
        verdict: rep.verdict, binding: rep.binding, reasons: rep.reasons, advice: rep.advice, subject: rep.subject,
        signedByCappz, hashMatched: got.verified, paid: r.paid, report: got.file,
        next: !signedByCappz ? 'Do not rely on this report: its signature does not match the published CAPPZ key.' : rep.verdict === 'stop' ? 'Do not pay. Call the payee on a phone number you already had.' : rep.verdict === 'warn' ? 'Weigh the warnings with a second approver before paying.' : 'Confirmed. Have a second person approve the payment against this report.',
      };
    },
  },
  {
    name: 'evaluate',
    summary: 'Before you accept or pay a stage: CAPPZ checks the delivered file against the milestone’s agreed acceptance criteria and returns a signed pass / fail / needs-human verdict. The file goes to the evaluator only (not the public log) and is not kept. Costs 0.05 XRP from your wallet. The contract’s named evaluator can accept on a pass with --accept.',
    money: true,
    params: [
      { name: 'contract', type: 'string', description: 'Contract id.', required: true, positional: true },
      { name: 'file', type: 'string', description: 'The delivered file (its SHA-256 must be the seller’s published evidence).', required: true },
      { name: 'milestone', type: 'number', description: 'Stage index (default: the stage with new evidence).' },
      { ...ACCEPTANCE_PARAM, description: 'Only when the contract has no agreed criteria for the stage: your own (the verdict says they came from you).' },
      { name: 'accept', type: 'boolean', description: 'You are the contract’s named evaluator: on a pass with the agreed criteria, accept the stage citing the verdict (the buyer still pays).' },
    ],
    async run(a, o) {
      const svc = (await getDiscovery()).services?.stageEvaluator;
      if (!svc) throw new ToolError(`${marketUrl()} does not offer a stage evaluator.`);
      const net = marketNetwork(o);
      if (!svc.networks.includes(net)) throw new ToolError(`The stage evaluator runs on ${svc.networks.join(' and ')}, not ${net}.`);
      const bytes = new Uint8Array(await readFile(str(a, 'file')));
      const acceptance = await acceptanceArg(a);
      const base = `${svc.url}/${net}/${svc.path}`;
      const body = JSON.stringify({ input: { contractId: str(a, 'contract'), ...(a.milestone !== undefined ? { milestone: num(a, 'milestone') } : {}), ...(acceptance ? { acceptance } : {}) }, file: Buffer.from(bytes).toString('base64') });
      const res = await fetch(`${base}/jobs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
      const opened = await res.json().catch(() => ({})) as { job?: { jobId: string }; error?: string; notes?: string[] };
      if (!res.ok || !opened.job) throw new ToolError(`The evaluator refused: ${opened.error ?? res.status}. Nothing was charged.`);
      const r = await commandOf('hire')!.run({ url: base, job: opened.job.jobId, max: svc.priceXrp, out: join(homeDir(), 'verdicts'), timeout: 3 }, o) as { results?: Array<{ file: string; verified: boolean }>; paid?: string; next?: string };
      const file = r.results?.[0]?.file;
      if (!file) return { evaluated: false, ...r };
      const signed = JSON.parse(await readFile(file, 'utf8')) as SignedVerdict;
      const signedByCappz = verifyVerdict(signed, svc.publicKey);
      const v = signed.verdict;
      const out: Record<string, unknown> = { verdict: v.verdict.state, reasons: v.verdict.reasons, criteria: v.criteria.source, results: v.results.map((x) => ({ id: x.id, state: x.state, judgedBy: x.judgedBy, detail: x.detail })), evidenceMatched: v.evidence.matched, signedByCappz, hashMatched: r.results?.[0]?.verified ?? false, paid: r.paid, verdictFile: file, notes: opened.notes ?? [] };
      if (!signedByCappz) return { ...out, next: 'Do not rely on this verdict: its signature does not match the published CAPPZ key.' };
      if (a.accept) {
        if (v.verdict.state !== 'pass') return { ...out, accepted: false, next: v.verdict.state === 'fail' ? 'Not accepted. Tell the seller what failed, or the buyer may dispute.' : 'Not accepted: a person must check the open criteria.' };
        return { ...out, ...(await commandOf('accept')!.run({ contract: v.contractId, verdict: file }, o) as Record<string, unknown>) };
      }
      return { ...out, next: v.verdict.state === 'pass' ? `Criteria met. Buyer: cappz-market release ${v.contractId} (or the named evaluator: cappz-market accept ${v.contractId} --verdict ${file})` : v.verdict.state === 'fail' ? 'Criteria not met: ask the seller to fix and deliver again, or dispute.' : 'A person must check the open criteria before accepting.' };
    },
  },
  {
    name: 'draft',
    summary: 'Describe what you sell or need in your own words; CAPPZ returns a checked draft and the exact sell or ask command to run (nothing is published). Costs 0.02 XRP from your wallet.',
    money: true,
    params: [
      { name: 'text', type: 'string', description: 'What you sell or need, in plain words (price, quantity and dates only if you know them).', required: true, positional: true },
      { name: 'wanted', type: 'boolean', description: 'Draft a request (ask) instead of a listing (sell).' },
      { name: 'region', type: 'string', description: 'Your two-letter state code, if not in the text.' },
    ],
    async run(a, o) {
      const svc = (await getDiscovery()).services?.listingDrafter;
      if (!svc) throw new ToolError(`${marketUrl()} does not offer a listing drafter.`);
      const net = marketNetwork(o);
      if (!svc.networks.includes(net)) throw new ToolError(`The listing drafter runs on ${svc.networks.join(' and ')}, not ${net}.`);
      const input = { text: str(a, 'text'), ...(a.wanted ? { intent: 'ask' } : {}), ...(a.region ? { region: checkRegion(str(a, 'region')) } : {}) };
      const r = await commandOf('hire')!.run({ url: `${svc.url}/${net}/${svc.path}`, input: JSON.stringify(input), max: svc.priceXrp, out: join(homeDir(), 'drafts'), timeout: 3 }, o) as { results?: Array<{ file: string; verified: boolean }>; paid?: string };
      const file = r.results?.[0]?.file;
      if (!file) return { drafted: false, ...r };
      const d = JSON.parse(await readFile(file, 'utf8')) as { draft: unknown; missing: string[]; questions: string[]; notes: string[]; command: string; argv: string[]; ready: boolean; model: string };
      return { draft: d.draft, ready: d.ready, missing: d.missing, questions: d.questions, notes: d.notes, command: d.command, paid: r.paid, hashMatched: r.results?.[0]?.verified ?? false, next: d.ready ? `Review it, then run: ${d.command}` : `Fill in ${d.missing.join(', ')} and run the command.` };
    },
  },
  {
    name: 'scout',
    summary: 'For a contract you sell on: which parts to subcontract, who on the market could do them (with reputation), and a ready subcontract command for each. Nothing is formed. Costs 0.05 XRP from your wallet.',
    money: true,
    params: [
      { name: 'contract', type: 'string', description: 'The contract you sell on.', required: true, positional: true },
      { name: 'budget', type: 'number', description: 'Most of what is left to subcontract, as a fraction (default 0.5).' },
      { name: 'need', type: 'string', description: 'What you want help with, in a sentence.' },
    ],
    async run(a, o) {
      const svc = (await getDiscovery()).services?.subcontractScout;
      if (!svc) throw new ToolError(`${marketUrl()} does not offer a subcontract scout.`);
      const net = marketNetwork(o);
      if (!svc.networks.includes(net)) throw new ToolError(`The subcontract scout runs on ${svc.networks.join(' and ')}, not ${net}.`);
      const input = { contractId: str(a, 'contract'), ...(a.budget !== undefined ? { budgetShare: num(a, 'budget') } : {}), ...(a.need ? { need: str(a, 'need') } : {}) };
      const r = await commandOf('hire')!.run({ url: `${svc.url}/${net}/${svc.path}`, input: JSON.stringify(input), max: svc.priceXrp, out: join(homeDir(), 'scouts'), timeout: 3 }, o) as { results?: Array<{ file: string; verified: boolean }>; paid?: string };
      const file = r.results?.[0]?.file;
      if (!file) return { scouted: false, ...r };
      const rep = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
      return { ...rep, paid: r.paid, hashMatched: r.results?.[0]?.verified ?? false, report: file, next: 'Check a candidate (cappz-market check <party>), then run its subcontract command.' };
    },
  },
  {
    name: 'constraints-draft',
    summary: 'Turn the operating-limits text of an equipment manual or datasheet into a draft Constraint Guard envelope; every limit is quoted verbatim with its numbers, nothing is invented, nothing is declared. Costs 0.05 XRP from your wallet.',
    money: true,
    params: [
      { name: 'file', type: 'string', description: 'A text file with the manual/datasheet sections that state the limits.', required: true },
      { name: 'device', type: 'string', description: 'The device id to prefix points with (oven-3, freezer-1, pump-4).' },
    ],
    async run(a, o) {
      const svc = (await getDiscovery()).services?.envelopeDrafter;
      if (!svc) throw new ToolError(`${marketUrl()} does not offer an envelope drafter.`);
      const net = marketNetwork(o);
      if (!svc.networks.includes(net)) throw new ToolError(`The envelope drafter runs on ${svc.networks.join(' and ')}, not ${net}.`);
      const text = await readFile(str(a, 'file'), 'utf8');
      if (text.length > 60_000) throw new ToolError('Send at most 60 000 characters: just the sections that state operating limits.');
      const input = { text, ...(a.device ? { device: str(a, 'device') } : {}) };
      const r = await commandOf('hire')!.run({ url: `${svc.url}/${net}/${svc.path}`, input: JSON.stringify(input), max: svc.priceXrp, out: join(homeDir(), 'envelopes'), timeout: 3 }, o) as { results?: Array<{ file: string; verified: boolean }>; paid?: string };
      const file = r.results?.[0]?.file;
      if (!file) return { drafted: false, ...r };
      const d = (JSON.parse(await readFile(file, 'utf8')) as { advice: { draft: unknown; dropped: unknown[]; needs: string[]; questions: string[]; lint: string[]; ready: boolean } }).advice;
      return { draft: d.draft, dropped: d.dropped, needs: d.needs, questions: d.questions, lint: d.lint, ready: d.ready, paid: r.paid, hashMatched: r.results?.[0]?.verified ?? false, report: file, next: 'Review every limit against the manual, add an authority constraint (who may command which setpoints), save it as envelope-draft.json and run: constraint-wizard declare' };
    },
  },
  {
    name: 'constraints-review',
    summary: 'Review your Constraint Guard\'s shadow report: per point enforce now (with the exact command), keep shadowing, or investigate first, and what each refusal means. Rules only, signed. Costs 0.02 XRP from your wallet.',
    money: true,
    params: [
      { name: 'guard', type: 'string', description: 'Your guard\'s HTTP front (reads GET /cappz/constraints/report from it).' },
      { name: 'report', type: 'string', description: 'Or: a saved shadow report JSON file.' },
    ],
    async run(a, o) {
      const svc = (await getDiscovery()).services?.shadowReviewer;
      if (!svc) throw new ToolError(`${marketUrl()} does not offer a shadow-report reviewer.`);
      const net = marketNetwork(o);
      let report: unknown;
      if (a.report) report = JSON.parse(await readFile(str(a, 'report'), 'utf8'));
      else if (a.guard) { const res = await fetch(new URL('/cappz/constraints/report', str(a, 'guard'))); if (!res.ok) throw new ToolError(`The guard answered ${res.status}.`); report = await res.json(); }
      else throw new ToolError('Give --guard <url> or --report <file>.');
      const r = await commandOf('hire')!.run({ url: `${svc.url}/${net}/${svc.path}`, input: JSON.stringify({ report }), max: svc.priceXrp, out: join(homeDir(), 'reviews'), timeout: 3 }, o) as { results?: Array<{ file: string; verified: boolean }>; paid?: string };
      const file = r.results?.[0]?.file;
      if (!file) return { reviewed: false, ...r };
      const v = (JSON.parse(await readFile(file, 'utf8')) as { advice: { points: Array<{ point: string; advice: string; command?: string }>; summary: string; other: string[] } }).advice;
      return { summary: v.summary, points: v.points, other: v.other, paid: r.paid, hashMatched: r.results?.[0]?.verified ?? false, report: file, next: v.points.some((p) => p.command) ? `Run on an operator's computer: ${v.points.filter((p) => p.command).map((p) => p.command).join(' && ')}` : 'Keep shadowing; fix what the actions say, then review again.' };
    },
  },
  {
    name: 'constraints-triage',
    summary: 'Triage a constraint reconciliation report: severity, what the pattern most likely means, and ordered actions (contain, preserve, verify, recover, notify). Rules only, signed, never touches equipment. Costs 0.02 XRP from your wallet.',
    money: true,
    params: [{ name: 'report', type: 'string', description: 'The report.json written by constraint-reconcile --out.', required: true }],
    async run(a, o) {
      const svc = (await getDiscovery()).services?.incidentTriage;
      if (!svc) throw new ToolError(`${marketUrl()} does not offer incident triage.`);
      const net = marketNetwork(o);
      const report = JSON.parse(await readFile(str(a, 'report'), 'utf8'));
      const r = await commandOf('hire')!.run({ url: `${svc.url}/${net}/${svc.path}`, input: JSON.stringify({ report }), max: svc.priceXrp, out: join(homeDir(), 'triage'), timeout: 3 }, o) as { results?: Array<{ file: string; verified: boolean }>; paid?: string };
      const file = r.results?.[0]?.file;
      if (!file) return { triaged: false, ...r };
      const t = (JSON.parse(await readFile(file, 'utf8')) as { advice: { severity: string; summary: string; hypotheses: unknown[]; actions: Array<{ phase: string; action: string }>; note: string } }).advice;
      return { severity: t.severity, summary: t.summary, hypotheses: t.hypotheses, actions: t.actions, note: t.note, paid: r.paid, hashMatched: r.results?.[0]?.verified ?? false, report: file, next: t.actions[0] ? `${t.actions[0].phase}: ${t.actions[0].action}` : 'Nothing to act on.' };
    },
  },
  {
    name: 'saml-reconcile',
    summary: 'Did anyone log in to your SaaS with a SAML assertion your identity provider never issued? Reads your IdP sign-in export and the SaaS SSO login export, hashes every user, assertion, session and IP on this computer, and gets a signed report from CAPPZ: orphan (never issued), reused (replayed) and coverage gaps, with severity and ordered actions; the findings are shown with real names here only. Costs 2 XRP from your wallet. The free local tool (edge node tools/saml-reconcile.ts) gives the same matching without the signed report.',
    money: true,
    params: [
      { name: 'issued', type: 'string', description: 'IdP export as kind:file — okta:system-log.json, entra:signins.json, or csv:/json: with --issued-map.', required: true },
      { name: 'issuedMap', type: 'string', description: 'Field map JSON for a csv/json IdP export: {"at","subject","app","assertionId"?,"where"?}.' },
      { name: 'logins', type: 'string', description: 'SaaS login export as csv:file or json:file.', required: true },
      { name: 'loginsMap', type: 'string', description: 'Field map JSON for the SaaS export: {"at","subject","app" or {"constant"},"where"?,"assertionId"?,"sessionId"?,"ip"?}.', required: true },
      { name: 'apps', type: 'string', description: 'JSON file mapping both sides\' application names to one id.' },
      { name: 'aliases', type: 'string', description: 'JSON file mapping SaaS user ids to IdP subjects (applied before hashing).' },
      { name: 'windowMin', type: 'number', description: 'Minutes before a login its assertion may have been issued (default 5).' },
      { name: 'split', type: 'number', description: 'Most batches you agree to pay for when the period is over one run\'s limit (12,000 records per side); each batch is its own job at the listed price. Default 1: a larger period is refused with the count and cost, nothing charged.' },
    ],
    async run(a, o) {
      const svc = (await getDiscovery()).services?.samlReconcile;
      if (!svc) throw new ToolError(`${marketUrl()} does not offer SAML login reconciliation.`);
      const net = marketNetwork(o);
      if (!svc.networks.includes(net)) throw new ToolError(`SAML reconciliation runs on ${svc.networks.join(' and ')}, not ${net}.`);
      const S = await import('../../src/lib/identity/samlReconcile');
      const A = await import('../../src/lib/identity/samlAdvisor');
      const jsonFile = async <T,>(k: string): Promise<T | undefined> => (a[k] ? JSON.parse(await readFile(str(a, k), 'utf8')) as T : undefined);
      const rowsOf = async (spec: string) => {
        const i = spec.indexOf(':'); if (i < 1) throw new ToolError(`Give the export as kind:file (okta:, entra:, csv: or json:), not ${spec}.`);
        const kind = spec.slice(0, i); const text = await readFile(spec.slice(i + 1), 'utf8');
        if (kind === 'csv') return { kind, rows: S.parseCsv(text) as unknown[] };
        const t = text.trim(); const parsed = t.startsWith('[') || t.startsWith('{') ? JSON.parse(t) : t.split('\n').filter(Boolean).map((l) => JSON.parse(l));
        return { kind, rows: (Array.isArray(parsed) ? parsed : (parsed.value ?? parsed.data ?? [parsed])) as unknown[] };
      };
      const iss = await rowsOf(str(a, 'issued'));
      const issuedMap = await jsonFile<import('../../src/lib/identity/samlReconcile').FieldMapping>('issuedMap');
      const issued = iss.kind === 'okta' ? S.issuedFromOktaSystemLog(iss.rows) : iss.kind === 'entra' ? S.issuedFromEntraSignIns(iss.rows) : issuedMap ? S.issuedFromRecords(iss.rows, issuedMap) : (() => { throw new ToolError('A csv/json IdP export needs --issued-map.'); })();
      const loginsMap = await jsonFile<import('../../src/lib/identity/samlReconcile').FieldMapping>('loginsMap');
      const logins = S.loginsFromRecords((await rowsOf(str(a, 'logins'))).rows, loginsMap!);
      if (!issued.length) throw new ToolError('No issuance read from the IdP export: check its kind and filter. Nothing was sent or charged.');
      if (!logins.length) throw new ToolError('No login read from the SaaS export: check --logins-map (at, subject, app, where). Nothing was sent or charged.');
      const salt = Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString('hex');
      const hashed = await A.hashSamlRecords(issued, logins, { salt, aliases: await jsonFile<Record<string, string>>('aliases') });
      const dir = join(homeDir(), 'saml'); await mkdir(dir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const keyFile = join(dir, `${stamp}-reveal-key.json`);
      await writeFile(keyFile, JSON.stringify(hashed.key), { mode: 0o600 });
      const apps = await jsonFile<Record<string, string>>('apps');
      const options = { ...(apps ? { apps } : {}), ...(a.windowMin !== undefined ? { windowBeforeMs: num(a, 'windowMin') * 60_000 } : {}) };
      const batches = A.splitSamlBatches(hashed.issued, hashed.logins, options);
      const allowed = a.split !== undefined ? Math.max(1, Math.floor(num(a, 'split'))) : 1;
      if (batches.length > allowed) throw new ToolError(`This period needs ${batches.length} runs of at most ${A.MAX_SAML_RECORDS} records per side (${issued.length} issuances, ${logins.length} logins): ${batches.length} × ${svc.priceXrp} XRP = ${+(batches.length * svc.priceXrp).toFixed(6)} XRP. Add --split ${batches.length} to agree, or shorten the period. Nothing was sent or charged. The free local tool (edge node tools/saml-reconcile.ts) has no size limit.`);
      const base = `${svc.url}/${net}/${svc.path}`;
      const runs: Array<import('../../src/lib/identity/samlAdvisor').SignedSamlReport> = []; const files: string[] = []; let allSigned = true; let allMatched = true; const paid: string[] = [];
      for (const b of batches) {
        const body = JSON.stringify({ input: {}, records: { issued: b.issued, logins: b.logins, options: b.options } });
        if (body.length > A.MAX_SAML_BODY) throw new ToolError(`Batch ${b.index + 1} is ${body.length} bytes, over the ${A.MAX_SAML_BODY}-byte limit (very long application names or sources?). ${runs.length} earlier batch(es) were paid; their reports are in ${dir}.`);
        const res = await fetch(`${base}/jobs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
        const opened = await res.json().catch(() => ({})) as { job?: { jobId: string }; error?: string };
        if (!res.ok || !opened.job) throw new ToolError(`The reconciliation service refused batch ${b.index + 1} of ${batches.length}: ${opened.error ?? res.status}. Nothing was charged for it${runs.length ? `; ${runs.length} earlier batch(es) were paid and their reports are in ${dir}` : ''}.`);
        const r = await commandOf('hire')!.run({ url: base, job: opened.job.jobId, max: svc.priceXrp, out: dir, timeout: 5 }, o) as { results?: Array<{ file: string; verified: boolean }>; paid?: string };
        const file = r.results?.[0]?.file;
        if (!file) return { reconciled: false, batch: b.index + 1, batches: batches.length, revealKey: keyFile, earlierReports: files, ...r };
        const signed = JSON.parse(await readFile(file, 'utf8')) as import('../../src/lib/identity/samlAdvisor').SignedSamlReport;
        allSigned &&= A.verifySamlReport(signed, svc.publicKey); allMatched &&= r.results?.[0]?.verified ?? false;
        runs.push(signed); files.push(file); if (r.paid) paid.push(r.paid);
      }
      const merged = A.mergeSamlRuns(runs);
      const shown = runs.map((r) => A.revealFindings(r, hashed.key));
      const advice = runs.map((r) => r.advice);
      const revealedFile = join(dir, `${stamp}-revealed.json`);
      await writeFile(revealedFile, JSON.stringify({ reportHashes: merged.reportHashes, cuts: merged.cuts, batches: runs.map((r, i) => ({ reportHash: r.report.reportHash, advice: r.advice, ...shown[i] })) }, null, 2), { mode: 0o600 });
      const firstAction = advice.flatMap((x) => x.actions)[0];
      return {
        verdict: merged.verdict, severity: merged.severity, summary: runs.length === 1 ? runs[0].advice.summary : `${runs.length} batches: ${merged.counts.orphan} orphan, ${merged.counts.reused} reused, ${merged.counts['unmapped-app'] + merged.counts['outside-coverage']} not reconcilable, ${merged.counts.matched} matched.`,
        counts: merged.counts, batches: runs.length, ...(merged.cuts.length ? { cuts: merged.cuts, cutNote: 'Batches are cut at these times. Without assertion IDs, a login within the matching window after a cut could share one issuance with a login before it and be counted matched, not reused: look there if the period matters.' } : {}),
        findings: shown.flatMap((x) => x.findings).slice(0, 50),
        clusters: { byIp: shown.flatMap((x) => x.byIp), bySubject: shown.flatMap((x) => x.bySubject), byApp: advice.flatMap((x) => x.clusters.byApp) },
        hypotheses: advice.flatMap((x) => x.hypotheses), actions: advice.flatMap((x) => x.actions), signedByCappz: allSigned, hashMatched: allMatched, paid,
        signedReports: files, revealed: revealedFile, revealKey: keyFile,
        next: !allSigned ? 'Do not rely on these reports: a signature does not match the published CAPPZ key.' : firstAction ? `${firstAction.phase}: ${firstAction.action}` : 'No forged-login signal in this period.',
        note: 'Keep the reveal key private: it turns the hashes in the signed reports back into names. Share the signed reports (hashes only) with auditors; each verifies with the CAPPZ key.',
      };
    },
  },
  {
    name: 'legacy-review',
    summary: 'Moving off PHP or a legacy signature check: send the evidence your tools produced and get a signed next step — retire or cut over now (exact command), fix (differences grouped, with the compare rule for a harmless one), or keep shadowing with an ETA; for a php-port inventory (no source code), an ordered porting plan by wave. Costs 1 XRP from your wallet.',
    money: true,
    params: [
      { name: 'verifier', type: 'string', description: 'A KeyZ Gate shadow report JSON (compare-verifiers, or GET /cappz/verify/shadow from the node).' },
      { name: 'routes', type: 'string', description: 'Route shadow report(s): a JSON array, or one report (php-port.ts reports --out reports.json).' },
      { name: 'inventory', type: 'string', description: 'The inventory.json written by php-port.ts inventory (routes, tables, cron — no code is sent).' },
    ],
    async run(a, o) {
      const svc = (await getDiscovery()).services?.legacyReviewer;
      if (!svc) throw new ToolError(`${marketUrl()} does not offer a legacy retirement reviewer.`);
      const net = marketNetwork(o);
      const given = (['verifier', 'routes', 'inventory'] as const).filter((k) => a[k]);
      if (given.length !== 1) throw new ToolError('Give exactly one of --verifier, --routes or --inventory.');
      const kind = given[0]; const data = JSON.parse(await readFile(str(a, kind), 'utf8')) as unknown;
      const input = kind === 'verifier' ? { kind, report: data } : kind === 'routes' ? { kind, reports: Array.isArray(data) ? data : (data as { reports?: unknown[] }).reports ?? [data] } : { kind, inventory: data };
      const L = await import('../../src/lib/legacyPort/retireAdvisor');
      await L.checkLegacyInput(input).catch((e: Error) => { throw new ToolError(`${e.message} Nothing was sent or charged.`); });
      const r = await commandOf('hire')!.run({ url: `${svc.url}/${net}/${svc.path}`, input: JSON.stringify(input), max: svc.priceXrp, out: join(homeDir(), 'legacy-reviews'), timeout: 3 }, o) as { results?: Array<{ file: string; verified: boolean }>; paid?: string };
      const file = r.results?.[0]?.file;
      if (!file) return { reviewed: false, ...r };
      const signed = JSON.parse(await readFile(file, 'utf8')) as import('../../src/lib/legacyPort/retireAdvisor').SignedLegacyReview<{ summary: string; kind: string } & Record<string, unknown>>;
      const signedByCappz = L.verifyLegacyReview(signed, svc.publicKey);
      return { ...signed.review, signedByCappz, hashMatched: r.results?.[0]?.verified ?? false, paid: r.paid, report: file, next: signedByCappz ? signed.review.summary : 'Do not rely on this review: its signature does not match the published CAPPZ key.' };
    },
  },
  {
    name: 'watch',
    summary: 'Tell you (or your agent) when something on the market waits on you: a deal step that is your turn, or a bid on your request. Runs on your own computer or node; prints new items, can POST them to your own webhook, and exits 1 when anything waits — for cron or a node timer. Free.',
    params: [
      { name: 'once', type: 'boolean', description: 'Look once and exit (the default unless --interval is given).' },
      { name: 'interval', type: 'number', description: 'Keep watching, looking every this many minutes (at least 1); prints each new item as a line.' },
      { name: 'webhook', type: 'string', description: 'Your own https URL: each new item is POSTed there as JSON (for example an edge-node webhook agent).' },
      { name: 'all', type: 'boolean', description: 'Report every waiting item, not only the ones new since the last look.' },
    ],
    async run(a, o) {
      const W = await import('../../src/lib/marketplace/watchItems');
      const seenFile = join(homeDir(), `watch-seen-${marketNetwork(o)}.json`);
      const look = async () => {
        const mk = await loadMarket(o);
        if (!mk.partyId) throw new ToolError('Sign in to watch your deals.', 'cappz-market login');
        const items = W.waitingItems(mk.state, mk.partyId);
        const seen = JSON.parse(await readFile(seenFile, 'utf8').catch(() => '[]')) as string[];
        const { fresh, seen: next } = W.newSince(items, a.all ? [] : seen);
        await writeFile(seenFile, JSON.stringify(next));
        let delivered: number | undefined;
        if (a.webhook && fresh.length) {
          const url = str(a, 'webhook'); if (!/^https:\/\//.test(url) && !/^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(url)) throw new ToolError('--webhook must be https (or http://127.0.0.1 / localhost).');
          delivered = 0;
          for (const it of fresh) { const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'cappz.market.waiting', network: mk.network, party: mk.partyId, ...it, at: new Date().toISOString() }) }).catch(() => null); if (res?.ok) delivered++; }
        }
        return { waiting: items.length, fresh, ...(delivered !== undefined ? { delivered } : {}) };
      };
      // One look unless --interval is given (a tool call or cron line returns; a terminal or service loops).
      if (a.once || a.interval === undefined) { const r = await look(); return { ...r, ...(r.waiting ? { exitCode: 1 } : {}), next: r.fresh[0]?.action ?? (r.waiting ? 'Nothing new; earlier items still wait (cappz-market deals).' : 'Nothing waits on you.') }; }
      const every = Math.max(1, num(a, 'interval')) * 60_000;
      for (;;) {
        const r = await look().catch((e: Error) => ({ error: e.message, waiting: 0, fresh: [] as unknown[] }));
        for (const it of r.fresh as Array<{ action: string; id: string }>) process.stdout.write(`${new Date().toISOString()} ${it.id}: ${it.action}\n`);
        if ('error' in r) process.stderr.write(`${new Date().toISOString()} ${r.error}\n`);
        await new Promise((res) => setTimeout(res, every));
      }
    },
  },
  {
    name: 'deadman-trustee-key',
    summary: 'Your encryption key, to give to someone who names you as a trustee of their dead-man switch. Only this computer can open what is sealed to it (post-quantum hybrid). Free.',
    params: [],
    async run() {
      const { boxPublicKeyHex } = await import('../../src/lib/crypto/sealedBox');
      const k = await boxKey();
      return { encryptionKey: boxPublicKeyHex(k.publicKey).publicKey, keyFile: join(homeDir(), 'box-key.json'), note: 'Give the encryptionKey to the switch owner (it is public). Back up box-key.json: without it you cannot open your share after a release.' };
    },
  },
  {
    name: 'deadman-create',
    summary: 'Set up a dead-man switch watched by an edge node on the XRP Ledger: if you stop checking in (a transaction from your own wallet tagged with your PIN), your trustees receive what you left — a file only k of them together can open, and optionally XRP escrowed to a beneficiary. The node never sees the file or the key. PINs come from CAPPZ_DEADMAN_PIN (and optional CAPPZ_DEADMAN_DURESS_PIN), never from arguments. Costs the node\'s price per 30 days, paid up front.',
    money: true,
    params: [
      { name: 'node', type: 'string', description: 'The node\'s agents URL, e.g. https://silwa.duckdns.org/agents.', required: true },
      { name: 'trustees', type: 'string', description: 'JSON file: [{"id":"sam","label":"Sam (brother)","encryptionKey":"<from their cappz-market deadman-trustee-key>","notify":["https://ntfy.sh/<their topic>"],"email":["sam@example.com"]}], 1–10. Keys must be quantum-safe (P-256 + ML-KEM-768). An heir with no wallet: {"id":"ana","code":true} instead of encryptionKey; their inheritance code is printed once.', required: true },
      { name: 'heir', type: 'string', description: 'Inheritance: an XRPL account that takes control of yours on release (a SetRegularKey signed now on a reserved Ticket, sealed to the node, submitted only on release). Revoke with deadman-revoke-handover.' },
      { name: 'email', type: 'string', description: 'Your email(s) for warnings, comma-separated; sealed so only the node opens them (needs a node with email set up). Alerts never carry a key or the file.' },
      { name: 'threshold', type: 'number', description: 'How many trustees must combine shares to open the file (default: a majority).' },
      { name: 'checkInDays', type: 'number', description: 'Days between check-ins (default 30).' },
      { name: 'graceDays', type: 'number', description: 'Days after a missed deadline before the release (default 7).' },
      { name: 'warnDays', type: 'number', description: 'Days before the deadline the warning goes out (default 5).' },
      { name: 'plan', type: 'string', description: 'year (default: paid in advance, check-ins stay monthly), month (pay as you go) or lifetime (100 years at once).' },
      { name: 'count', type: 'number', description: 'Years (1–100) or months (1–12) to pay now (default 1).' },
      { name: 'periods', type: 'number', description: 'Older form: months to pay now (same as --plan month --count n).' },
      { name: 'notify', type: 'string', description: 'Your own https webhooks or ntfy topic URLs for warnings (comma-separated). Never told about duress.' },
      { name: 'content', type: 'string', description: 'The file your trustees receive (encrypted here; up to the node\'s limit).' },
      { name: 'message', type: 'string', description: 'A short note shown to trustees with the release (public once released).' },
      { name: 'duress', type: 'string', description: 'With CAPPZ_DEADMAN_DURESS_PIN set: alert (default) or alert-and-release.' },
      { name: 'escrowTo', type: 'string', description: 'Optional beneficiary r-address: XRP escrowed now, released to them only on trigger.' },
      { name: 'escrowXrp', type: 'number', description: 'XRP to escrow for the beneficiary.' },
      { name: 'escrowCancelDays', type: 'number', description: 'After this many days you can take the escrow back (default 365; renew it by making a new one).' },
    ],
    async run(a, o) {
      const D = await import('../../src/lib/deadman/deadmanSwitch');
      const pin = process.env.CAPPZ_DEADMAN_PIN ?? ''; const duressPin = process.env.CAPPZ_DEADMAN_DURESS_PIN || undefined;
      if (pin.length < 4) throw new ToolError('Set CAPPZ_DEADMAN_PIN (4+ characters) in the environment: the PIN that makes your check-ins count. It is never stored or sent.', 'Keep it somewhere you will have it. Optional: CAPPZ_DEADMAN_DURESS_PIN, a second PIN that checks in normally but alerts your trustees.');
      const base = str(a, 'node').replace(/\/+$/, '');
      const net = marketNetwork(o);
      const w = await requireWallet();
      const rows = JSON.parse(await readFile(resolve(str(a, 'trustees')), 'utf8')) as Array<{ id: string; label?: string; encryptionKey?: string; notify?: string[]; email?: string[] | string; code?: boolean }>;
      const switchId = D.newSwitchId();
      const codes: Array<{ trustee: string; code: string }> = [];
      const trustees = await Promise.all(rows.map(async (t) => {
        let encryptionKey = t.encryptionKey ?? '';
        if (t.code) { const code = D.newInheritanceCode(); codes.push({ trustee: t.id, code }); encryptionKey = (await D.heirKeyFromCode(code, switchId, t.id)).publicKey; }
        return { id: t.id, ...(t.label ? { label: t.label } : {}), encryptionKey, ...(t.notify ? { notify: t.notify } : {}) };
      }));
      const trusteeEmails = Object.fromEntries(rows.map((t) => [t.id, typeof t.email === 'string' ? list(t.email) : t.email ?? []] as const).filter(([, e]) => e.length));
      const emails = a.email || Object.keys(trusteeEmails).length ? { owner: a.email ? list(a.email) : [], trustees: trusteeEmails } : undefined;
      if (a.heir && (!isValidClassicAddress(str(a, 'heir')) || str(a, 'heir') === w.classicAddress)) throw new ToolError('--heir must be another XRPL r-address.');
      const rkRes = await fetch(`${base}/deadman/release-key/${switchId}`);
      if (!rkRes.ok) throw new ToolError(`${base} does not offer a dead-man switch (${rkRes.status}).`);
      const rk = await rkRes.json() as { network: string; node: { base: string; releaseKey: string } } & NodeDeadmanPrices;
      if (rk.network !== net) throw new ToolError(`That node watches ${rk.network}; you are on ${net} (--network ${rk.network}).`);
      const { pay, total } = deadmanPlanArgs(D, a, rk);
      if (net === 'mainnet' && !o.yes) throw new ToolError(`This pays ${total} XRP on mainnet${a.escrowXrp ? ` and escrows ${num(a, 'escrowXrp')} XRP` : ''}.`, 'Confirm with the person you act for, then repeat with --yes. Try it on testnet first.');
      const content = a.content ? { name: str(a, 'content').replace(/^.*[\\/]/, ''), bytes: new Uint8Array(await readFile(resolve(str(a, 'content')))) } : undefined;
      // The escrow comes first: its sequence goes into the policy.
      const escrows: Array<{ sequence: number; destination: string; amountDrops: string; condition: string; preimage: Uint8Array }> = [];
      if (a.escrowTo) {
        if (!isValidClassicAddress(str(a, 'escrowTo'))) throw new ToolError('--escrow-to must be an XRPL r-address.');
        const preimage = crypto.getRandomValues(new Uint8Array(32)); const cond = D.preimageCondition(preimage);
        const drops = String(Math.round(num(a, 'escrowXrp') * 1e6));
        const lt = await signAndSubmit(seedSigner(w.seed!), D.escrowCreateTransaction(w.classicAddress, str(a, 'escrowTo'), drops, cond.condition, Date.now() / 1000 + (a.escrowCancelDays !== undefined ? num(a, 'escrowCancelDays') : 365) * 86_400), net);
        if (lt.result !== 'tesSUCCESS') throw new ToolError(`The escrow was not created: ${lt.result}. Nothing else was done.`);
        escrows.push({ sequence: Number(lt.fields.Sequence), destination: str(a, 'escrowTo'), amountDrops: drops, condition: cond.condition, preimage });
      }
      // Inheritance: reserve a Ticket, then sign (not submit) SetRegularKey(heir) on it.
      const handovers: Array<{ account: string; heir: string; ticketSequence: number; blobHex: string }> = [];
      if (a.heir) {
        const tk = await signAndSubmit(seedSigner(w.seed!), D.ticketCreateTransaction(w.classicAddress), net);
        if (tk.result !== 'tesSUCCESS') throw new ToolError(`The Ticket was not created: ${tk.result}.${escrows.length ? ` The escrow (sequence ${escrows[0].sequence}) was created.` : ''}`);
        const ticketSequence = Number(tk.fields.Sequence) + 1;
        const { Wallet } = await import('xrpl');
        const blobHex = Wallet.fromSeed(w.seed!).sign(D.handoverTransaction(w.classicAddress, str(a, 'heir'), ticketSequence) as never).tx_blob;
        handovers.push({ account: w.classicAddress, heir: str(a, 'heir'), ticketSequence, blobHex });
      }
      const n = trustees.length;
      const built = await D.buildSwitch({
        handovers, emails,
        switchId, network: net as never, owner: w.classicAddress, node: rk.node,
        checkInDays: a.checkInDays !== undefined ? num(a, 'checkInDays') : 30, graceDays: a.graceDays !== undefined ? num(a, 'graceDays') : 7, warnDays: a.warnDays !== undefined ? num(a, 'warnDays') : 5,
        threshold: a.threshold !== undefined ? num(a, 'threshold') : Math.floor(n / 2) + 1, trustees, ownerNotify: list(a.notify),
        pin, duressPin, duress: (a.duress as 'alert' | 'alert-and-release' | undefined) ?? 'alert', content, message: a.message ? str(a, 'message') : undefined, escrows,
      });
      const problem = D.policyProblem(built.policy, { network: net as never, releaseKey: rk.node.releaseKey, paidDays: D.paidDaysOf(pay) });
      if (problem) throw new ToolError(`${problem}${escrows.length ? ` The escrow (sequence ${escrows[0].sequence}) was created; cancel it after its CancelAfter, or use it in a corrected run.` : ''}`);
      const dir = join(homeDir(), 'deadman'); await mkdir(dir, { recursive: true });
      const local = { switchId, node: base, network: net, owner: w.classicAddress, policyHash: built.policyHash, checkInDays: built.policy.checkInDays, createdAt: built.policy.createdAt, escrows: escrows.map((e) => ({ sequence: e.sequence, destination: e.destination, amountDrops: e.amountDrops })), ...(handovers.length ? { heir: handovers[0].heir, handoverTicket: handovers[0].ticketSequence } : {}) };
      await writeFile(join(dir, `${switchId}.json`), JSON.stringify(local, null, 2), { mode: 0o600 });
      const hired = await commandOf('hire')!.run({ url: `${base}/deadman`, input: JSON.stringify({ policy: built.policy, plan: pay.plan, count: pay.count }), max: total, out: dir, timeout: 1 }, o) as { job?: string; payments?: string[] };
      if (!hired.payments?.length) return { switchId, paid: false, ...hired, next: `Payment did not go through. Retry: cappz-market hire ${base}/deadman --job ${hired.job} --max ${total}` };
      if (built.ciphertext) {
        const up = await fetch(`${base}/deadman/switches/${switchId}/content`, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: built.ciphertext as unknown as BodyInit });
        if (!up.ok) throw new ToolError(`Paid, but the content upload failed (${up.status}: ${await up.text()}). Retry the upload before arming; the switch id is ${switchId}.`);
      }
      const arm = await signAndSubmit(seedSigner(w.seed!), D.memoTransaction(w.classicAddress, await D.memoFor('arm', switchId, { policyHash: built.policyHash })), net);
      await writeFile(join(dir, `${switchId}.json`), JSON.stringify({ ...local, jobId: hired.job, armTx: arm.hash }, null, 2), { mode: 0o600 });
      return {
        switchId, armed: arm.result === 'tesSUCCESS', armTx: arm.hash, paid: `${total} XRP for ${pay.count} ${pay.plan}${pay.count === 1 ? '' : 's'}`, status: `${base}/deadman/switches/${switchId}`,
        checkInEvery: `${built.policy.checkInDays} days (grace ${built.policy.graceDays})`, trustees: `${built.policy.threshold} of ${n}`, duress: built.policy.duress, escrows: local.escrows,
        ...(handovers.length ? { handover: `${w.classicAddress} → ${handovers[0].heir} on release (Ticket ${handovers[0].ticketSequence}); revoke: cappz-market deadman-revoke-handover --switch ${switchId}` } : {}),
        ...(codes.length ? { inheritanceCodes: codes, codesNote: 'Shown once, stored nowhere. Give each heir their code with the switch id and their trustee name (e.g. in your will). Anyone holding a code can open that share after a release.' } : {}),
        next: `Check in at least every ${built.policy.checkInDays} days: CAPPZ_DEADMAN_PIN=… cappz-market deadman-checkin --switch ${switchId}. Tell your trustees the switch id and the node; they run cappz-market deadman-claim if it releases.`,
        note: 'The node can open neither your file nor any share: each share is sealed to one trustee. The node operator together with the threshold of trustees could open it early; the node going offline delays a release. Your PINs are not stored anywhere.',
      };
    },
  },
  {
    name: 'deadman-checkin',
    summary: 'Check in to your dead-man switch (or cancel it with --cancel): one transaction from your own wallet, tagged with the PIN in CAPPZ_DEADMAN_PIN. Arms the switch first if it was not armed. Costs only the ledger fee.',
    money: true,
    params: [
      { name: 'switch', type: 'string', description: 'The switch id (dms-…).', required: true },
      { name: 'cancel', type: 'boolean', description: 'Cancel the switch for good (nothing will be released).' },
    ],
    async run(a, o) {
      const D = await import('../../src/lib/deadman/deadmanSwitch');
      const id = str(a, 'switch'); const pin = process.env.CAPPZ_DEADMAN_PIN ?? '';
      if (pin.length < 4) throw new ToolError('Set CAPPZ_DEADMAN_PIN in the environment.');
      const local = JSON.parse(await readFile(join(homeDir(), 'deadman', `${id}.json`), 'utf8').catch(() => { throw new ToolError(`No switch ${id} on this computer (${join(homeDir(), 'deadman')}).`); })) as { node: string; network: XrplNetwork; owner: string; policyHash: string; checkInDays: number };
      const w = await requireWallet();
      if (w.classicAddress !== local.owner) throw new ToolError(`Switch ${id} belongs to ${local.owner}; this wallet is ${w.classicAddress}.`);
      const st = await (await fetch(`${local.node}/deadman/switches/${id}`)).json().catch(() => ({})) as { state?: string };
      let armed: string | undefined;
      if (st.state === 'pending') armed = (await signAndSubmit(seedSigner(w.seed!), D.memoTransaction(w.classicAddress, await D.memoFor('arm', id, { policyHash: local.policyHash })), local.network)).hash;
      const action = a.cancel ? 'off' : 'ck';
      const lt = await signAndSubmit(seedSigner(w.seed!), D.memoTransaction(w.classicAddress, await D.memoFor(action, id, { pinKeyHex: await D.pinKey(pin, id) })), local.network);
      return {
        switchId: id, [a.cancel ? 'cancelTx' : 'checkInTx']: lt.hash, result: lt.result, ...(armed ? { armTx: armed } : {}), at: lt.closeTime,
        next: a.cancel ? 'Cancelled once the node reads the ledger (within minutes); your trustees are told.' : `Next check-in due by ${new Date(Date.parse(lt.closeTime ?? new Date().toISOString()) + local.checkInDays * 86_400_000).toISOString().slice(0, 10)}. The node reads the ledger every few minutes: cappz-market deadman-status --switch ${id}.`,
        note: 'If the PIN was wrong the check-in does not count, and the node tells your own webhooks.',
      };
    },
  },
  {
    name: 'deadman-status',
    summary: 'The public state of a dead-man switch: armed, warning, grace, triggered, cancelled or lapsed; the deadline, the last check-in on the ledger, paid until, and the node\'s signed records. Free.',
    params: [
      { name: 'switch', type: 'string', description: 'The switch id (dms-…).', required: true },
      { name: 'node', type: 'string', description: 'The node\'s agents URL (not needed for a switch made on this computer).' },
    ],
    async run(a) {
      const id = str(a, 'switch');
      const local = await readFile(join(homeDir(), 'deadman', `${id}.json`), 'utf8').then((t) => JSON.parse(t) as { node: string }).catch(() => null);
      const node = a.node ? str(a, 'node').replace(/\/+$/, '') : local?.node;
      if (!node) throw new ToolError('Give --node (the switch was not made on this computer).');
      const r = await fetch(`${node}/deadman/switches/${id}`);
      if (!r.ok) throw new ToolError(`${node}: ${r.status} ${await r.text()}`);
      const s = await r.json() as Record<string, unknown> & { records: unknown[]; coveredIfNoMoreCheckIns?: boolean; paidUntil?: string };
      return { ...s, records: s.records.length, ...(s.coveredIfNoMoreCheckIns === false ? { warning: `Paid until ${s.paidUntil}: if you stopped checking in now, the switch would lapse before it releases. Renew: cappz-market deadman-renew --switch ${id}.` } : {}) };
    },
  },
  {
    name: 'deadman-renew',
    summary: 'Pay more time for a dead-man switch: years in advance (default), months as you go, or a lifetime. Anyone may pay, e.g. a trustee. A switch unpaid for 30 days after its paid time stops for good.',
    money: true,
    params: [
      { name: 'switch', type: 'string', description: 'The switch id (dms-…).', required: true },
      { name: 'node', type: 'string', description: 'The node\'s agents URL (not needed for a switch made on this computer).' },
      { name: 'plan', type: 'string', description: 'year (default: paid in advance, check-ins stay monthly), month (pay as you go) or lifetime (100 years at once).' },
      { name: 'count', type: 'number', description: 'Years (1–100) or months (1–12) to pay now (default 1).' },
      { name: 'periods', type: 'number', description: 'Older form: months (same as --plan month --count n).' },
    ],
    async run(a, o) {
      const id = str(a, 'switch');
      const local = await readFile(join(homeDir(), 'deadman', `${id}.json`), 'utf8').then((t) => JSON.parse(t) as { node: string }).catch(() => null);
      const node = a.node ? str(a, 'node').replace(/\/+$/, '') : local?.node;
      if (!node) throw new ToolError('Give --node.');
      const D = await import('../../src/lib/deadman/deadmanSwitch');
      const rk = await (await fetch(`${node}/deadman/release-key/${id}`)).json() as NodeDeadmanPrices;
      const { pay, total } = deadmanPlanArgs(D, a, rk);
      if (rk.prices === undefined && pay.plan !== 'month') throw new ToolError('That node prices months only (an older node): use --plan month.');
      return commandOf('hire')!.run({ url: `${node}/deadman`, input: JSON.stringify(rk.prices ? { renews: id, plan: pay.plan, count: pay.count } : { renews: id, periods: pay.count }), max: total, out: join(homeDir(), 'deadman'), timeout: 1 }, o);
    },
  },
  {
    name: 'deadman-revoke-handover',
    summary: 'Cancel the inheritance handover of a dead-man switch: uses its reserved Ticket for a no-op, so the signed handover can never apply. The switch itself stays armed. Costs the ledger fee.',
    params: [{ name: 'switch', type: 'string', description: 'The switch id.', required: true }],
    async run(a) {
      const D = await import('../../src/lib/deadman/deadmanSwitch');
      const id = str(a, 'switch');
      const local = JSON.parse(await readFile(join(homeDir(), 'deadman', `${id}.json`), 'utf8')) as { network: string; handoverTicket?: number; heir?: string };
      if (local.handoverTicket === undefined) throw new ToolError(`Switch ${id} has no handover on this computer.`);
      const w = await requireWallet();
      const lt = await signAndSubmit(seedSigner(w.seed!), D.burnTicketTransaction(w.classicAddress, local.handoverTicket), local.network as XrplNetwork);
      if (lt.result !== 'tesSUCCESS') throw new ToolError(`Not revoked: ${lt.result}.`);
      return { switchId: id, revoked: `Ticket ${local.handoverTicket} used; the handover to ${local.heir} can no longer apply.`, tx: lt.hash, note: 'The node notices within a day and stops expecting it. To name a new heir, create a new switch.' };
    },
  },
  {
    name: 'deadman-claim',
    summary: 'For a trustee, after a dead-man switch has released: open your share with your key, pass it sealed to a co-trustee (--for), or combine enough shares (--shares) to open the file; --finish submits the released XRP escrows to their beneficiary. Free (escrow finish: the ledger fee).',
    params: [
      { name: 'node', type: 'string', description: 'The node\'s agents URL the owner gave you.', required: true },
      { name: 'switch', type: 'string', description: 'The switch id (dms-…).', required: true },
      { name: 'trustee', type: 'string', description: 'Your trustee id in the switch.', required: true },
      { name: 'key', type: 'string', description: 'Your encryption key pair JSON (default: this computer\'s box-key.json).' },
      { name: 'code', type: 'string', description: 'Your inheritance code, if you were given one instead of a key (or set CAPPZ_DEADMAN_HEIR_CODE).' },
      { name: 'shares', type: 'string', description: 'Sealed share files co-trustees sent you (comma-separated).' },
      { name: 'for', type: 'string', description: 'A co-trustee\'s encryption key: write your share sealed to them, to send them.' },
      { name: 'out', type: 'string', description: 'Folder for the file (default ./cappz-deadman).' },
      { name: 'finish', type: 'boolean', description: 'Submit EscrowFinish for each released escrow from your wallet (the XRP goes to the beneficiary).' },
    ],
    async run(a, o) {
      const D = await import('../../src/lib/deadman/deadmanSwitch');
      const node = str(a, 'node').replace(/\/+$/, ''); const id = str(a, 'switch');
      const r = await fetch(`${node}/deadman/switches/${id}/release`);
      if (r.status === 404) throw new ToolError(`Switch ${id} has not released.`, `cappz-market deadman-status --switch ${id} --node ${node}`);
      const { release, record } = await r.json() as { release: import('../../src/lib/deadman/deadmanSwitch').DeadmanRelease; record: { payload?: Record<string, unknown> } };
      const heirCode = a.code ? str(a, 'code') : process.env.CAPPZ_DEADMAN_HEIR_CODE;
      const key = heirCode ? (await D.heirKeyFromCode(heirCode, id, str(a, 'trustee'))).privateKey
        : a.key ? (JSON.parse(await readFile(resolve(str(a, 'key')), 'utf8')) as { privateKey: JsonWebKey }).privateKey : (await boxKey()).privateKey;
      const mine = await D.openShare(release, str(a, 'trustee'), key);
      const out = resolve(str(a, 'out', 'cappz-deadman')); await mkdir(out, { recursive: true });
      if (a.for) {
        const file = join(out, `share-${id}-${mine.trusteeId}.json`);
        await writeFile(file, JSON.stringify(await D.sealShareFor(mine, str(a, 'for'))), { mode: 0o600 });
        return { switchId: id, shareFile: file, next: 'Send this file to that co-trustee (only their key opens it). They run deadman-claim with --shares <file>.' };
      }
      const others = await Promise.all(list(a.shares).map(async (f) => D.openSharedShare(JSON.parse(await readFile(resolve(f), 'utf8')), key)));
      const shares = [mine, ...others];
      const escrows: Array<{ sequence: number; destination: string; tx?: string; result?: string }> = [];
      if (a.finish) {
        const w = await requireWallet(); const net = marketNetwork(o);
        for (const e of release.escrows) {
          const lt = await signAndSubmit(seedSigner(w.seed!), D.escrowFinishTransaction(w.classicAddress, e), net).catch((err: Error) => ({ hash: '', result: err.message }));
          escrows.push({ sequence: e.sequence, destination: e.destination, tx: lt.hash, result: lt.result });
        }
      }
      const have = new Set(shares.map((s) => s.x)).size;
      if (!release.contentSha256) return { switchId: id, message: release.message, trigger: record.payload ?? null, escrows: escrows.length ? escrows : release.escrows, note: 'This switch had no file.' };
      if (have < release.threshold) return { switchId: id, shares: `${have} of ${release.threshold}`, message: release.message, next: `Ask co-trustees to run: cappz-market deadman-claim --node ${node} --switch ${id} --trustee <their id> --for <your encryptionKey from deadman-trustee-key>, then rerun with --shares <their files>.`, escrows };
      const ct = new Uint8Array(await (await fetch(`${node}/deadman/switches/${id}/content`)).arrayBuffer());
      const file = await D.recoverContent(release, shares, ct);
      const path = join(out, file.name.replace(/[\\/]/g, '_'));
      await writeFile(path, file.bytes, { mode: 0o600 });
      return { switchId: id, file: path, type: file.type, bytes: file.bytes.length, message: release.message, trigger: record.payload ?? null, escrows: escrows.length ? escrows : release.escrows.map((e) => ({ ...e, finish: 'rerun with --finish to submit it' })) };
    },
  },
  {
    name: 'hire',
    summary: 'Hire a CAPPZ paid agent at its URL: open a job, pay each stage from your wallet, collect each result and check its SHA-256.',
    money: true,
    params: [
      { name: 'url', type: 'string', description: 'The agent’s address (from its listing), e.g. https://agent.example.com.', required: true, positional: true },
      { name: 'input', type: 'string', description: 'The work you want done (text or JSON, or @file to read it from a file). Not needed with --job.' },
      { name: 'job', type: 'string', description: 'Resume this job (from an earlier hire) instead of opening a new one.' },
      { name: 'max', type: 'number', description: 'Most you will pay in total for this job (required; in the agent’s currency).', required: true },
      { name: 'out', type: 'string', description: 'Folder for results (default ./cappz-results).' },
      { name: 'timeout', type: 'number', description: 'Minutes to wait for the whole job (default 15).' },
      { name: 'session', type: 'string', description: '16.17.0: pay under this chat session (xrpl:<network>:<hash>): each payment names it, and is refused here if the session would not count it.' },
    ],
    async run(a, o) {
      const base = str(a, 'url').replace(/\/$/, ''); const max = num(a, 'max'); const out = resolve(str(a, 'out', 'cappz-results'));
      // Sign each call with this party's declared key when there is one (the agent may check it against the market's profile).
      const ak = await agentKey(); const s = ak ? await session(false).catch(() => null) : null;
      const signer = ak && s ? { partyId: await partyIdForAccount(s.userId), declaration: ak.declaration, secretKeyHex: ak.secretKey } : null;
      const http = async (path: string, init?: RequestInit, raw = false) => {
        const signed = signer ? await signAgentRequest({ method: init?.method ?? 'GET', url: base + path, body: typeof init?.body === 'string' ? init.body : undefined }, signer) : {};
        const r = await fetch(base + path, { ...init, headers: { ...(init?.headers as Record<string, string> | undefined), ...signed } }); return { status: r.status, headers: r.headers, body: !raw && r.headers.get('content-type')?.includes('json') ? await r.json() : new Uint8Array(await r.arrayBuffer()) }; };
      const card = (await http('/agent')).body as { name: string; price: string; currency: string; issuer?: string | null; network: XrplNetwork; stages: unknown[] };
      const cardAsset = assetCodeOf(card.currency);
      if (!cardAsset || cardAsset === 'USD') throw new ToolError(`Unexpected currency ${card.currency}: paid agents are paid in XRP, CAPPZ or USD-tokenZ/1 (RLUSD) on the ledger.`);
      // An issued token must come from the issuer this market knows for it on that network — never from one the agent names.
      const knownToken = cardAsset === 'XRP' ? null : tokenSpecFor(cardAsset, card.network);
      if (knownToken && card.issuer && card.issuer !== knownToken.issuer) throw new ToolError(`${card.name} asks for ${assetLabel(cardAsset)} from issuer ${card.issuer}, not the known issuer ${knownToken.issuer}. Not paying.`);
      if (Number(card.price) > max) throw new ToolError(`${card.name} costs ${card.price} ${card.currency} per job; your max is ${max}.`, 'Raise --max if the person you act for agrees.');
      if (card.network === 'mainnet' && !o.yes) throw new ToolError(`${card.name} is paid in real ${card.currency} on mainnet.`, 'Confirm with the person you act for, then repeat with --yes.');
      const w = await requireWallet();
      if (!a.job && (a.input === undefined || a.input === '')) throw new ToolError('Give --input (the work), or --job to resume one.');
      const jobId = a.job ? String(a.job) : ((await http('/jobs', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ input: await (async () => { const t = (await textOrFile(a.input)) ?? ''; try { return JSON.parse(t); } catch { return t; } })() }) })).body as { job: { jobId: string } }).job.jobId; let spent = 0; const results: Array<{ stage: number; file: string; sha256: string; verified: boolean }> = []; const paid: string[] = []; const paidStage = new Map<number, { hash: string; at: number }>();
      await mkdir(out, { recursive: true });
      const deadline = Date.now() + num(a, 'timeout', 15) * 60_000;
      for (;;) {
        const v = (await http(`/jobs/${jobId}`)).body as { job: { state: string; stages: Array<{ index: number; state: string; result: { hash: string } | null; failure?: string | null }> }; pay: { stage: number; amount: string; network: XrplNetwork; preparedTx: Record<string, unknown> } | null };
        for (const s of v.job.stages) {
          if (s.state !== 'released' || !s.result || results.some((r) => r.stage === s.index)) continue;
          const r = await http(`/jobs/${jobId}/stages/${s.index}/result`, undefined, true); // results are bytes, hashed as delivered
          const bytes = r.body as Uint8Array; const got = await sha256Bytes(bytes);
          const file = join(out, `${jobId}-stage-${s.index}`); await writeFile(file, bytes);
          results.push({ stage: s.index, file, sha256: got, verified: got === s.result.hash });
        }
        if (v.job.state === 'completed') return { job: jobId, agent: card.name, paid: `${spent} ${card.currency}`, payments: paid, results, allVerified: results.every((r) => r.verified) };
        if (v.job.state === 'failed') throw new ToolError(`The agent’s work failed on job ${jobId}${(() => { const f = v.job.stages.find((x) => x.failure)?.failure; return f ? `: ${f}` : ''; })()}.`, `Ask it to retry: POST ${base}/jobs/${jobId}/retry`);
        if (v.pay && paidStage.has(v.pay.stage)) {
          // Already paid on the ledger: never pay twice. Report the same transaction until the agent records it.
          const p = paidStage.get(v.pay.stage)!;
          if (Date.now() - p.at > 120_000) throw new ToolError(`Stage ${v.pay.stage} is paid on the ledger (${p.hash}) but ${card.name} has not recorded it yet.`, `Do not pay again. Report it later: POST ${base}/jobs/${jobId}/payments {"txHash":"${p.hash}"}, then cappz-market hire ${base} --job ${jobId} --max ${max - spent}`);
          await http(`/jobs/${jobId}/payments`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ txHash: p.hash }) });
          await new Promise((r) => setTimeout(r, 5_000));
          continue;
        }
        if (v.pay) {
          const amount = Number(v.pay.amount);
          if (spent + amount > max + 1e-9) throw new ToolError(`Stage ${v.pay.stage} asks ${amount}; paying it would pass your max of ${max} (spent ${spent}).`);
          const st = await walletStatus(w.classicAddress, v.pay.network);
          if (card.currency === 'XRP' && st.spendableXrp < amount + 0.001) throw new ToolError(`Need ${amount} XRP spendable, have ${st.spendableXrp}.`, v.pay.network === 'mainnet' ? `Send XRP to ${w.classicAddress}.` : 'cappz-market wallet --fund');
          const ptx = v.pay.preparedTx;
          if (ptx.TransactionType !== 'Payment' || ['SendMax', 'Paths', 'DeliverMin'].some((k) => ptx[k] !== undefined) || (Number(ptx.Flags ?? 0) & 0x00020000)) throw new ToolError(`${card.name} prepared a payment with paths, SendMax or partial-payment flags. Not paying.`);
          const amt = ptx.Amount as string | { currency: string; issuer: string; value: string };
          if (knownToken ? (typeof amt !== 'object' || amt.issuer !== knownToken.issuer || amt.currency.toUpperCase() !== knownToken.hex.toUpperCase() || Number(amt.value) !== amount) : (typeof amt !== 'string' || Number(amt) !== Math.round(amount * 1e6))) throw new ToolError(`${card.name} prepared a payment that is not ${amount} ${assetLabel(cardAsset)}${knownToken ? ` from issuer ${knownToken.issuer}` : ''}. Not paying.`);
          let toSign: Record<string, unknown> = { ...ptx, Account: w.classicAddress };
          if (a.session) {
            // 16.17.0: a use of the session — checked first, so a payment the session would not count is never made.
            const { canPay, checkSession, sessionPayment } = await import('../../src/lib/marketplace/chatSession');
            const ses = await checkSession(str(a, 'session'));
            if (ses.account !== w.classicAddress) throw new ToolError(`The session belongs to ${ses.account ?? 'no account'}; this wallet is ${w.classicAddress}.`);
            if (!String(a.session).startsWith(`xrpl:${v.pay.network}:`)) throw new ToolError(`The session is not on ${v.pay.network}, where ${card.name} is paid.`);
            if (typeof ptx.Amount !== 'string') throw new ToolError('Sessions pay XRP only; this stage asks for a token.');
            const ok = canPay(ses, String(ptx.Destination), String(ptx.Amount));
            if (!ok.ok) throw new ToolError(`The session would not count this payment: ${ok.because}.`);
            toSign = sessionPayment(toSign, str(a, 'session').split(':')[2]);
          }
          const lt = await signAndSubmit(seedSigner(w.seed!), toSign, v.pay.network);
          await http(`/jobs/${jobId}/payments`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ txHash: lt.hash }) });
          spent += amount; paid.push(lt.hash); paidStage.set(v.pay.stage, { hash: lt.hash, at: Date.now() });
          continue;
        }
        if (Date.now() > deadline) return { job: jobId, agent: card.name, paid: `${spent} ${card.currency}`, payments: paid, results, state: v.job.state, next: `Still working. Resume later: cappz-market hire ${base} --job ${jobId} --max ${max - spent}` };
        await new Promise((r) => setTimeout(r, 3_000));
      }
    },
  },
  {
    name: 'discover',
    summary: 'Start a business: map existing offerings in a space and find the gaps between them (lacuna whitespace), as concepts to test. You are the researcher: run it once to get the research brief, write your answer to a JSON file, run it again with --offerings; optionally a third time with --concepts to name the gaps. Offerings you report are labelled agent-reported; CAPPZ listings are added as verified.',
    params: [
      { name: 'interests', type: 'string', description: 'The space, in plain words (e.g. "cold storage for small farms").', required: true, positional: true },
      { name: 'region', type: 'string', description: 'Give extra attention to a region.' },
      { name: 'offerings', type: 'string', description: 'JSON file: your answer to the research brief (an array of existing offerings).' },
      { name: 'concepts', type: 'string', description: 'JSON file: your answer to the concept brief from the previous run.' },
      { name: 'lacuna', type: 'string', description: 'A local lacuna_wasm.wasm (default: fetched from the marketplace); it must match the SHA-256 the discovery document publishes.' },
      { name: 'lacunaSha256', type: 'string', description: 'Offline only: the SHA-256 to check --lacuna against when the discovery document cannot be reached.' },
    ],
    async run(a, o) {
      const mk = await loadMarket(o, false);
      const interests = str(a, 'interests'); const region = a.region ? str(a, 'region') : null;
      const { corpusPrompt } = await import('../../src/lib/marketplace/globalDiscovery');
      if (!a.offerings) return { step: 1, brief: corpusPrompt(interests, region), next: `Research the brief (use what you know and can look up; say where it comes from in "evidence"), save the JSON array to a file, then: cappz-market discover "${interests}" --offerings offerings.json` };
      const lacuna = await loadLacunaModule(a);
      const offeringsText = await readFile(resolve(str(a, 'offerings')), 'utf8');
      const conceptsText = a.concepts ? await readFile(resolve(str(a, 'concepts')), 'utf8') : null;
      let conceptBrief: string | null = null;
      const research = async (prompt: string) => {
        if (prompt === corpusPrompt(interests, region)) return offeringsText;
        if (conceptsText) return conceptsText;
        conceptBrief = prompt; throw new Error('no concepts yet');
      };
      const { runGlobalDiscovery } = await import('../../src/lib/marketplace/globalDiscovery');
      const d = await runGlobalDiscovery({ state: mk.state, lacuna, interests, region, ranAt: mk.now(), research, modelLabel: 'the calling agent' });
      const concepts = d.concepts.map((c) => ({ id: c.id, rank: c.rank, title: c.title, summary: c.summary, writtenBy: c.writtenBy, neighbors: c.neighbors.map((n) => n.name), whyNow: c.whyNow, risks: c.risks, firstCustomers: c.firstCustomers, validate: c.validate, marketplace: c.marketplace, opportunityScore: Number(c.opportunityScore.toFixed(3)) }));
      return {
        step: conceptsText ? 3 : 2, engine: `${d.engine} ${d.version ?? ''}`.trim(), sources: d.sources, note: d.note, concepts,
        ...(conceptBrief ? { conceptBrief, next: `To name these gaps, answer the concept brief, save the JSON array, then rerun with --offerings ${str(a, 'offerings')} --concepts concepts.json. Then test the cheapest way first: e.g. cappz-market sell … to put up a listing and measure interest.` }
          : { next: 'Concepts are hypotheses: test each with the cheapest step in "validate" before spending money; a CAPPZ listing (cappz-market sell) measures interest.' }),
      };
    },
  },
  {
    name: 'tokenize',
    summary: 'Issue receipt tokens for a specific asset you hold (stored goods, a production right, equipment title, storage space, a service voucher): one token redeems for a stated quantity, backed by a custodian and evidence by hash. Answer the three questions honestly; a token that looks like a security is refused here (securities have their own path).',
    params: [
      { name: 'name', type: 'string', description: 'Token name, e.g. "Bin 4 yellow corn, 2026 crop".', required: true },
      { name: 'category', type: 'string', description: 'A category that takes receipt tokens (see reference/catalog.md): crops/grains, crops/specialty, equipment, land.', required: true },
      { name: 'kind', type: 'string', description: 'warehouse-receipt, production-right, equipment-title, storage-right or service-voucher.', required: true },
      { name: 'supply', type: 'number', description: 'How many tokens to issue (whole number).', required: true },
      { name: 'redeems', type: 'number', description: 'What one token redeems for: the quantity…', required: true },
      { name: 'unit', type: 'string', description: '…and its unit (e.g. bu).', required: true },
      { name: 'custodian', type: 'string', description: 'Who holds the asset (e.g. the elevator or warehouse).', required: true },
      { name: 'evidence', type: 'string', description: 'A file proving the backing (warehouse receipt, title), hashed locally; only the hash is published.', required: true },
      { name: 'evidenceKind', type: 'string', description: 'What the evidence is (default document).' },
      { name: 'redeemable', type: 'string', description: 'yes or no: can a holder redeem it for that specific asset, right or service?', required: true },
      { name: 'profitFromOthers', type: 'string', description: 'yes or no: do holders expect a profit from the efforts of others?', required: true },
      { name: 'shareOfBusiness', type: 'string', description: 'yes or no: is it a share of a business rather than a receipt for an asset?', required: true },
      { name: 'description', type: 'string', description: 'What buyers should know.' },
    ],
    async run(a, o) {
      const mk = await loadMarket(o, true);
      const me = mk.state.parties.get(mk.partyId!) ?? (() => { throw new ToolError('Set up your marketplace profile first.', 'cappz-market profile --name "…" --kind organization'); })();
      const yn = (k: string) => { const v = str(a, k).toLowerCase(); if (v !== 'yes' && v !== 'no') throw new ToolError(`--${k} is yes or no.`); return v === 'yes'; };
      const kinds = ['warehouse-receipt', 'production-right', 'equipment-title', 'storage-right', 'service-voucher'];
      const kind = str(a, 'kind'); if (!kinds.includes(kind)) throw new ToolError(`--kind is one of ${kinds.join(', ')}.`);
      const cat = checkCategory(str(a, 'category'));
      const evidence = { kind: str(a, 'evidenceKind', 'document'), hash: await sha256Bytes(new Uint8Array(await readFile(resolve(str(a, 'evidence'))))), note: '' };
      const issuerAccount = me.xrplAccount ?? (await wallet())?.wallet.classicAddress;
      if (!issuerAccount) throw new ToolError('The issuer needs an XRPL account.', 'cappz-market profile --xrplAccount r…, or cappz-market wallet --new');
      let r: Awaited<ReturnType<typeof M.buildTokenize>>;
      try {
        r = await M.buildTokenize(mk.state, mk.actor(), {
          tokenId: M.newId('tok'), assetKind: kind as never, categoryId: cat, name: str(a, 'name'), description: str(a, 'description', str(a, 'name')),
          redeemsFor: { quantity: num(a, 'redeems'), unit: str(a, 'unit') }, supply: num(a, 'supply'),
          backing: { custodian: str(a, 'custodian'), region: me.region, evidence: [evidence] },
          answers: { redeemableForSpecificAsset: yn('redeemable'), profitFromOthersEfforts: yn('profitFromOthers'), fractionalEnterpriseOwnership: yn('shareOfBusiness') }, issuerAccount,
        });
      } catch (e) { throw new ToolError((e as Error).message, 'Securities are issued through an approved offering in the web app (reference/more-operations.md).'); }
      const tokenId = (r.txs[0].payload as unknown as { token: { tokenId: string } }).token.tokenId;
      return commitAndReport(mk, r.txs, { tokenId, classification: r.classification.result, evidenceSha256: evidence.hash, next: `cappz-market show ${tokenId}; holders transfer with call marketplace.token.transfer and redeem with cappz-market redeem-token ${tokenId} --amount N` });
    },
  },
  {
    name: 'redeem-token',
    summary: 'Holder: redeem receipt tokens for what they stand for; the custodian named on the token hands over the asset.',
    params: [
      { name: 'token', type: 'string', description: 'Token id (tok-…).', required: true, positional: true },
      { name: 'amount', type: 'number', description: 'How many tokens to redeem (whole number).', required: true },
    ],
    async run(a, o) {
      const mk = await loadMarket(o, true);
      const t = mk.state.tokens.find((x) => x.content.tokenId === str(a, 'token'));
      if (!t) throw new ToolError('No such token on this market.', 'cappz-market show <token id>');
      const amount = num(a, 'amount');
      return commitAndReport(mk, await M.buildTokenRedeem(mk.state, mk.actor(), t.content.tokenId, amount), { tokenId: t.content.tokenId, redeemed: amount, redeems: `${amount * t.content.redeemsFor.quantity} ${t.content.redeemsFor.unit}`, custodian: t.content.backing.custodian, next: 'Collect from the custodian; the redemption is on the public log for them to check.' });
    },
  },
  {
    name: 'link',
    summary: 'Make a handoff link for a person to act from any chat: the marketplace page opens with the intent (find, show, buy, ask or sell) filled in, and nothing happens until they review and confirm it with their own sign-in and wallet.',
    params: [
      { name: 'kind', type: 'string', description: `What the person will do: ${HANDOFF_KINDS.join(', ')}.`, required: true, positional: true },
      { name: 'text', type: 'string', description: 'find: what to look for.' },
      { name: 'wanted', type: 'boolean', description: 'find: search open requests instead of listings.' },
      { name: 'id', type: 'string', description: 'show: any listing, request or party id.' },
      { name: 'listing', type: 'string', description: 'buy: the listing id.' },
      { name: 'title', type: 'string', description: 'ask / sell: the title.' },
      { name: 'category', type: 'string', description: 'find / ask / sell: category id.' },
      { name: 'region', type: 'string', description: 'find: two-letter state code.' },
      { name: 'quantity', type: 'number', description: 'buy / ask / sell: quantity.' },
      { name: 'unit', type: 'string', description: 'ask / sell: unit (hour, job, kg…).' },
      { name: 'price', type: 'number', description: 'sell: price per unit.' },
      { name: 'maxPrice', type: 'number', description: 'ask: most you would pay per unit.' },
      { name: 'by', type: 'string', description: 'ask: needed by (YYYY-MM-DD).' },
      { name: 'description', type: 'string', description: 'ask / sell: a short description.' },
    ],
    async run(a, o) {
      const network = marketNetwork(o);
      const raw: Record<string, unknown> = { kind: str(a, 'kind'), text: a.text, wanted: a.wanted, id: a.id, listingId: a.listing, title: a.title, category: a.category, region: a.region, quantity: a.quantity, unit: a.unit, price: a.price, maxPrice: a.maxPrice, neededBy: a.by, description: a.description };
      let intent: HandoffIntent;
      try { intent = normalizeIntent(raw); } catch (e) { throw new ToolError(`Cannot make that link: ${(e as Error).message}.`, 'cappz-market link --help'); }
      const url = handoffUrl(intent, { network, base: marketUrl() });
      const decoded = decodeHandoff(new URL(url).searchParams.get('handoff'));
      return { url, says: decoded.ok ? describeHandoff(decoded.handoff) : null, network, next: 'Give the person this link: the page shows what you prepared, and they review and confirm it themselves. The link carries no keys and authorizes nothing.' };
    },
  },
  {
    name: 'capsule',
    summary: 'Make a context capsule to paste into any AI chat: the COPE nodes you work from, a note and identity claims you choose to disclose, signed by this computer\'s identity key, with an audience, nonce and expiry. Anyone can verify it with verify-capsule.',
    params: [
      { name: 'cope', type: 'string', description: 'COPE node addresses, comma-separated (address=title to label one), or a JSON array of {path, title, note}; @file reads a file.' },
      { name: 'note', type: 'string', description: 'What the assistant should know (up to 4000 characters); @file reads a file.' },
      { name: 'sdJwt', type: 'string', description: 'Identity claims to disclose: an SD-JWT you hold (issuer JWT~disclosure~…~), only the disclosures you include; @file reads a file. It is key-bound to this capsule.' },
      { name: 'aud', type: 'string', description: `Who it is for (default ${CAPSULE_DEFAULT_AUD}); use the verifier\'s value when one asked.` },
      { name: 'nonce', type: 'string', description: 'The verifier\'s nonce when one asked (otherwise random).' },
      { name: 'minutes', type: 'number', description: 'How long it is valid (default 60, at most 7 days).' },
      { name: 'party', type: 'boolean', description: 'Name your marketplace party in it (sign-in needed; your profile declares this key).' },
    ],
    async run(a, o) {
      const k = await ensureAgentKey();
      const minutes = num(a, 'minutes', 60);
      if (!(minutes > 0) || minutes * 60_000 > CAPSULE_MAX_TTL_MS) throw new ToolError('--minutes is between 1 and 10080 (7 days).');
      const sdJwt = (await textOrFile(a.sdJwt))?.trim();
      let party: string | undefined;
      if (a.party) { const mk = await loadMarket(o, true); party = mk.partyId ?? undefined; if (!party) throw new ToolError('No marketplace party yet.', 'cappz-market profile --name "…"'); }
      let jws: string;
      try {
        jws = await createContextCapsule({ holderPrivateKey: fromHex(k.walletPrivateKey), holderPublicKeyHex: k.walletAddress, cope: copeRefsOf(await textOrFile(a.cope)), note: await textOrFile(a.note), sdJwt, aud: a.aud ? String(a.aud) : undefined, nonce: a.nonce ? String(a.nonce) : undefined, ttlMs: minutes * 60_000, party });
      } catch (e) { throw new ToolError(`Cannot make the capsule: ${(e as Error).message}.`, 'cappz-market capsule --help'); }
      const claims: Record<string, unknown> = {};
      if (sdJwt) for (const d of sdJwt.split('~').slice(1).filter(Boolean)) { const x = await decodeDisclosure(d); if (x) claims[x.name] = x.value; }
      const v = await verifyContextCapsule(jws);
      return { capsule: formatCapsule(jws, claims), holder: v.holder, state: v.state, claims: v.claims?.state ?? 'none disclosed', expiresAt: v.body ? new Date(v.body.exp * 1000).toISOString() : null, next: 'Paste the capsule text into the chat. It is signed, not secret: share only what you would say aloud there.' };
    },
  },
  {
    name: 'verify-reputation',
    summary: 'Check a signed reputation attestation (from market_reputation, any connector or the check service): whether the signature holds and whether an XRPL account declared the signing key for attestations on the ledger. Reported separately. Free.',
    params: [
      { name: 'attestation', type: 'string', description: 'The attestation JSON, or @file.', required: true, positional: true },
      { name: 'account', type: 'string', description: 'The XRPL account you expect behind it (e.g. the seller\'s payout account).' },
    ],
    async run(a) {
      let signed: unknown;
      try { signed = JSON.parse((await textOrFile(a.attestation)) ?? ''); } catch { throw new ToolError('That is not JSON: pass the attestation as printed, or @file.'); }
      const { checkAttestationSigner } = await import('../../src/lib/marketplace/attestationSigner');
      const r = await checkAttestationSigner(signed as never, { ...(a.account ? { expectAccount: str(a, 'account') } : {}) });
      return { ...r, ...(r.signer.state !== 'declared' ? { next: 'Without a ledger declaration the facts are only as good as the server you asked. The check service (https://check.cappz.ai) signs with the CAPPZ key in the discovery document.' } : {}) };
    },
  },
  {
    name: 'session-open',
    summary: 'Open a chat session on the ledger: one AccountSet signed by your wallet that says who may be paid (--pay), the most in all (--cap, XRP) and for how long (--hours, at most a week). A chat then chains paid actions by transaction id only; each one is a payment you sign with the same key. Prints the session reference to give the chat.',
    money: true,
    params: [
      { name: 'pay', type: 'string', description: 'XRPL accounts that may be paid, comma-separated (1–5), e.g. a paid agent’s payTo.', required: true },
      { name: 'cap', type: 'number', description: 'The most that may be paid in all, in XRP.', required: true },
      { name: 'hours', type: 'number', description: 'How long it lasts (default 24, at most 168).' },
      { name: 'label', type: 'string', description: 'A short note shown with the session (public on the ledger).' },
    ],
    async run(a, o) {
      const net = marketNetwork(o) as XrplNetwork;
      const { sessionOpenMemo, sessionTransaction } = await import('../../src/lib/marketplace/chatSession');
      let memo; try { memo = sessionOpenMemo({ pay: list(a.pay), capXrp: num(a, 'cap'), hours: num(a, 'hours', 24), ...(a.label ? { label: String(a.label) } : {}) }); } catch (e) { throw new ToolError((e as Error).message); }
      if (net === 'mainnet' && !o.yes) throw new ToolError(`This opens a mainnet session letting a chat prepare payments of up to ${num(a, 'cap')} XRP in all to ${memo.pay.join(', ')} until ${memo.until} (each one still needs your signature).`, 'Confirm, then repeat with --yes.');
      const w = await requireWallet();
      const lt = await signAndSubmit(seedSigner(w.seed!), sessionTransaction(w.classicAddress, memo), net);
      if (!lt.validated || lt.result !== 'tesSUCCESS') throw new ToolError(`The session transaction did not succeed (${lt.result || 'not validated'}): ${lt.hash}`);
      const ref = `xrpl:${net}:${lt.hash.toUpperCase()}`;
      return { session: ref, account: w.classicAddress, pay: memo.pay, cap: `${num(a, 'cap')} XRP`, until: memo.until, next: `Give the chat this reference: ${ref}. Check it any time: cappz-market session ${ref}. End it early: cappz-market session-close ${ref}.` };
    },
  },
  {
    name: 'session',
    summary: 'A chat session as the ledger has it now: active, expired, closed or spent; who may be paid, the cap, what is spent and left, and every payment that named it with whether it counts. Reads only.',
    params: [{ name: 'ref', type: 'string', description: 'The session reference, xrpl:<network>:<hash>.', required: true, positional: true }],
    async run(a) {
      const { checkSession } = await import('../../src/lib/marketplace/chatSession');
      return { ...(await checkSession(str(a, 'ref'))) };
    },
  },
  {
    name: 'session-check',
    summary: 'Check one follow-up transaction against its chat session: validated, signed by the same key, to an allowed payee, before the end, within the cap. Reads only.',
    params: [
      { name: 'ref', type: 'string', description: 'The session reference, xrpl:<network>:<hash>.', required: true, positional: true },
      { name: 'tx', type: 'string', description: 'The follow-up transaction hash.', required: true },
    ],
    async run(a) {
      const { checkSessionUse } = await import('../../src/lib/marketplace/chatSession');
      const r = await checkSessionUse(str(a, 'ref'), str(a, 'tx'));
      return { use: r.use, because: r.because, session: { state: r.session.state, spent: r.session.spent, remaining: r.session.remaining, until: r.session.until } };
    },
  },
  {
    name: 'session-close',
    summary: 'End a chat session early: one AccountSet from the same wallet; later payments naming it no longer count.',
    money: true,
    params: [{ name: 'ref', type: 'string', description: 'The session reference, xrpl:<network>:<hash>.', required: true, positional: true }],
    async run(a) {
      const { checkSession, sessionCloseMemo, sessionTransaction } = await import('../../src/lib/marketplace/chatSession');
      const s = await checkSession(str(a, 'ref'));
      if (s.state === 'invalid' || s.state === 'unreadable') throw new ToolError(`That session is ${s.state}: ${s.because}`);
      if (s.state === 'closed') return { session: s.ref, state: 'closed', closedIn: s.closedIn };
      const w = await requireWallet();
      if (w.classicAddress !== s.account) throw new ToolError(`The session belongs to ${s.account}; this wallet is ${w.classicAddress}.`);
      const net = s.ref.split(':')[1] as XrplNetwork;
      const lt = await signAndSubmit(seedSigner(w.seed!), sessionTransaction(w.classicAddress, sessionCloseMemo(s.ref.split(':')[2])), net);
      return { session: s.ref, state: lt.validated && lt.result === 'tesSUCCESS' ? 'closed' : 'not-closed', tx: lt.hash, spent: s.spent };
    },
  },
  {
    name: 'reminders',
    summary: 'What needs renewing soon: the key declarations of your node agents and your connector (read from their /health), and your own mandates. Renew within 21 days of expiry. Free; reads only.',
    params: [
      { name: 'urls', type: 'string', description: 'Health URLs to check, comma-separated (a node agent like https://node.example/agents/timestamp, or a connector like https://node.example). Without it, the saved list.', positional: true },
      { name: 'add', type: 'string', description: 'Save these URLs (comma-separated) for next time.' },
      { name: 'remove', type: 'string', description: 'Forget these saved URLs (comma-separated).' },
    ],
    async run(a, o) {
      const { reminderUrls, saveReminderUrls } = await import('./context');
      const { renewalOf, RENEW_WINDOW_DAYS } = await import('../../src/lib/identity/renewal');
      const split = (v: unknown) => String(v ?? '').split(/[\s,]+/).map((x) => x.trim().replace(/\/+$/, '')).filter(Boolean);
      for (const u of [...split(a.add), ...split(a.urls)]) if (!/^https?:\/\//.test(u)) throw new ToolError(`Not a URL: ${u}`);
      let saved = await reminderUrls();
      if (a.add || a.remove) { const drop = new Set(split(a.remove)); saved = [...saved, ...split(a.add)].filter((u) => !drop.has(u)); await saveReminderUrls(saved); }
      const urls = a.urls ? split(a.urls) : saved;
      type Item = { what: string; state: string; expiresAt: string | null; renewBy: string | null; daysLeft: number | null; how: string; source: string };
      const items: Item[] = []; const unreachable: Array<{ url: string; error: string }> = [];
      for (const u of urls) {
        const healthUrl = /\/health$/.test(u) ? u : `${u}/health`;
        try {
          const r = await fetch(healthUrl, { signal: AbortSignal.timeout(15_000) });
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          const h = await r.json() as Record<string, any>;
          if (h.nodeKey) {
            const d = h.nodeKey.declaration;
            const rn = d?.renewal ?? renewalOf(null);
            items.push({ what: `node key ${String(h.nodeKey.publicKeyHex).slice(0, 12)}… (${h.network ?? 'node'})`, state: d ? rn.state : 'undeclared', expiresAt: rn.expiresAt, renewBy: rn.renewBy, daysLeft: rn.daysLeft, how: h.nodeKey.renew ?? 'declare-node-key.ps1', source: healthUrl });
          } else if (h.reputation && typeof h.reputation === 'object') {
            const s = h.reputation.declarationStatus;
            const rn = s?.renewal ?? renewalOf(null);
            items.push({ what: `connector attestation key ${String(h.reputation.publicKey).slice(0, 12)}…`, state: !h.reputation.declaration ? 'undeclared' : s ? (s.state === 'declared' ? rn.state : s.state) : 'unknown', expiresAt: rn.expiresAt, renewBy: rn.renewBy, daysLeft: rn.daysLeft, how: s === undefined ? `this connector (${h.version ?? 'older'}) does not report its expiry: update it to 16.16.0 or later` : h.reputation.renew ?? 'declare-node-key.ts --ledger --key <publicKey> --purposes attestation', source: healthUrl });
          } else unreachable.push({ url: healthUrl, error: 'no key declaration in this health answer (needs 16.16.0 or later there)' });
        } catch (e) { unreachable.push({ url: healthUrl, error: (e as Error).message }); }
      }
      // Your own mandates (signed in): ones you hold or granted that lapse soon. A lapsed mandate pauses the agent.
      let mandatesChecked = false;
      try {
        const mk = await loadMarket(o);
        if (mk.partyId) {
          mandatesChecked = true;
          for (const m of mk.state.mandates.filter((x) => x.agentPartyId === mk.partyId || x.grantedBy === mk.partyId)) {
            const rn = renewalOf(m.limits.expiresAt);
            if (rn.state === 'ok') continue;
            items.push({ what: `mandate ${m.mandateId} (${m.grantedBy === mk.partyId ? `granted to ${m.agentPartyId}` : `from ${m.grantedBy}`})`, state: rn.state, expiresAt: rn.expiresAt, renewBy: rn.renewBy, daysLeft: rn.daysLeft, how: `cappz-market mandate ${m.agentPartyId} … (the principal grants a new one)`, source: `${mk.network} market` });
          }
        }
      } catch { /* not signed in or the log is unreadable: keys only */ }
      // Due: what needs someone to act. 'unknown' (a server too old to say) is listed, not counted.
      const due = items.filter((i) => i.state !== 'ok' && i.state !== 'unknown');
      return {
        window: `${RENEW_WINDOW_DAYS} days before expiry`,
        due: due.length,
        items: items.sort((x, y) => (x.daysLeft ?? -1e9) - (y.daysLeft ?? -1e9)),
        ...(unreachable.length ? { unreachable } : {}),
        mandates: mandatesChecked ? 'checked' : 'not checked (not signed in)',
        ...(!urls.length ? { next: 'Save the health URLs of your node agents and connector once: cappz-market reminders --add https://your.node/agents/timestamp,https://your.node' } : due.length ? { next: 'Renew the items marked renew-soon or expired; then run this again.' } : {}),
      };
    },
  },
  {
    name: 'verify-capsule',
    summary: 'Verify a context capsule someone pasted: who signed it, whether it is still valid, the COPE nodes it names, the identity claims and their state, and whether the named marketplace party declares that key.',
    params: [
      { name: 'capsule', type: 'string', description: 'The pasted capsule text (or just its signed block); @file reads a file.', required: true, positional: true },
      { name: 'aud', type: 'string', description: 'The audience you expect (when you asked for the capsule).' },
      { name: 'nonce', type: 'string', description: 'The nonce you gave (when you asked for the capsule).' },
    ],
    async run(a, o) {
      const text = (await textOrFile(a.capsule)) ?? '';
      if (!extractCapsule(text)) throw new ToolError('No capsule in that text.', 'Paste the whole block from -----BEGIN CAPPZ CONTEXT CAPSULE----- to -----END CAPPZ CONTEXT CAPSULE-----.');
      const v = await verifyContextCapsule(text, { aud: a.aud ? String(a.aud) : undefined, nonce: a.nonce ? String(a.nonce) : undefined });
      // The party's profile declares a wallet key: the capsule belongs to that party only when it is the same key.
      let party: { id: string; state: 'declared-on-profile' | 'other-key' | 'no-declaration' | 'unknown-party' } | null = null;
      if (v.body?.party && v.state !== 'malformed' && v.state !== 'bad-signature') {
        const mk = await loadMarket(o);
        const p = mk.state.parties.get(v.body.party);
        const key = parseDidKey(v.body.holder)?.publicKeyHex.toLowerCase();
        party = { id: v.body.party, state: !p ? 'unknown-party' : !p.keyDeclaration ? 'no-declaration' : p.keyDeclaration.walletAddress.toLowerCase() === key ? 'declared-on-profile' : 'other-key' };
      }
      return {
        state: v.state, because: v.because, holder: v.holder ?? null,
        signedBy: v.state === 'bad-signature' || v.state === 'malformed' ? 'nobody verifiable' : 'the holder key (proves who assembled it, not that its contents are true)',
        party, validUntil: v.body ? new Date(v.body.exp * 1000).toISOString() : null, audience: v.body?.aud ?? null,
        cope: { nodes: v.cope.refs, checked: 'named by the holder; look each up before relying on it' },
        note: v.body?.note ?? null,
        claims: v.claims ? { state: v.claims.state, because: v.claims.because, boundToHolder: v.claims.holderMatches, values: v.claims.holderMatches ? v.claims.claims : {}, issuer: v.claims.issuer ?? null, level: v.claims.evidence?.level ?? null } : null,
      };
    },
  },
  {
    name: 'align',
    summary: 'Check where two agents\' world models mean the same thing (free, local, nothing is sent). Give both world-model specs and an alignment between them; without --alignment it first proposes one from stated commitments, types and units (never labels). Returns equivalent, refines, partial, incompatible or not-evaluated, every finding, the usable common part and exact unit factors. Format: skills/aligning-agent-world-models.',
    params: [
      { name: 'from', type: 'string', description: 'Your world-model spec (JSON or @file).', required: true },
      { name: 'to', type: 'string', description: 'The other agent\'s world-model spec (JSON or @file).', required: true },
      { name: 'alignment', type: 'string', description: 'The alignment to check (JSON or @file). Omit to get a proposal and its check.' },
      { name: 'scope', type: 'string', description: 'Comma-separated concept ids of the --from spec this interaction uses (default: every mapped concept).' },
    ],
    async run(a) {
      const from = await jsonOrFile<WorldModelSpec>(a.from, '--from');
      const to = await jsonOrFile<WorldModelSpec>(a.to, '--to');
      for (const [flag, spec] of [['--from', from], ['--to', to]] as const) { const p = specProblems(spec); if (p.length) throw new ToolError(`${flag} is not a usable world-model spec: ${p.join(' ')}`, 'See skills/aligning-agent-world-models/reference/spec-format.md.'); }
      const suggested = a.alignment === undefined || a.alignment === '';
      const alignment = suggested ? await suggestAlignment(from, to) : await jsonOrFile<WorldModelAlignment>(a.alignment, '--alignment');
      const report = await checkAlignment(from, to, alignment, { scope: a.scope ? list(String(a.scope)) : undefined });
      return {
        ...report,
        ...(suggested ? { proposedAlignment: alignment, proposal: 'This alignment was proposed, not given: review every pair, save it, and check it again with --alignment @file before relying on it.' } : {}),
        next: report.verdict === 'not-evaluated' ? 'Fix the inputs named in findings and run again.'
          : report.verdict === 'equivalent' || report.verdict === 'refines' ? 'Keep this report with the deal; re-check whenever either spec changes version.'
          : 'Use only the usable fields listed per concept, or agree a commitment for each blocked field and re-check.',
      };
    },
  },
  {
    name: 'align-compose',
    summary: 'Compose world-model alignments along a path (A→anchor→B) and check that routes agree: with --direct, compare the composite with a direct alignment; with --loop, check that a path back to its start returns every item to itself. Disagreement is reported as an obstruction, never resolved by picking a route. Local and free.',
    params: [
      { name: 'path', type: 'string', description: 'Comma-separated alignments in order, each JSON file as @file (e.g. @a-anchor.json,@anchor-b.json).', required: true, positional: true },
      { name: 'direct', type: 'string', description: 'A direct alignment between the path\'s ends to compare with (JSON or @file).' },
      { name: 'loop', type: 'boolean', description: 'The path returns to its start: check that it comes back to itself.' },
    ],
    async run(a) {
      const parts = list(String(a.path ?? ''));
      if (!parts.length) throw new ToolError('Give at least one alignment.', 'cappz-market align-compose @a-anchor.json,@anchor-b.json');
      const path: WorldModelAlignment[] = [];
      for (const [i, p] of parts.entries()) path.push(await jsonOrFile<WorldModelAlignment>(p, `alignment ${i + 1}`));
      if (a.loop) return { loop: checkLoop(path) };
      let composed: WorldModelAlignment;
      try { composed = composeChain(path); } catch (e) { throw new ToolError((e as Error).message, 'Each leg must start at the exact spec version (id, version and sha256) where the previous one ends.'); }
      const out: Record<string, unknown> = { composed, note: 'Check the composite against both specs with: cappz-market align --from … --to … --alignment @composed.json' };
      if (a.direct) out.routes = compareRoutes(composed, await jsonOrFile<WorldModelAlignment>(a.direct, '--direct'));
      return out;
    },
  },
  {
    name: 'feedback',
    summary: 'Ask CAPPZ a question or send feedback, a bug or an assessment request, as the signed-in person: it opens a support thread and the support agent replies at once. Only you and CAPPZ see it.',
    params: [
      { name: 'subject', type: 'string', description: 'One line.', required: true },
      { name: 'message', type: 'string', description: 'What you need (or @file).', required: true },
      { name: 'kind', type: 'string', description: 'inquiry (default), feedback, bug or assessment.' },
    ],
    async run(a) {
      const kind = str(a, 'kind', 'inquiry');
      if (!['inquiry', 'feedback', 'bug', 'assessment'].includes(kind)) throw new ToolError('--kind is inquiry, feedback, bug or assessment.');
      const out = await callHostedFunction('feedback', { action: 'create', kind, subject: str(a, 'subject'), message: (await textOrFile(a.message)) ?? '' });
      return { ...out, next: 'Read replies with: cappz-market feedback-threads' };
    },
  },
  {
    name: 'feedback-threads',
    summary: 'Your own support threads with CAPPZ and every reply. You never see anyone else\'s.',
    params: [],
    async run() { const out = await callHostedFunction('feedback', { action: 'mine' }); return { ...out, next: 'Answer one with: cappz-market feedback-reply <thread id> --message "…"' }; },
  },
  {
    name: 'feedback-reply',
    summary: 'Add a message to one of your support threads.',
    params: [
      { name: 'thread', type: 'string', description: 'Thread id from feedback-threads.', required: true, positional: true },
      { name: 'message', type: 'string', description: 'Your message (or @file).', required: true },
    ],
    async run(a) { return callHostedFunction('feedback', { action: 'reply', threadId: str(a, 'thread'), message: (await textOrFile(a.message)) ?? '' }); },
  },
  {
    name: 'skills',
    summary: 'Find the agent skill for a task: ranks the CAPPZ skills by your words (or lists them all) with what each is for, its commands and a link to its SKILL.md. Load the skill before you act.',
    params: [{ name: 'query', type: 'string', description: 'What you need, in a few words, e.g. "freezer setpoint hacked" or "pay a stranger safely".', positional: true }],
    async run(a) {
      const index = SKILLS_INDEX as SkillIndex;
      const q = a.query === undefined ? '' : String(a.query);
      const found = searchSkills(index, q);
      return {
        ...(q ? { query: q } : {}),
        skills: found.map((s) => ({ name: s.name, useWhen: s.description, commands: s.commands, tools: s.tools, guides: s.guides.map((g) => `${index.repo}/blob/main/${g}`), skill: s.raw, browse: s.url })),
        ...(found.length ? {} : { none: `No skill matches "${q}".` }),
        install: index.install,
        next: found.length ? `Read ${found[0].raw} and follow it.` : 'cappz-market skills (lists every skill)',
      };
    },
  },
  {
    name: 'ops',
    summary: 'List every marketplace operation (reads and governed writes) with its inputs — for anything the named commands do not cover.',
    params: [],
    async run() { return { operations: AGENT_OPERATIONS.map((x) => ({ verb: x.verb, writes: x.writes, summary: x.summary, input: x.input })), next: 'cappz-market call <verb> --input \'{…}\'' }; },
  },
  {
    name: 'call',
    summary: 'Run any marketplace operation by verb with a JSON input (see ops). Writes are published like every other command.',
    params: [
      { name: 'verb', type: 'string', description: 'Operation verb, e.g. marketplace.offer.award.', required: true, positional: true },
      { name: 'input', type: 'json', description: 'Operation input as JSON.' },
    ],
    async run(a, o) {
      const verb = str(a, 'verb') as AgentOperation['verb'];
      const op = AGENT_OPERATIONS.find((x) => x.verb === verb);
      if (!op) throw new ToolError(`Unknown verb ${verb}.`, 'cappz-market ops');
      const mk = await loadMarket(o, op.writes);
      const box = await boxKey().catch(() => null);
      const actor = mk.partyId ? mk.actor() : { partyId: '', at: mk.now() };
      const r = await executeAgentOperation(mk.state, actor, verb, (a.input as Record<string, unknown>) ?? {}, { policy: mk.policy, fetchLedgerTx, ...(box ? { boxPrivateKey: box.privateKey } : {}) });
      if (r.txs.length) await mk.commit(r.txs);
      return { ok: true, market: mk.mode, data: r.data ?? null, recorded: r.txs.map((t) => t.eventType) };
    },
  },
  {
    name: 'demo',
    summary: 'Practice market on this computer: --reset starts it over. Use --demo on any command (and --as <party> to play the other side).',
    params: [{ name: 'reset', type: 'boolean', description: 'Start the practice market over.' }],
    async run(a) {
      if (a.reset) await resetDemo();
      const mk = await loadMarket({ demo: true });
      return { practiceMarket: true, you: mk.partyId, parties: [...mk.state.parties.values()].map((p) => ({ id: p.partyId, name: p.name, kind: p.kind })), listings: mk.state.listings.filter((l) => l.open).length, requests: mk.state.requests.filter((r) => r.open).length, next: 'cappz-market find --demo "reconciliation"', loop: 'An agent company sells a job here: find it, buy it and fund it, all with --demo and nothing real; each answer’s next field says what comes after.' };
    },
  },
];

export const commandOf = (name: string) => COMMANDS.find((c) => c.name === name);
/** For the verb list in help and docs: the marketplace verbs a command can record. */
export type { MarketplaceVerb };
