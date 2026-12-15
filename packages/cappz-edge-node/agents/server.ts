/**
 * Paid agents for a CAPPZ edge node (15.43.0), on the SDK's paid-agent kit.
 *
 *   /agents/draw       Fair draw (15.47.0): pay first; the node then signs a commitment to the
 *                      list (its SHA-256) and a draw time, publishes it on its public log, and at
 *                      the draw time picks winners from the hash of the first XRPL ledger closed at
 *                      or after it. Anyone can recompute the winners. One payment; the result is free.
 *
 *   /agents/vault-check  Vault check (15.49.0, vault.ts): a signed report on a pooled XRPL account — is a guard
 *                      co-signer load-bearing, what a stolen key could take, were recent outflows approved.
 *                      Read-only; pay on completion.
 *   /agents/vault-guard  Vault guard (15.49.0): the node is the account's guard co-signer for CAPPZ_VAULT_GUARD_DAYS
 *                      (default 30). It co-signs only inside the owner's outflow policy, signs every decision,
 *                      reconciles outflows every 10 minutes (alerting on any it did not approve) and ends with a
 *                      signed period report. Pay first; the report is free. Needs CAPPZ_VAULT_GUARD_SECRET.
 *
 *   /agents/key-exposure  Quantum key exposure (16.2.0, keyExposure.ts in the SDK): a signed report on up to 10
 *                      XRPL accounts — which signing keys have published their public key (what a quantum
 *                      computer attacks), since when, whether the master key is still live — with unsigned
 *                      rotation and quickSweep transactions to fix it. Read-only; pay on completion.
 *
 *   /agents/deadman       dead-man switch (16.7.0, deadmanServer.ts): check-ins are the owner's own XRPL transactions
 *                         tagged with a PIN; on trigger the node releases trustee-sealed key shares and escrow
 *                         fulfillments. Needs CAPPZ_DEADMAN_SECRET.
 *   /agents/xml-validate  ISO 20022 / FpML validation (16.7.0, xmlValidate.ts): one message checked against the official
 *                      XSD (libxml2 in WASM; schemas fetched once into CAPPZ_XSD_DIR by tools/fetch-xsd.ts, never shipped),
 *                      a signed pass/fail with errors by line. The message is validated when the job opens and never kept.
 *                      Pay on completion. Off (503) when no schema set loads.
 *   /agents/align      World-model alignment check (16.19.0, align.ts): two agents' world-model specs and an alignment
 *                      checked with the SDK's deterministic check (src/lib/worldModel); the report signed by the node.
 *                      The specs are checked when the job opens and never kept. Pay on completion.
 *   /agents/prove      World-model alignment proof (16.21.0, prove.ts): the alignment proved in Lean against HoTTLean by a
 *                      keyless prover service (prover/server.ts, CAPPZ_PROVER_URL + CAPPZ_PROVER_TOKEN; off without
 *                      them); the proof record and Lean file signed by the node. Paid before the work starts.
 *
 *   /agents/wakeup     Scheduled wake-up (16.9.0, wakeup.ts): calls the buyer's HTTPS endpoint at chosen times (once or every
 *                      N minutes, up to 1000 calls in CAPPZ_WAKEUP_MAX_DAYS) with a node-signed record; retries; pay first.
 *   /agents/snapshot   Signed web snapshot (16.9.0, snapshot.ts): what a public URL served at a moment (redirects, status,
 *                      headers, title, body and its SHA-256), signed. Pay on completion.
 *   /agents/monitor    Signed uptime monitor (16.9.0, monitor.ts): checks a URL every 5–60 minutes for 1–30 days, signed
 *                      alerts on every up/down change, a signed uptime report at the end. Pay first, per day.
 *                      All three fetch only public addresses (publicUrl.ts) and offer a free testnet trial until
 *                      CAPPZ_TRIAL_UNTIL (trial.ts): POST <agent>/try, results deleted after 24 hours.
 *
 *   /agents/outflow-guard        Multi-chain outflow guard (16.10.0, outflow.ts): the node is the guard co-signer for a group of
 *                      hot wallets on the XRP Ledger, EVM chains, Bitcoin, Solana and Cardano under one owner-signed policy and
 *                      one combined budget; per-block watch, signed alerts, containment. Pay first per leg. Needs CAPPZ_OUTFLOW_GUARD_SECRET.
 *   /agents/outflow-watch        Per-block outflow watch (16.10.0): read-only alerts for accounts the node does not guard.
 *   /agents/delegation-exposure  EIP-7702 delegation, funds in EOAs and risky allowances on EVM addresses (16.10.0). Pay on completion.
 *                      Ledgers: CAPPZ_LEDGER_RPC_<LEDGER> per ledger (JSON-RPC for EVM and Solana, Esplora for Bitcoin, Koios for Cardano).
 *
 *   /agents/timestamp  Signed timestamp: a SHA-256 in, a receipt signed with the
 *                      node key out (verifyEdgeTx checks it). Pay on completion.
 *   /agents/webhook    Signed webhook receiver: an endpoint for CAPPZ_WEBHOOK_DAYS
 *                      (default 30) that turns each POST into a signed record; the
 *                      signed bundle is the deliverable. 30% deposit, 70% at the end.
 *
 * Each agent serves the paid-agent protocol `cappz-market hire` speaks:
 *   GET  <base>/agent | /health
 *   POST <base>/jobs {"input": …}
 *   GET  <base>/jobs/<id>
 *   POST <base>/jobs/<id>/payments {"txHash"}   POST <base>/jobs/<id>/retry
 *   GET  <base>/jobs/<id>/stages/<n>/result     (402 until that stage is paid)
 * plus, for the webhook agent:
 *   POST <base>/hooks/<jobId>   GET <base>/hooks/<jobId> (status, no content)
 * and, for the draw agent (15.47.0, draw.ts):
 *   GET <base>/log[?from=<seq>]           the public, hash-chained log of every commitment
 *   GET <base>/commitments/<jobId>        one signed commitment (no entries)
 *   GET <base>/draws/<jobId>              a public draw's result (when the buyer asked for public)
 *
 * 16.7.0 — GET /.well-known/agent-card.json: one signed A2A agent card for this instance (every agent with price,
 * network and docs; the peer instance when CAPPZ_AGENT_PEER_BASE is set), signed by the node key
 * (src/lib/marketplace/nodeAgentCard.ts; verifyAgentCard checks it). Caddy must route that path here.
 *
 * Docs (docs.ts; templates in ./docs): GET /agents/ (guide for people; JSON for
 * agents), /agents/llms.txt, /agents/<agent>/SKILL.md, /agents/openapi.json,
 * /agents/verify.mjs. A browser opening an agent's URL lands on its try-it form.
 *
 * Run one instance per network (testnet validates a flow with free test XRP; mainnet
 * is real XRP) behind a TLS proxy; README.md has the Windows launcher and Caddy config.
 * Every signed record carries payload.network: both instances share the node key, so
 * a free testnet record must never pass for a paid mainnet one.
 * Listens on 127.0.0.1 only. Holds only the public payout address; the node key
 * (CAPPZ_NODE_KEY / CAPPZ_NODE_PUB, as for main.ts) signs receipts and records.
 *
 * 15.44.0 — the signer is vouched for by a wallet, not by the website's certificate.
 * Before, a buyer learned the signing key from the HTTPS page (a public-CA certificate
 * for a DNS name), so whoever controlled that name could serve another key. With
 * CAPPZ_NODE_KEY_DECLARATIONS (a key-declarations.json; tools/declare-node-key.ts makes
 * it) a wallet's secp256k1 KeyDeclaration names the node key for purpose `signing`:
 *   - every record signs in payload.signerDeclaration (the declaration's hash);
 *   - each result carries the declarations and revocations it needs; verify.mjs checks
 *     the wallet signature offline and prints the wallet's XRPL address;
 *   - GET /agents/key-declarations.json serves the current evidence.
 * The file (and key-revocations.json beside it) is re-read every minute. Set, but with no
 * valid unrevoked declaration of this key: the agents refuse to start or to sign.
 *
 * 15.45.0 — or the payout account declares the key ON THE LEDGER, signed in its own wallet
 * (Xaman or any other; no seed on this machine): the same file then holds an anchor
 * {"v":"xrpl","network","txHash"} that tools/declare-node-key.ts --ledger writes. The
 * agents read the declaration and the account's later revocations from the XRP Ledger
 * (ledgerKeyz.ts; checked every 5 minutes, revocations included) and sign in
 * payload.signerDeclaration = "xrpl:<network>:<hash>", which verify.mjs looks up itself.
 *
 * 15.47.0 — no file needed: the agents find those on-ledger declarations themselves, in the
 * payout account's own history (CAPPZ_KEYZ_ACCOUNT, default CAPPZ_AGENT_PAYTO, on CAPPZ_KEYZ_NETWORK,
 * default mainnet; re-read hourly, so a renewal approved in Xaman is picked up with no copying).
 * Once the account has declared this key, signing pauses whenever no declaration is valid
 * (expired or revoked), as with a file. CAPPZ_KEYZ_DISCOVER=0 turns discovery off.
 */
import {
  createPaidAgent, defineAgentOffer, MAX_AUTO_RETRIES, SCHEDULE_PRESETS, setDefaultLedgerReader,
  type JobEvent, type JobStore, type PaidAgent, type XrplNetwork,
} from '../../../src/lib/agentKit/paidAgent.ts';
import { signEdgeTx, sha256HexOf } from '../../../src/lib/functions/edgeJobs.ts';
import { loadNodeKey } from '../signingKey.ts';
import { declarationHash, evaluateKey, type KeyDeclaration, type KeyRevocation } from '../../../src/lib/identity/keyDeclaration.ts';
import { oncePerDay, renewalOf } from '../../../src/lib/identity/renewal.ts';
import { deriveAddress, isValidClassicAddress } from 'xrpl';
import { anchorRef, checkAnchor, discoverLedgerAnchors, isLedgerAnchor, rpcLedgerReader, xrplRpc, type LedgerAnchor } from './ledgerKeyz.ts';
// 16.10.1: every paid agent reads payments over JSON-RPC with fallback servers (no per-check WebSocket).
setDefaultLedgerReader(rpcLedgerReader);
import { DRAW_RULE, drawInputProblem, drawPicks, drawSeed, effectiveDrawAt, entriesHash, findSeedLedger, rpcDrawLedgerReader, type DrawInput } from './draw.ts';
import { DOC_FILES, docVars, renderDoc, WEBHOOK_DEPOSIT_SHARE } from './docs.ts';
import { checkSignerSetup, guardCosign, outflowIntentHash, policyHash, reconcileOutflows, worstCaseLoss, signerWeights, type OutflowApproval, type ReconReport } from '../../../src/lib/treasury/vaultGuard.ts';
import { keyExposure, quickSweepTransaction, disableMasterTransaction, type KeyExposureReport } from '../../../src/lib/treasury/keyExposure.ts';
import { createSealedStore } from './sealedServer.ts';
import { sealedInputProblem } from './sealed.ts';
import { createXmlValidate } from './xmlValidate.ts';
import { createAlign } from './align.ts';
import { createProve } from './prove.ts';
import { createDeadman, deadmanInputProblem } from './deadmanServer.ts';
import { createWakeup } from './wakeup.ts';
import { createSnapshot } from './snapshot.ts';
import { createMonitor } from './monitor.ts';
import { createOutflow, endpointEnvName, authEnvName } from './outflow.ts';
import { LEDGERS } from '../../../src/lib/treasury/outflowGuard/ledgers.ts';
import { createTrials } from './trial.ts';
import { nodeAgentCard } from '../../../src/lib/marketplace/nodeAgentCard.ts';
import sdkPackage from '../../../package.json' with { type: 'json' };
import { authorizeGuardJob, checkInputProblem, keyExposureInputProblem, type KeyExposureInput, fullPolicy, guardInputProblem, guardWalletFor, setupFromAccountInfo, validatedFromAccountTx, windowSpent, GUARD_DERIVATION, type VaultCheckInput, type VaultGuardInput } from './vault.ts';

const env = (k: string, d?: string) => Deno.env.get(k)?.trim() || d;
const PAY_TO = env('CAPPZ_AGENT_PAYTO')!;
const NETWORK = (env('CAPPZ_AGENT_NETWORK', 'testnet')) as XrplNetwork;
const PORT = Number(env('CAPPZ_AGENT_PORT', '41460'));
const PUBLIC_BASE = env('CAPPZ_AGENT_PUBLIC_BASE', `http://127.0.0.1:${PORT}/agents`)!.replace(/\/+$/, '');
const POW = env('CAPPZ_POW', PAY_TO)!;
const DATA = env('CAPPZ_AGENT_DATA');
const TIMESTAMP_PRICE = Number(env('CAPPZ_TIMESTAMP_PRICE_XRP', '0.05'));
const WEBHOOK_PRICE = Number(env('CAPPZ_WEBHOOK_PRICE_XRP', '2'));
const WEBHOOK_DAYS = Number(env('CAPPZ_WEBHOOK_DAYS', '30'));
const WEBHOOK_MAX_BODY = 64 * 1024;
const WEBHOOK_MAX_RECORDS = 10_000;
const DRAW_PRICE = Number(env('CAPPZ_DRAW_PRICE_XRP', '0.1'));
const DRAW_MAX_DAYS = Number(env('CAPPZ_DRAW_MAX_DAYS', '30'));
const DRAW_MIN_LEAD_MS = Number(env('CAPPZ_DRAW_MIN_LEAD_SECONDS', '120')) * 1000;
const DRAW_MAX_BODY = 3 * 1024 * 1024;
const VAULT_CHECK_PRICE = Number(env('CAPPZ_VAULT_CHECK_PRICE_XRP', '1'));
const KEY_EXPOSURE_PRICE = Number(env('CAPPZ_KEY_EXPOSURE_PRICE_XRP', '1'));
const VAULT_GUARD_PRICE = Number(env('CAPPZ_VAULT_GUARD_PRICE_XRP', '10'));
const VAULT_GUARD_DAYS = Number(env('CAPPZ_VAULT_GUARD_DAYS', '30'));
/** 32 random bytes (hex) the guard keys are derived from; unset → the guard is not offered. Back it up. */
const GUARD_SECRET = env('CAPPZ_VAULT_GUARD_SECRET');
// 16.5.0 — sealed store: storage for ciphertext only, on the drive CAPPZ_SEALED_STORE_DIR names; the node sells at most CAPPZ_SEALED_MAX_GB.
const SEALED_PRICE = Number(env('CAPPZ_SEALED_PRICE_XRP_PER_GB', '0.025'));
const SEALED_MAX_GB = Number(env('CAPPZ_SEALED_MAX_GB', '50'));
const SEALED_SETTINGS = {
  days: Number(env('CAPPZ_SEALED_DAYS', '30')), graceDays: Number(env('CAPPZ_SEALED_GRACE_DAYS', '7')), maxGb: SEALED_MAX_GB,
  maxBoxGb: Math.min(SEALED_MAX_GB, Number(env('CAPPZ_SEALED_MAX_BOX_GB', String(SEALED_MAX_GB)))),
  maxObjectBytes: Number(env('CAPPZ_SEALED_MAX_OBJECT_MB', '256')) * 1024 ** 2, maxWriters: 20,
};
// 16.7.0 — ISO 20022 / FpML validation: schemas from CAPPZ_XSD_DIR (tools/fetch-xsd.ts); none loaded → the agent is off.
const XML_VALIDATE_PRICE = Number(env('CAPPZ_XML_VALIDATE_PRICE_XRP', '0.05'));
// 16.19.0 — world-model alignment check (align.ts): no setting needed beyond its price.
const ALIGN_PRICE = Number(env('CAPPZ_ALIGN_PRICE_XRP', '0.05'));
// 16.21.0 — world-model alignment proof (prove.ts): off unless a prover service is named (prover/server.ts on a Linux host).
const PROVE_PRICE = Number(env('CAPPZ_PROVE_PRICE_XRP', '0.5'));
// 16.21.1: quotes and spaces around a value (a hand-edited env file) are not part of it.
const bare = (v: string) => v.trim().replace(/^(["'])(.*)\1$/, '$2').trim();
const PROVER_URL = bare(env('CAPPZ_PROVER_URL', '')!).replace(/\/+$/, '');
const PROVER_TOKEN = bare(env('CAPPZ_PROVER_TOKEN', '')!);
// 16.9.0: wakeup, snapshot, monitor, and the free testnet trial (never on mainnet; off unless CAPPZ_TRIAL_UNTIL is set).
const WAKEUP_PRICE = Number(env('CAPPZ_WAKEUP_PRICE_XRP', '0.01'));
const WAKEUP_MAX_DAYS = Number(env('CAPPZ_WAKEUP_MAX_DAYS', '30'));
const SNAPSHOT_PRICE = Number(env('CAPPZ_SNAPSHOT_PRICE_XRP', '0.05'));
const MONITOR_PRICE = Number(env('CAPPZ_MONITOR_PRICE_XRP_PER_DAY', '0.05'));
// 16.10.0 — multi-chain outflow guard, per-block outflow watch, delegation exposure (outflow.ts). Guard keys derive from
// CAPPZ_OUTFLOW_GUARD_SECRET (unset → the guard is not offered; back it up). Ledgers are offered when CAPPZ_LEDGER_RPC_<LEDGER> is set.
const OUTFLOW_SECRET = env('CAPPZ_OUTFLOW_GUARD_SECRET');
const OUTFLOW_PRICES = { guardPerLeg: Number(env('CAPPZ_OUTFLOW_GUARD_PRICE_XRP_PER_LEG', '10')), watchPerLegDay: Number(env('CAPPZ_OUTFLOW_WATCH_PRICE_XRP_PER_LEG_DAY', '0.1')), exposure: Number(env('CAPPZ_DELEGATION_EXPOSURE_PRICE_XRP', '1')) };
const OUTFLOW_DAYS = Number(env('CAPPZ_OUTFLOW_GUARD_DAYS', '30'));
const LEDGER_ENDPOINTS = Object.fromEntries(LEDGERS.map((l) => [l.id, env(endpointEnvName(l.id))]).filter(([, v]) => v)) as Record<string, string>;
const LEDGER_AUTH = Object.fromEntries(LEDGERS.map((l) => [l.id, env(authEnvName(l.id))]).filter(([, v]) => v)) as Record<string, string>;
const TRIAL_UNTIL = env('CAPPZ_TRIAL_UNTIL');
const TRIAL_PER_CALLER = Number(env('CAPPZ_TRIAL_PER_CALLER_PER_DAY', '5'));
const TRIAL_PER_DAY = Number(env('CAPPZ_TRIAL_PER_DAY', '300'));
const VAULT_RECONCILE_MS = Number(env('CAPPZ_VAULT_RECONCILE_SECONDS', '600')) * 1000;
// 16.7.0 — dead-man switch: release keys derived from CAPPZ_DEADMAN_SECRET (unset → not offered). Back it up.
const DEADMAN_SECRET = env('CAPPZ_DEADMAN_SECRET');
// 16.8.0: a year paid in advance or a month at a time (CAPPZ_DEADMAN_PRICE_XRP, per 30 days before 16.8.0, is no longer read).
const DEADMAN_PRICES = { year: Number(env('CAPPZ_DEADMAN_PRICE_YEAR_XRP', '1')), month: Number(env('CAPPZ_DEADMAN_PRICE_MONTH_XRP', '0.25')) };
if (Deno.env.get('CAPPZ_DEADMAN_PRICE_XRP')) console.warn('[agents] CAPPZ_DEADMAN_PRICE_XRP is no longer read: set CAPPZ_DEADMAN_PRICE_YEAR_XRP and CAPPZ_DEADMAN_PRICE_MONTH_XRP.');
const DEADMAN_POLL_MS = Number(env('CAPPZ_DEADMAN_POLL_SECONDS', '300')) * 1000;
const DEADMAN_MAX_CONTENT = Number(env('CAPPZ_DEADMAN_MAX_CONTENT_KB', '4096')) * 1024;
// Optional email alerts (the operator's own provider key on this node; alerts never carry a key or the file).
// CAPPZ_DEADMAN_EMAIL_URL: a JSON email API taking {from, to, subject, text} with a bearer key (Resend's /emails shape).
const DEADMAN_EMAIL_URL = env('CAPPZ_DEADMAN_EMAIL_URL');
const DEADMAN_EMAIL_KEY = env('CAPPZ_DEADMAN_EMAIL_KEY');
const DEADMAN_EMAIL_FROM = env('CAPPZ_DEADMAN_EMAIL_FROM');
const DEADMAN_CLAIM_PAGE = env('CAPPZ_DEADMAN_CLAIM_PAGE', 'https://cappz.ai/dead-man-switch/trustee');
const PRINCIPLE = "m/44'/144'/100'/principles/cope/v1#local-first";
const DAY = 86_400_000;

if (!PAY_TO) { console.error('[agents] CAPPZ_AGENT_PAYTO is not set (the public XRPL address buyers pay)'); Deno.exit(1); }
if (!DATA) { console.error('[agents] CAPPZ_AGENT_DATA is not set (a writable folder for jobs and results, one per network)'); Deno.exit(1); }
const key = await loadNodeKey();
if (!key) { console.error('[agents] needs CAPPZ_NODE_KEY / CAPPZ_NODE_PUB (node.env): receipts are signed with the node key'); Deno.exit(1); }

// ─── Who vouches for the node key: wallet-signed KeyZ declarations (15.44.0) ──

const DECL_PATH = env('CAPPZ_NODE_KEY_DECLARATIONS');
const DISCOVER = env('CAPPZ_KEYZ_DISCOVER', '1') !== '0';
const KEYZ_ACCOUNT = env('CAPPZ_KEYZ_ACCOUNT', PAY_TO)!;
const KEYZ_NETWORK = env('CAPPZ_KEYZ_NETWORK', 'mainnet') as XrplNetwork;
const DISCOVER_EVERY_MS = 60 * 60_000;
/** Declarations of this key found in the payout account's ledger history (15.47.0). */
let discovered: LedgerAnchor[] = [];
let discoveredAt = 0;
async function discover(): Promise<void> {
  if (!DISCOVER || Date.now() - discoveredAt < DISCOVER_EVERY_MS) return;
  try {
    const found = await discoverLedgerAnchors(KEYZ_NETWORK, KEYZ_ACCOUNT, key!.publicKeyHex, 'signing');
    if (found.map((a) => a.txHash).join() !== discovered.map((a) => a.txHash).join()) console.log(`[agents] ${found.length} on-ledger declaration(s) of the node key by ${KEYZ_ACCOUNT} (${KEYZ_NETWORK})`);
    discovered = found; discoveredAt = Date.now();
  } catch (e) { console.warn(`[agents] could not read ${KEYZ_ACCOUNT}'s declarations from the XRP Ledger (${(e as Error).message}); keeping the last answer`); }
}
/** Fail closed when a file is configured, or once the account has declared this key on the ledger. */
const mustBeDeclared = () => !!DECL_PATH || discovered.length > 0;
const REVOKE_PATH = DECL_PATH ? DECL_PATH.replace(/[^\\/]*$/, 'key-revocations.json') : undefined;
/** A wallet-signed declaration (declaration set) or an on-ledger one (anchor set); hash is what records sign in. */
interface Vouch { declaration?: KeyDeclaration; anchor?: LedgerAnchor; hash: string; wallet: string | null; address: string; expiresAt: string }
const LEDGER_RECHECK_MS = 5 * 60_000;
/** Last ledger answer per anchor, so the minute-by-minute reload asks the ledger at most every 5 minutes. */
const ledgerChecks = new Map<string, { at: number; result: Awaited<ReturnType<typeof checkAnchor>> }>();
let vouch: Vouch | null = null;
/** 16.16.0: renewal warnings at most once a day (they were every minute in the last 14 days). */
const remindDaily = oncePerDay();
let revocations: KeyRevocation[] = [];
/** Declarations a result may reference (by hash), kept so a 30-day bundle can carry every one its records name. */
const seenDeclarations = new Map<string, KeyDeclaration>();

async function readEvidence(path: string | undefined, required: boolean): Promise<unknown[]> {
  if (!path) return [];
  try {
    const v = JSON.parse(await Deno.readTextFile(path));
    return Array.isArray(v) ? v : Array.isArray(v?.declarations) ? v.declarations : [v];
  } catch (e) { if (!required && e instanceof Deno.errors.NotFound) return []; throw e; }
}
/** The longest-lived valid, unrevoked declaration of this node key for `signing`; null (with the reason) when there is none. */
async function loadVouch(): Promise<{ vouch: Vouch | null; why: string }> {
  const all = await readEvidence(DECL_PATH, true);
  const decls = all.filter((d): d is KeyDeclaration => (d as KeyDeclaration)?.v === 2);
  const fileAnchors = all.filter(isLedgerAnchor);
  const anchors = [...fileAnchors, ...discovered.filter((d) => !fileAnchors.some((a) => a.txHash.toUpperCase() === d.txHash))];
  const revs = (await readEvidence(REVOKE_PATH, false)) as KeyRevocation[];
  let best: Vouch | null = null;
  let why = `no declaration ${DECL_PATH ? `in ${DECL_PATH} ` : ''}${DISCOVER ? `or on the ${KEYZ_NETWORK} ledger by ${KEYZ_ACCOUNT} ` : ''}names node key ${key!.publicKeyHex.slice(0, 16)}… for signing`;
  for (const a of anchors) {
    const ref = anchorRef(a.network, a.txHash);
    let c = ledgerChecks.get(ref);
    if (!c || Date.now() - c.at > LEDGER_RECHECK_MS) {
      // A ledger that cannot be reached keeps the last answer (if any); with none, the error stops the start.
      try { c = { at: Date.now(), result: await checkAnchor(a, key!.publicKeyHex, 'signing') }; ledgerChecks.set(ref, c); }
      catch (e) { if (!c) throw new Error(`the XRP Ledger (${a.network}) could not be read: ${(e as Error).message}`); console.warn(`[agents] ledger check of ${ref.slice(0, 30)}… failed (${(e as Error).message}); keeping the last answer`); }
    }
    const t = c.result;
    if (t.state !== 'declared') { why = `on-ledger declaration ${a.txHash.slice(0, 16)}… (${a.network}): ${t.because}`; continue; }
    if (best && Date.parse(best.expiresAt) >= Date.parse(t.until)) continue;
    best = { anchor: a, hash: ref, wallet: null, address: t.account, expiresAt: t.until };
  }
  for (const d of decls) {
    if (d.publicKey?.toLowerCase() !== key!.publicKeyHex || d.purpose !== 'signing' || d.algorithm !== 'ed25519') continue;
    const t = await evaluateKey(d.walletAddress, key!.publicKeyHex, 'signing', { declarations: [d], revocations: revs });
    if (t.state !== 'declared') { why = `declaration by ${d.walletAddress.slice(0, 16)}…: ${t.because}`; continue; }
    if (best && Date.parse(best.expiresAt) >= Date.parse(d.expiresAt)) continue;
    best = { declaration: d, hash: await declarationHash(d), wallet: d.walletAddress.toLowerCase(), address: deriveAddress(d.walletAddress.toUpperCase()), expiresAt: d.expiresAt };
  }
  revocations = revs;
  if (best?.declaration) seenDeclarations.set(best.hash, best.declaration);
  return { vouch: best, why };
}
if (DECL_PATH || DISCOVER) {
  await discover();
  const first = await loadVouch();
  if (!first.vouch && DECL_PATH) { console.error(`[agents] CAPPZ_NODE_KEY_DECLARATIONS is set but ${first.why}; not starting (unset it to run without a wallet declaration)`); Deno.exit(1); }
  if (!first.vouch && mustBeDeclared()) console.warn(`[agents] ${first.why}: signing paused until a valid declaration is in place (renew it in Xaman: declare-node-key)`);
  if (!first.vouch && !mustBeDeclared()) console.log(`[agents] no wallet declaration of the node key yet (${first.why}); records are signed undeclared. Declare it once in Xaman: declare-node-key.ps1`);
  vouch = first.vouch;
  if (vouch) console.log(`[agents] node key declared ${vouch.anchor ? `on the XRP Ledger (${vouch.anchor.network}, tx ${vouch.anchor.txHash.slice(0, 16)}…) ` : ''}by wallet ${vouch.address} until ${vouch.expiresAt}${vouch.address === PAY_TO ? ' (the payout account)' : ` (not the payout account ${PAY_TO})`}`);
  setInterval(async () => {
    try {
      await discover();
      const next = await loadVouch();
      if (next.vouch?.hash !== vouch?.hash) console.log(next.vouch ? `[agents] signing declaration now ${next.vouch.hash.slice(0, 16)}… until ${next.vouch.expiresAt}` : `[agents] ${next.why}: signing paused until a valid declaration is in place`);
      vouch = next.vouch;
      if (vouch && renewalOf(vouch.expiresAt).state !== 'ok' && remindDaily('node-key')) console.warn(`[agents] the node key's declaration expires ${vouch.expiresAt}: renew it (declare-node-key.ps1, or tools/declare-node-key.ts --ledger)`);
    } catch (e) { console.warn(`[agents] declarations unreadable (${(e as Error).message}); keeping the last good declaration`); }
  }, 60_000);
}
/** What a result needs to prove who signed it: the declarations its records name, and the revocations known now. */
const evidenceFor = (hashes: Iterable<unknown>) => {
  const named = [...new Set(hashes)].map(String);
  const declarations = named.map((h) => seenDeclarations.get(h)).filter(Boolean);
  // On-ledger declarations need no copy: verify.mjs reads them (and any revocation) from the ledger by their reference.
  const onLedger = named.filter((h) => h.startsWith('xrpl:'));
  return { ...(declarations.length ? { declarations, revocations } : {}), ...(onLedger.length ? { ledgerDeclarations: onLedger } : {}) };
};

// ─── Durable job store: one append-only log per agent, results as files ──────

/** A missing file is a fresh start; any other read error (a denied --allow-read, a broken disk) must stop the agent, never pass for "no jobs". */
const onlyMissing = (e: unknown): void => { if (!(e instanceof Deno.errors.NotFound)) throw e; };

async function fileJobStore(dir: string): Promise<JobStore> {
  await Deno.mkdir(`${dir}/results`, { recursive: true });
  const logPath = `${dir}/jobs.jsonl`;
  const log: JobEvent[] = [];
  try { for (const l of (await Deno.readTextFile(logPath)).split('\n')) if (l.trim()) log.push(JSON.parse(l)); } catch (e) { onlyMissing(e); /* first start */ }
  return {
    async append(e) { await Deno.writeTextFile(logPath, JSON.stringify(e) + '\n', { append: true }); log.push(e); },
    async events() { return [...log]; },
    async eventsFor(jobId) { return log.filter((e) => e.jobId === jobId); },
    async paymentUsed(txHash) { return log.some((e) => e.type === 'StagePaid' && e.txHash === txHash); },
    async putResult(j, s, b) { await Deno.writeFile(`${dir}/results/${j}-${s}`, b); },
    async getResult(j, s) { try { return await Deno.readFile(`${dir}/results/${j}-${s}`); } catch (e) { onlyMissing(e); return null; } },
  };
}

const signed = (eventType: string, targetAddress: string, payload: Record<string, unknown>) => {
  // Fail closed: with declarations configured, never sign a record no wallet vouches for right now.
  if (mustBeDeclared() && !vouch) throw new Error('The node key has no valid wallet declaration right now; signing is paused.');
  if (vouch && Date.now() >= Date.parse(vouch.expiresAt)) throw new Error(`The node key's declaration expired ${vouch.expiresAt}; signing is paused until it is renewed.`);
  // `network` is signed in: both instances share the node key, so a free testnet record must never pass for a paid mainnet one.
  return signEdgeTx({ txId: `${eventType}-${crypto.randomUUID()}`, timestamp: new Date().toISOString(), eventType, sourceAddress: POW, targetAddress, payload: { ...payload, network: NETWORK, governingPrinciple: PRINCIPLE, ...(vouch ? { signerDeclaration: vouch.hash } : {}) } }, key);
};

const VERIFY_HOW = `node verify.mjs <this file> <payTo r-address> (${PUBLIC_BASE}/verify.mjs), or verifyEdgeTx(receipt) from @cappz/sdk (src/lib/functions/edgeJobs.ts): recomputes txHash over the canonical TX and checks the Ed25519 signature against signerPublicKey. payload.signerDeclaration names who vouches for that key: the hash of a wallet-signed KeyDeclaration (in declarations), or xrpl:<network>:<tx hash> for a declaration on the XRP Ledger (verify.mjs reads it and any revocation from the ledger).`;

// ─── Agent 1: signed timestamp (pay on completion) ───────────────────────────

const tsStore = await fileJobStore(`${DATA}/timestamp`);
const timestamp = createPaidAgent({
  offer: defineAgentOffer({
    name: 'CAPPZ signed timestamp',
    description: `Send a SHA-256 of any file; receive a receipt signed by CAPPZ edge node ${key.publicKeyHex.slice(0, 16)}… stating that this hash was presented at this time. The file never leaves your computer. Pay on completion: you see the receipt's fingerprint first.`,
    payTo: PAY_TO, network: NETWORK, currency: 'XRP', price: TIMESTAMP_PRICE,
    stages: SCHEDULE_PRESETS['on-completion'].stages.map((s) => ({ ...s, deliverable: 'Signed timestamp receipt (JSON)' })),
  }),
  store: tsStore,
  work: async ({ jobId, input }) => {
    const { sha256, note } = input as { sha256: string; note?: string };
    const receipt = await signed('HashTimestamped', `${POW}/timestamps/${sha256.toLowerCase()}`, { sha256: sha256.toLowerCase(), note: note ?? null, jobId });
    await Deno.writeTextFile(`${DATA}/timestamp/receipts.jsonl`, JSON.stringify(receipt) + '\n', { append: true });
    return { receipt, ...evidenceFor([receipt.payload.signerDeclaration]), verify: VERIFY_HOW };
  },
});

// ─── Agent 2: signed webhook receiver (deposit 30%, 70% at period end) ───────

const whStore = await fileJobStore(`${DATA}/webhook`);
const hookFile = (jobId: string) => `${DATA}/webhook/hooks-${jobId}.jsonl`;
/** The period starts when the deposit is recorded and lasts WEBHOOK_DAYS. */
async function period(jobId: string): Promise<{ start: number; end: number } | null> {
  const paid = (await whStore.eventsFor!(jobId)).find((e) => e.type === 'StagePaid' && e.stage === 0);
  if (!paid) return null;
  const start = Date.parse(paid.at);
  return { start, end: start + WEBHOOK_DAYS * DAY };
}
async function hookRecords(jobId: string): Promise<unknown[]> {
  try { return (await Deno.readTextFile(hookFile(jobId))).split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l)); } catch (e) { onlyMissing(e); return []; }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const webhook = createPaidAgent({
  offer: defineAgentOffer({
    name: 'CAPPZ signed webhook receiver',
    description: `A webhook endpoint for ${WEBHOOK_DAYS} days on a CAPPZ edge node. Every POST becomes a record signed by node ${key.publicKeyHex.slice(0, 16)}… (time received, body and its SHA-256). At the end you receive the signed bundle of all records. 30% deposit opens the endpoint; 70% when the period ends and the bundle is ready.`,
    payTo: PAY_TO, network: NETWORK, currency: 'XRP', price: WEBHOOK_PRICE,
    stages: [
      { label: 'Deposit: endpoint opens', kind: 'upfront', share: WEBHOOK_DEPOSIT_SHARE, deliverable: `POST ${PUBLIC_BASE}/webhook/hooks/<jobId> accepts records for ${WEBHOOK_DAYS} days` },
      { label: 'Period ended: signed bundle', kind: 'completion', share: 1 - WEBHOOK_DEPOSIT_SHARE, deliverable: 'Every record received, each signed, in one signed bundle (JSON)' },
    ],
  }),
  store: whStore,
  // Runs once the deposit is recorded; waits for the period to end (in day-long sleeps; setTimeout caps near 24.8 days).
  work: async ({ jobId, input }) => {
    const p = await period(jobId);
    if (!p) throw new Error('The deposit is not recorded yet.');
    while (Date.now() < p.end) await sleep(Math.min(DAY, p.end - Date.now()));
    const records = await hookRecords(jobId);
    const bundle = await signed('WebhookPeriodClosed', `${POW}/hooks/${jobId}`, {
      jobId, label: (input as { label?: string })?.label ?? null,
      periodStart: new Date(p.start).toISOString(), periodEnd: new Date(p.end).toISOString(),
      count: records.length, recordsSha256: await sha256HexOf(JSON.stringify(records)),
    });
    const named = records.map((r) => (r as { payload?: { signerDeclaration?: string } }).payload?.signerDeclaration);
    return { bundle, records, ...evidenceFor([bundle.payload.signerDeclaration, ...named]), verify: VERIFY_HOW };
  },
});

// ─── Agent 3: fair draw (pay first; the signed result is free) ───────────────

const drawStore = await fileJobStore(`${DATA}/draw`);
await Deno.mkdir(`${DATA}/draw/public`, { recursive: true });
const COMMIT_LOG = `${DATA}/draw/commitments.jsonl`;
type Signed = Awaited<ReturnType<typeof signed>>;
/** Every commitment ever signed, oldest first: public, and each names the one before it (a hash chain). */
const commitments: Signed[] = [];
try { for (const l of (await Deno.readTextFile(COMMIT_LOG)).split('\n')) if (l.trim()) commitments.push(JSON.parse(l)); } catch (e) { onlyMissing(e); }
const commitmentOf = (jobId: string) => commitments.find((c) => (c.payload as { jobId?: string }).jobId === jobId) ?? null;
const drawLedger = rpcDrawLedgerReader((method, params) => xrplRpc(NETWORK, method, params));
/** Commitments are appended one at a time, so the chain never forks. */
let commitQueue: Promise<unknown> = Promise.resolve();
function commit(jobId: string, x: DrawInput, entriesSha256: string, count: number, winners: number): Promise<Signed> {
  const run = async () => {
    const existing = commitmentOf(jobId); if (existing) return existing;
    const after = await drawLedger.validated();
    const at = Date.now();
    const drawAt = effectiveDrawAt(x.drawAt, Math.max(at, Date.parse(after.closeTime)), DRAW_MIN_LEAD_MS);
    const prev = commitments.at(-1) ?? null;
    const c = await signed('DrawCommitted', `${POW}/draws/${jobId}`, {
      jobId, rule: DRAW_RULE, label: x.label ?? null, entriesSha256, count, winners, drawAt,
      ...(x.drawAt && x.drawAt !== drawAt ? { drawAtRequested: x.drawAt } : {}),
      afterLedger: after, seq: commitments.length, previousCommitment: prev?.txHash ?? null,
    });
    await Deno.writeTextFile(COMMIT_LOG, JSON.stringify(c) + '\n', { append: true });
    commitments.push(c);
    console.log(`[agents] draw ${jobId} committed: ${count} entries, ${winners} winner(s), draw at ${drawAt}`);
    return c;
  };
  const p = commitQueue.then(run, run); commitQueue = p.catch(() => null); return p;
}
const VERIFY_DRAW = `node verify.mjs <this file> <payTo r-address> (${PUBLIC_BASE}/verify.mjs): checks both signatures, that the commitment came before the draw time, reads the seed ledger and the one before it from public XRPL servers, and recomputes the winners (rule ${DRAW_RULE}, written out in ${PUBLIC_BASE}/draw/SKILL.md). For a list sent only as a hash, add --entries <list.txt or list.json>.`;

const draw = createPaidAgent({
  offer: defineAgentOffer({
    name: 'CAPPZ fair draw',
    description: `Pick winners from a list so nobody can steer the result, not even this node. Pay first; node ${key.publicKeyHex.slice(0, 16)}… then signs a commitment to your list's SHA-256 and a draw time and publishes it on its public log. At the draw time the winners come from the hash of the first XRP Ledger ledger closed at or after it, which nobody knew in advance. Anyone can recompute them.`,
    payTo: PAY_TO, network: NETWORK, currency: 'XRP', price: DRAW_PRICE,
    stages: [
      { label: 'Pay: list locked', kind: 'upfront', share: 1, deliverable: `A signed commitment to the list and draw time, on ${PUBLIC_BASE}/draw/log` },
      { label: 'Draw: signed winners', kind: 'completion', share: 0, deliverable: 'The signed draw: seed ledger, seed and winners, with the commitment (JSON). Nothing more to pay.' },
    ],
  }),
  store: drawStore,
  // Runs once the payment is recorded: commit (once), wait for the draw time, read the seed ledger, draw, sign.
  work: async ({ jobId, input }) => {
    const x = input as DrawInput;
    const entriesSha256 = x.entries ? await entriesHash(x.entries) : x.entriesSha256!.toLowerCase();
    const count = x.entries ? x.entries.length : x.count!;
    const winners = x.winners ?? 1;
    const c = await commit(jobId, x, entriesSha256, count, winners);
    const cp = c.payload as unknown as { drawAt: string; afterLedger: { index: number } };
    while (Date.now() < Date.parse(cp.drawAt)) await sleep(Math.min(DAY, Date.parse(cp.drawAt) - Date.now()));
    let found = await findSeedLedger(drawLedger, cp.drawAt, cp.afterLedger.index);
    for (let i = 0; !found; i++) {
      if (i > 450) throw new Error('No validated ledger reached the draw time within 30 minutes; the draw is retried automatically.');
      await sleep(4000);
      found = await findSeedLedger(drawLedger, cp.drawAt, cp.afterLedger.index);
    }
    const seed = await drawSeed(found.seed.hash, entriesSha256, count, winners);
    const picks = await drawPicks(seed, count, winners);
    const d = await signed('DrawPerformed', `${POW}/draws/${jobId}`, {
      jobId, rule: DRAW_RULE, commitment: c.txHash, label: x.label ?? null, entriesSha256, count, winners, drawAt: cp.drawAt,
      seedLedger: found.seed, previousLedger: { index: found.previous.index, closeTime: found.previous.closeTime }, seed, picks,
      ...(x.entries ? { picked: picks.map((i) => x.entries![i]) } : {}),
    });
    const result = {
      draw: d, commitment: c, ...(x.entries ? { entries: x.entries } : {}),
      winners: picks.map((index, place) => ({ place: place + 1, index, ...(x.entries ? { entry: x.entries[index] } : {}) })),
      ...evidenceFor([d.payload.signerDeclaration, c.payload.signerDeclaration]), verify: VERIFY_DRAW,
      ...(x.public ? { publicUrl: `${PUBLIC_BASE}/draw/draws/${jobId}` } : {}),
    };
    if (x.public) await Deno.writeTextFile(`${DATA}/draw/public/${jobId}.json`, JSON.stringify(result, null, 2));
    console.log(`[agents] draw ${jobId} done: seed ledger ${found.seed.index}, winners ${picks.join(', ')}`);
    return result;
  },
});


// ─── Agent 4: vault check (read-only signed report; pay on completion) ───────

const ledger = <T = Record<string, unknown>>(method: string, params: Record<string, unknown>) => xrplRpc(NETWORK, method, params) as Promise<T>;
async function readVault(account: string, limit = 200) {
  const info = await ledger<Record<string, unknown>>('account_info', { account, ledger_index: 'validated', signer_lists: true });
  const atx = await ledger<{ transactions?: unknown[] }>('account_tx', { account, ledger_index_min: -1, ledger_index_max: -1, limit, forward: false, api_version: 2 });
  return { setup: setupFromAccountInfo(info as never), validated: validatedFromAccountTx((atx.transactions ?? []) as never) };
}

const vcStore = await fileJobStore(`${DATA}/vault-check`);
const vaultCheck = createPaidAgent({
  offer: defineAgentOffer({
    name: 'CAPPZ vault check',
    description: `A signed report on a pooled XRP Ledger account (treasury, fee collector, bridge vault): whether a guard co-signer is load-bearing or a stolen key could move money alone (master key, regular key, signer-list weights), what the stated policy would still let a thief take, and, given the guard's approvals, whether every recent outflow was approved. Read from the ledger; this node never holds a key for the account. Pay on completion.`,
    payTo: PAY_TO, network: NETWORK, currency: 'XRP', price: VAULT_CHECK_PRICE,
    stages: SCHEDULE_PRESETS['on-completion'].stages.map((s) => ({ ...s, deliverable: 'Signed vault report (JSON)' })),
  }),
  store: vcStore,
  work: async ({ jobId, input }) => {
    const x = input as VaultCheckInput;
    const { setup, validated } = await readVault(x.account, x.limit ?? 200);
    const guard = x.guard ?? '';
    const check = checkSignerSetup({ account: x.account, guard }, setup, x.recovery ?? []);
    const policy = x.policy ? fullPolicy(x.policy, x.account, guard, NETWORK) : null;
    const recon: ReconReport | null = policy ? await reconcileOutflows(policy, x.approvals ?? [], validated) : null;
    const report = await signed('VaultChecked', `${POW}/vaults/${x.account}`, {
      jobId, account: x.account, guard: guard || null, state: check.state, findings: check.findings, setup,
      worstCase: policy ? worstCaseLoss(policy) : null,
      reconciliation: recon ? { clean: recon.clean, checked: recon.checked, reportHash: recon.reportHash, unapproved: recon.findings.filter((f) => f.state === 'unapproved') } : null,
      transactionsRead: validated.length,
    });
    return { report, ...(recon ? { reconciliation: recon } : {}), ...evidenceFor([report.payload.signerDeclaration]), verify: VERIFY_HOW };
  },
});

// ─── Agent 6: quantum key exposure (read-only signed report; pay on completion) ─

const HISTORY_CAP = 5000;
/** Every transaction the account appears in, newest first, up to HISTORY_CAP; complete = no marker left. */
async function readHistory(account: string): Promise<{ txs: ReturnType<typeof validatedFromAccountTx>; complete: boolean }> {
  const rows: unknown[] = [];
  let marker: unknown;
  do {
    const r = await ledger<{ transactions?: unknown[]; marker?: unknown }>('account_tx', { account, ledger_index_min: -1, ledger_index_max: -1, limit: 400, forward: false, api_version: 2, ...(marker ? { marker } : {}) });
    rows.push(...(r.transactions ?? []));
    marker = r.marker;
  } while (marker && rows.length < HISTORY_CAP);
  return { txs: validatedFromAccountTx(rows as never), complete: !marker };
}
async function reserveDrops(ownerCount: number): Promise<bigint> {
  const st = await ledger<{ state?: { validated_ledger?: { reserve_base?: number; reserve_inc?: number } } }>('server_state', {});
  const v = st.state?.validated_ledger;
  return BigInt(v?.reserve_base ?? 1_000_000) + BigInt(v?.reserve_inc ?? 200_000) * BigInt(ownerCount);
}

const keStore = await fileJobStore(`${DATA}/key-exposure`);
const keyExposureAgent = createPaidAgent({
  offer: defineAgentOffer({
    name: 'CAPPZ quantum key exposure check',
    description: `A signed report on up to 10 XRP Ledger accounts: which keys that can sign have published their public key on the ledger (what a quantum computer would attack), since when, whether the master key is still live, and which accounts are safe receive-only vaults. Includes the unsigned transactions to fix it: rotate to a fresh regular key, disable an exposed master key, and quickSweep funds above a buffer to a vault whose key never signed. Reads the full history; this node never holds a key. Pay on completion.`,
    payTo: PAY_TO, network: NETWORK, currency: 'XRP', price: KEY_EXPOSURE_PRICE,
    stages: SCHEDULE_PRESETS['on-completion'].stages.map((s) => ({ ...s, deliverable: 'Signed key exposure report (JSON)' })),
  }),
  store: keStore,
  work: async ({ jobId, input }) => {
    const x = input as KeyExposureInput;
    const read = async (account: string) => {
      const info = await ledger<{ account_data?: { Balance?: string; OwnerCount?: number } }>('account_info', { account, ledger_index: 'validated', signer_lists: true }).catch(() => null);
      const { txs, complete } = await readHistory(account);
      const report = await keyExposure({ account, setup: info ? setupFromAccountInfo(info as never) : { flags: 0 }, txs, historyComplete: complete, maxExposureDays: x.maxExposureDays });
      return { account, report, funded: !!info?.account_data, balance: info?.account_data?.Balance ?? '0', ownerCount: Number(info?.account_data?.OwnerCount ?? 0) };
    };
    const accounts = [];
    for (const a of x.accounts) accounts.push(await read(a));
    const vault = x.vault ? (await read(x.vault)).report : null;
    const plans = await Promise.all(accounts.map(async (a) => {
      const fixes: Array<{ why: string; tx: Record<string, unknown> }> = [];
      const r: KeyExposureReport = a.report;
      if (r.posture === 'master-exposed' || r.posture === 'stale-exposure') fixes.push({ why: 'Move signing to a key that never signed (generate it offline; replace <fresh r-address>), sign with the current key.', tx: { TransactionType: 'SetRegularKey', Account: a.account, RegularKey: '<fresh r-address>' } });
      if (r.posture === 'master-exposed') fixes.push({ why: 'Then disable the exposed master key (only after the regular key has signed something successfully).', tx: disableMasterTransaction(a.account) });
      const sweep = vault && a.funded ? quickSweepTransaction({ account: a.account, balanceDrops: a.balance, reserveDrops: (await reserveDrops(a.ownerCount)).toString(), bufferDrops: String(Math.round((x.bufferXrp ?? 0) * 1_000_000)), vault }) : null;
      return { account: a.account, fixes, ...(sweep ? { quickSweep: sweep } : {}) };
    }));
    const report = await signed('KeyExposureChecked', `${POW}/key-exposure/${x.accounts[0]}`, {
      jobId, accounts: accounts.map((a) => ({ account: a.account, funded: a.funded, posture: a.report.posture, master: a.report.master.state, regularKey: a.report.regularKey.state, historyComplete: a.report.historyComplete, reportHash: a.report.reportHash })),
      ...(vault ? { vault: { account: vault.account, posture: vault.posture, reportHash: vault.reportHash } } : {}),
      ledgerSignatures: 'classical-only',
    });
    return { report, details: accounts.map((a) => a.report), ...(vault ? { vault } : {}), plans, ...evidenceFor([report.payload.signerDeclaration]), verify: VERIFY_HOW };
  },
});

// ─── Agent 5: vault guard (the node co-signs for a period; pay first) ────────

const vgStore = await fileJobStore(`${DATA}/vault-guard`);
const approvalsFile = (vault: string) => `${DATA}/vault-guard/approvals-${vault}.jsonl`;
const decisionsFile = (jobId: string) => `${DATA}/vault-guard/decisions-${jobId}.jsonl`;
const alertsFile = (vault: string) => `${DATA}/vault-guard/alerts-${vault}.jsonl`;
async function readJsonl<T>(path: string): Promise<T[]> {
  try { return (await Deno.readTextFile(path)).split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l) as T); } catch (e) { onlyMissing(e); return []; }
}
async function guardPeriod(jobId: string): Promise<{ start: number; end: number } | null> {
  const paid = (await vgStore.eventsFor!(jobId)).find((e) => e.type === 'StagePaid' && e.stage === 0);
  if (!paid) return null;
  const start = Date.parse(paid.at);
  return { start, end: start + VAULT_GUARD_DAYS * DAY };
}
/**
 * When the vault's guarding began: its first paid period. Earlier outflows (the payment for that first period,
 * anything before the setup) are not the guard's to account for.
 */
async function vaultSince(vault: string): Promise<number> {
  let first = Infinity;
  for (const j of await vaultGuard.jobs()) {
    if ((j.input as VaultGuardInput).account !== vault) continue;
    const e = (await vgStore.eventsFor!(j.jobId)).find((x) => x.type === 'StagePaid' && x.stage === 0);
    if (e) first = Math.min(first, Date.parse(e.at));
  }
  return first;
}
const since = <T extends { closeTime: string }>(rows: T[], from: number) => rows.filter((r) => Date.parse(r.closeTime) >= from);
/** Approvals for one vault (every period), as recorded before each co-signed blob was handed out. */
const vaultApprovals = (vault: string) => readJsonl<OutflowApproval>(approvalsFile(vault));
/** Payment transactions by hash (validated transactions never change). */
const paymentTxs = new Map<string, Record<string, unknown>>();
/**
 * Every paid job for a vault, in payment order, authorised in turn (vault.ts authorizeGuardJob): the vault must pay,
 * and a policy change must be paid without the guard. Returns this job's verdict.
 */
async function guardAuth(jobId: string): Promise<ReturnType<typeof authorizeGuardJob>> {
  const me = await vaultGuard.job(jobId);
  if (!me) return { ok: false, code: 'not-paid', message: 'Unknown job.' };
  const vault = (me.job.input as VaultGuardInput).account;
  const guard = (await guardWalletFor(GUARD_SECRET!, NETWORK, vault)).classicAddress;
  const paid: Array<{ jobId: string; at: string; txHash: string; input: VaultGuardInput }> = [];
  for (const j of await vaultGuard.jobs()) {
    if ((j.input as VaultGuardInput).account !== vault) continue;
    const e = (await vgStore.eventsFor!(j.jobId)).find((x) => x.type === 'StagePaid' && x.stage === 0) as { at: string; txHash: string } | undefined;
    if (e) paid.push({ jobId: j.jobId, at: e.at, txHash: e.txHash, input: j.input as VaultGuardInput });
  }
  paid.sort((a, b) => a.at.localeCompare(b.at));
  let current: string | null = null;
  for (const j of paid) {
    if (!paymentTxs.has(j.txHash)) paymentTxs.set(j.txHash, (await ledger<{ tx_json: Record<string, unknown> }>('tx', { transaction: j.txHash, api_version: 2 })).tx_json);
    const verdict = authorizeGuardJob({ vault, guard, policyHash: await policyHash(fullPolicy(j.input.policy, vault, guard, NETWORK)), payment: paymentTxs.get(j.txHash)!, currentPolicyHash: current });
    if (verdict.ok) current = verdict.policyHash;
    if (j.jobId === jobId) return verdict;
  }
  return { ok: false, code: 'not-paid', message: 'The period is not paid yet.' };
}
/** Co-sign requests run one at a time, so two requests can never both fit the same window. */
let cosignQueue: Promise<unknown> = Promise.resolve();
const lastReconcile = new Map<string, number>();

async function reconcileVault(jobId: string, x: VaultGuardInput, guard: string): Promise<ReconReport> {
  const policy = fullPolicy(x.policy, x.account, guard, NETWORK);
  const { validated } = await readVault(x.account);
  const recon = await reconcileOutflows(policy, await vaultApprovals(x.account), since(validated, await vaultSince(x.account)));
  const alerted = new Set((await readJsonl<{ payload: { hash: string } }>(alertsFile(x.account))).map((a) => a.payload.hash));
  for (const f of recon.findings.filter((f) => f.state === 'unapproved' && !alerted.has(f.hash))) {
    const alert = await signed('VaultOutflowUnapproved', `${POW}/vaults/${x.account}`, { jobId, account: x.account, hash: f.hash, type: f.type, destination: f.destination ?? null, asset: f.asset ?? null, amount: f.amount ?? null, at: f.at, message: f.message });
    await Deno.writeTextFile(alertsFile(x.account), JSON.stringify(alert) + '\n', { append: true });
    console.warn(`[agents] vault ${x.account}: UNAPPROVED outflow ${f.hash} (${f.amount ?? '?'} ${f.asset ?? ''})`);
    if (x.alertUrl) await fetch(x.alertUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(alert), signal: AbortSignal.timeout(10_000) }).catch((e) => console.warn(`[agents] alert POST to ${x.alertUrl} failed: ${(e as Error).message}`));
  }
  lastReconcile.set(jobId, Date.now());
  return recon;
}

const vaultGuard = createPaidAgent({
  offer: defineAgentOffer({
    name: 'CAPPZ vault guard',
    description: `This node becomes your pooled XRPL account's guard co-signer for ${VAULT_GUARD_DAYS} days. With the master key off and the guard required by the signer list, a stolen operator key (or all of them) cannot move money; the guard co-signs only inside your outflow policy (allowed destinations, per-payment and rolling-window caps, the account's next sequence only, never a key or signer change). Every decision is signed, outflows are reconciled every 10 minutes with an alert on any the guard did not approve, and the period ends with a signed report. Pay first; the report is free.`,
    payTo: PAY_TO, network: NETWORK, currency: 'XRP', price: VAULT_GUARD_PRICE,
    stages: [
      { label: `Pay: guard active for ${VAULT_GUARD_DAYS} days`, kind: 'upfront', share: 1, deliverable: `POST ${PUBLIC_BASE}/vault-guard/cosign/<jobId> co-signs in-policy transactions for ${VAULT_GUARD_DAYS} days; every decision signed` },
      { label: 'Period ended: signed report', kind: 'completion', share: 0, deliverable: 'Every decision, the period\'s reconciliation and the setup check at the end, signed (JSON). Nothing more to pay.' },
    ],
  }),
  store: vgStore,
  work: async ({ jobId, input }) => {
    const x = input as VaultGuardInput;
    const p = await guardPeriod(jobId);
    if (!p) throw new Error('The payment is not recorded yet.');
    if (!GUARD_SECRET) throw new Error('This node no longer offers the vault guard (CAPPZ_VAULT_GUARD_SECRET unset).');
    const guard = (await guardWalletFor(GUARD_SECRET, NETWORK, x.account)).classicAddress;
    while (Date.now() < p.end) await sleep(Math.min(DAY, p.end - Date.now()));
    const recon = await reconcileVault(jobId, x, guard);
    const { setup } = await readVault(x.account, 1);
    const check = checkSignerSetup({ account: x.account, guard }, setup, x.recovery ?? []);
    const decisions = await readJsonl<Signed>(decisionsFile(jobId));
    const alerts = (await readJsonl<Signed>(alertsFile(x.account))).filter((a) => Date.parse(a.timestamp) >= p.start);
    const authorized = await guardAuth(jobId);
    const report = await signed('VaultGuardPeriodClosed', `${POW}/vaults/${x.account}`, {
      jobId, account: x.account, guard, label: x.label ?? null,
      periodStart: new Date(p.start).toISOString(), periodEnd: new Date(p.end).toISOString(),
      decisions: decisions.length, approved: decisions.filter((d) => (d.payload as { approved?: boolean }).approved).length,
      decisionsSha256: await sha256HexOf(JSON.stringify(decisions)),
      reconciliation: { clean: recon.clean, reportHash: recon.reportHash, unapproved: recon.findings.filter((f) => f.state === 'unapproved').length },
      alerts: alerts.length, setupAtEnd: check.state, setupFindings: check.findings,
      authorized: authorized.ok ? true : { code: authorized.code, message: authorized.message },
    });
    const named = [...decisions, ...alerts].map((r) => (r.payload as { signerDeclaration?: string }).signerDeclaration);
    return { report, decisions, alerts, reconciliation: recon, ...evidenceFor([report.payload.signerDeclaration, ...named]), verify: VERIFY_HOW };
  },
});

/** A co-sign request for an active period: evaluate against the policy and the ledger, record, sign. */
function cosign(jobId: string, x: VaultGuardInput, tx: Record<string, unknown>): Promise<{ code: number; body: unknown }> {
  const run = async () => {
    const guardWallet = await guardWalletFor(GUARD_SECRET!, NETWORK, x.account);
    const policy = fullPolicy(x.policy, x.account, guardWallet.classicAddress, NETWORK);
    const info = await ledger<{ account_data: { Sequence: number } }>('account_info', { account: x.account, ledger_index: 'current' });
    const current = await ledger<{ ledger_current_index: number }>('ledger_current', {});
    const approvals = await vaultApprovals(x.account);
    const read = await readVault(x.account);
    const setup = read.setup;
    const validated = since(read.validated, await vaultSince(x.account));
    const recon = await reconcileOutflows(policy, approvals, validated);
    const validatedIntents = new Set(await Promise.all(validated.filter((v) => v.tx.Account === x.account).map((v) => outflowIntentHash(v.tx))));
    const ctx = { nextSequence: info.account_data.Sequence, currentLedger: current.ledger_current_index, spent: windowSpent(recon.spent, approvals, validatedIntents, current.ledger_current_index) };
    const now = new Date().toISOString();
    const { decision, txBlob } = await guardCosign(policy, ctx, tx, guardWallet, now);
    if (decision.approved) await Deno.writeTextFile(approvalsFile(x.account), JSON.stringify(decision.approval) + '\n', { append: true });
    const record = await signed('VaultCosignDecided', `${POW}/vaults/${x.account}`, {
      jobId, account: x.account, approved: decision.approved,
      ...(decision.approved ? { approval: decision.approval } : { reasons: decision.reasons }),
    });
    await Deno.writeTextFile(decisionsFile(jobId), JSON.stringify(record) + '\n', { append: true });
    const setupState = checkSignerSetup(policy, setup, x.recovery ?? []).state;
    return { code: decision.approved ? 200 : 422, body: { approved: decision.approved, ...(decision.approved ? { txBlob, approval: decision.approval } : { reasons: decision.reasons }), record, setup: setupState, ...(setupState !== 'guard-load-bearing' ? { warning: 'The guard is not load-bearing on this account yet: a key other than the guard can still move money. Run the setup (GET …/vault-guard/guard/<account>).' } : {}) } };
  };
  const pr = cosignQueue.then(run, run); cosignQueue = pr.catch(() => null); return pr;
}

// ─── Payment watching ────────────────────────────────────────────────────────
// timestamp: agent.tick(). webhook: its completion work waits for the period, and
// tick() waits for running work, so payments are matched here and work is (re)started
// with agent.work(), which never runs a stage twice at once.

/** For agents whose work waits (webhook: the period; draw: the draw time), which tick() would wait for too. */
async function watchLong(agent: PaidAgent): Promise<void> {
  const open = (await agent.jobs()).filter((j) => j.state !== 'completed' && j.state !== 'cancelled');
  const incoming = new Map<string, Awaited<ReturnType<typeof rpcLedgerReader.incoming>>>();
  for (const j of open) {
    const v = await agent.job(j.jobId);
    if (v?.pay) {
      const to = v.pay.destination;
      if (!incoming.has(to)) incoming.set(to, await rpcLedgerReader.incoming(NETWORK, to));
      for (const t of incoming.get(to)!.filter((t) => t.destinationTag === v.pay!.destinationTag)) {
        const c = await agent.claimPayment(j.jobId, t.hash).catch(() => null);
        if (c?.state === 'paid') break;
      }
    }
    const after = await agent.job(j.jobId);
    // Work already running is not started twice (the kit keeps one per job); a failure is retried up to MAX_AUTO_RETRIES.
    const failures = after?.job.stages.find((s) => s.state === 'failed')?.failures ?? 0;
    if (after?.job.state === 'working') void agent.work(j.jobId);
    else if (after?.job.state === 'failed' && failures < MAX_AUTO_RETRIES) void agent.retry(j.jobId);
  }
}
let ticking = false;
let lastTrialPurge = 0;
setInterval(async () => {
  if (ticking) return; ticking = true;
  try { await timestamp.tick(); } catch (e) { console.warn('[agents] timestamp tick:', (e as Error).message); }
  try { await watchLong(webhook); } catch (e) { console.warn('[agents] webhook watch:', (e as Error).message); }
  try { await watchLong(draw); } catch (e) { console.warn('[agents] draw watch:', (e as Error).message); }
  try { await vaultCheck.tick(); } catch (e) { console.warn('[agents] vault-check tick:', (e as Error).message); }
  try { await keyExposureAgent.tick(); } catch (e) { console.warn('[agents] key-exposure tick:', (e as Error).message); }
  try { await watchLong(vaultGuard); } catch (e) { console.warn('[agents] vault-guard watch:', (e as Error).message); }
  if (sealed) try { await watchLong(sealed.agent); await sealed.purgeExpired(); } catch (e) { console.warn('[agents] sealed-store watch:', (e as Error).message); }
  if (deadman) try { await watchLong(deadman.agent); await deadman.tick(); } catch (e) { console.warn('[agents] deadman watch:', (e as Error).message); }
  if (xmlValidate.on) try { await xmlValidate.agent.tick(); } catch (e) { console.warn('[agents] xml-validate tick:', (e as Error).message); }
  try { await align.agent.tick(); } catch (e) { console.warn('[agents] align tick:', (e as Error).message); }
  try { await snapshot.agent.tick(); } catch (e) { console.warn('[agents] snapshot tick:', (e as Error).message); }
  try { await watchLong(wakeup.agent); } catch (e) { console.warn('[agents] wakeup watch:', (e as Error).message); }
  try { await watchLong(monitor.agent); } catch (e) { console.warn('[agents] monitor watch:', (e as Error).message); }
  for (const [name, a] of Object.entries(outflow.agents)) {
    try { if (name === 'delegation-exposure') await a.agent.tick(); else await watchLong(a.agent); } catch (e) { console.warn(`[agents] ${name} watch:`, (e as Error).message); }
  }
  if (Date.now() - lastTrialPurge > 3_600_000) { lastTrialPurge = Date.now(); for (const t of allTrials) await t.purge().catch(() => 0); }
  // Active guard periods: reconcile each vault every 10 minutes (alerts on any outflow the guard did not approve).
  if (GUARD_SECRET) for (const j of (await vaultGuard.jobs().catch(() => [])).filter((j) => j.state === 'working')) {
    if (Date.now() - (lastReconcile.get(j.jobId) ?? 0) < VAULT_RECONCILE_MS) continue;
    const x = j.input as VaultGuardInput;
    if (!(await guardAuth(j.jobId).catch(() => ({ ok: false }))).ok) { lastReconcile.set(j.jobId, Date.now()); continue; }
    try { await reconcileVault(j.jobId, x, (await guardWalletFor(GUARD_SECRET, NETWORK, x.account)).classicAddress); } catch (e) { lastReconcile.set(j.jobId, Date.now()); console.warn(`[agents] vault ${x.account} reconcile:`, (e as Error).message); }
  }
  ticking = false;
}, 15_000);

// ─── HTTP ────────────────────────────────────────────────────────────────────

const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type, x-cappz-sealed-record', 'access-control-expose-headers': 'x-sha256, x-result-sha256', 'access-control-allow-methods': 'GET, POST, OPTIONS' };
const json = (code: number, body: unknown) => new Response(JSON.stringify(body, null, 2), { status: code, headers: { 'content-type': 'application/json; charset=utf-8', ...CORS } });

// ─── Agent 7: sealed store (sealedServer.ts; pay per period, ciphertext only) ─
// A store drive that is missing (an unplugged USB disk) turns the sealed store off; the other agents keep running.
const sealed = await createSealedStore({
  network: NETWORK, payTo: PAY_TO, pow: POW, publicBase: PUBLIC_BASE, nodeKeyHex: key.publicKeyHex,
  jobDir: `${DATA}/sealed-store`, storeDir: env('CAPPZ_SEALED_STORE_DIR', `${DATA}/sealed-store`)!,
  pricePerGb: SEALED_PRICE, settings: SEALED_SETTINGS, fileJobStore, signed, evidenceFor, verifyHow: VERIFY_HOW, json, cors: CORS,
}).catch((e) => { console.error(`[agents] sealed store off: its folder ${env('CAPPZ_SEALED_STORE_DIR', `${DATA}/sealed-store`)} is unavailable (${(e as Error).message}). Reconnect the drive and restart the agents.`); return null; });
// ─── Agent 8: ISO 20022 / FpML validation (xmlValidate.ts; pay on completion, message never kept) ─
const xmlValidate = await createXmlValidate({
  network: NETWORK, payTo: PAY_TO, pow: POW, publicBase: PUBLIC_BASE, nodeKeyHex: key.publicKeyHex,
  jobDir: `${DATA}/xml-validate`, price: XML_VALIDATE_PRICE, xsdDir: env('CAPPZ_XSD_DIR'),
  fileJobStore, signed, evidenceFor, verifyHow: VERIFY_HOW, json,
});
// ─── Agent 8b: world-model alignment check (align.ts; pay on completion, specs never kept) ─
const align = await createAlign({
  network: NETWORK, payTo: PAY_TO, pow: POW, publicBase: PUBLIC_BASE, nodeKeyHex: key.publicKeyHex,
  jobDir: `${DATA}/align`, price: ALIGN_PRICE, fileJobStore, signed, evidenceFor, verifyHow: VERIFY_HOW, json,
});
// ─── Agent 8c: world-model alignment proof (prove.ts; paid before the work; Lean runs on the prover service) ─
const prove = PROVER_URL && PROVER_TOKEN ? await createProve({
  network: NETWORK, payTo: PAY_TO, pow: POW, publicBase: PUBLIC_BASE, nodeKeyHex: key.publicKeyHex,
  jobDir: `${DATA}/prove`, price: PROVE_PRICE, proverUrl: PROVER_URL, proverToken: PROVER_TOKEN,
  fileJobStore, signed, evidenceFor, verifyHow: VERIFY_HOW, json,
}) : null;
if (prove) setInterval(() => { prove.tick().catch((e) => console.warn('[agents] prove tick:', (e as Error).message)); }, 15_000);
else console.log('[agents] prove is off: set CAPPZ_PROVER_URL and CAPPZ_PROVER_TOKEN to sell world-model proofs.');
// ─── Agent 9: dead-man switch (deadmanServer.ts; pay per 30 days; check-ins are the owner's own XRPL transactions) ─
const deadman = DEADMAN_SECRET ? await createDeadman({
  network: NETWORK, payTo: PAY_TO, pow: POW, publicBase: PUBLIC_BASE, nodeKeyHex: key.publicKeyHex, dataDir: `${DATA}/deadman`,
  secret: DEADMAN_SECRET, prices: DEADMAN_PRICES, maxContentBytes: DEADMAN_MAX_CONTENT, pollMs: DEADMAN_POLL_MS,
  ledger: (method, params) => xrplRpc(NETWORK, method, params) as never, fileJobStore, signed, evidenceFor, verifyHow: VERIFY_HOW, json, cors: CORS,
  claimPage: DEADMAN_CLAIM_PAGE,
  ...(DEADMAN_EMAIL_URL && DEADMAN_EMAIL_KEY && DEADMAN_EMAIL_FROM ? { email: { send: async (to: string[], subject: string, text: string) => {
    const r = await fetch(DEADMAN_EMAIL_URL, { method: 'POST', headers: { authorization: `Bearer ${DEADMAN_EMAIL_KEY}`, 'content-type': 'application/json' }, body: JSON.stringify({ from: DEADMAN_EMAIL_FROM, to, subject, text }), signal: AbortSignal.timeout(15_000) });
    if (!r.ok) throw new Error(`email provider ${r.status}`);
  } } } : {}),
}) : null;
// ─── Agents 10–12 (16.9.0): wakeup, snapshot, monitor — public addresses only (publicUrl.ts), free testnet trial (trial.ts) ─
const OWN_HOSTS = [new URL(PUBLIC_BASE).hostname, ...(env('CAPPZ_AGENT_PEER_BASE') ? [new URL(env('CAPPZ_AGENT_PEER_BASE')!).hostname] : [])];
const trialsFor = (agent: string) => (NETWORK === 'mainnet' || !TRIAL_UNTIL ? null : createTrials({ network: NETWORK, until: TRIAL_UNTIL, perCallerPerDay: TRIAL_PER_CALLER, perDay: TRIAL_PER_DAY, dir: `${DATA}/trials` }, agent));
const watchDeps = { network: NETWORK, payTo: PAY_TO, pow: POW, publicBase: PUBLIC_BASE, nodeKeyHex: key.publicKeyHex, ownHosts: OWN_HOSTS, fileJobStore, signed, evidenceFor, verifyHow: VERIFY_HOW, json };
const trials = { wakeup: trialsFor('wakeup'), snapshot: trialsFor('snapshot'), monitor: trialsFor('monitor') };
const wakeup = await createWakeup({ ...watchDeps, jobDir: `${DATA}/wakeup`, price: WAKEUP_PRICE, maxDays: WAKEUP_MAX_DAYS, trials: trials.wakeup });
const snapshot = await createSnapshot({ ...watchDeps, jobDir: `${DATA}/snapshot`, price: SNAPSHOT_PRICE, trials: trials.snapshot });
const monitor = await createMonitor({ ...watchDeps, jobDir: `${DATA}/monitor`, pricePerDay: MONITOR_PRICE, trials: trials.monitor });
// ─── Agents 13–15 (16.10.0): outflow guard, outflow watch, delegation exposure ─
const outflow = await createOutflow({
  network: NETWORK, payTo: PAY_TO, pow: POW, publicBase: PUBLIC_BASE, nodeKeyHex: key.publicKeyHex, dataDir: `${DATA}/outflow`,
  secret: OUTFLOW_SECRET, prices: OUTFLOW_PRICES, guardDays: OUTFLOW_DAYS, endpoints: LEDGER_ENDPOINTS, auth: LEDGER_AUTH,
  xrplRpc: (net, method, params) => xrplRpc(net, method, params), ownHosts: OWN_HOSTS,
  fileJobStore, signed, evidenceFor, verifyHow: VERIFY_HOW, json,
});
console.log(`[agents] outflow: ledgers read here: ${outflow.offeredLedgers.join(', ') || 'none'}${OUTFLOW_SECRET ? '' : ' (guard off: set CAPPZ_OUTFLOW_GUARD_SECRET to offer it)'}`);
setInterval(() => { outflow.tick().catch((e) => console.warn('[agents] outflow tick:', (e as Error).message)); }, 5_000);
const allTrials = Object.values(trials).filter((t) => t !== null);
// 16.9.1: trials a restart interrupted carry on (their input is kept beside the result); paid jobs already resume via watchLong.
{ const resumed = (await wakeup.resumeTrials()) + (await monitor.resumeTrials()); if (resumed) console.log(`[agents] resumed ${resumed} free trial(s) interrupted by a restart`); }
if (NETWORK !== 'mainnet') console.log(TRIAL_UNTIL ? `[agents] free testnet trials of wakeup, snapshot and monitor until ${TRIAL_UNTIL} (${TRIAL_PER_CALLER} per caller per day)` : '[agents] no free trials (set CAPPZ_TRIAL_UNTIL on the testnet instance to offer them)');
if (!deadman) console.warn('[agents] dead-man switch off: set CAPPZ_DEADMAN_SECRET (32+ random characters, backed up) to offer it');
if (xmlValidate.on) console.log(`[agents] xml-validate: ${xmlValidate.loaded.length} schema set(s) loaded, manifest ${xmlValidate.schemas.manifestSha256.slice(0, 16)}…`);
else console.warn(`[agents] xml-validate off: ${xmlValidate.why}`);
const AGENTS: Record<string, { agent: PaidAgent; howToUse: string; validate: (input: unknown) => string | null; check?: (input: unknown) => Promise<string | null> }> = {
  ...(sealed ? { 'sealed-store': {
    agent: sealed.agent,
    howToUse: `Open a box: cappz-market hire ${PUBLIC_BASE}/sealed-store --input '{"gb":1,"writers":["<wallet address>"]}' --max ${SEALED_PRICE} (${SEALED_PRICE} XRP per GB per ${SEALED_SETTINGS.days} days). Then, free: publish encryption keys (POST ${PUBLIC_BASE}/sealed-store/keys), seal on your machine and write (POST ${PUBLIC_BASE}/sealed-store/boxes/<jobId>/objects), read (GET …/boxes/<jobId>). Renew: --input '{"renews":"<jobId>"}'. Client: @cappz/sdk/sealed (sealedStoreClient).`,
    validate: (i) => sealedInputProblem(i, SEALED_SETTINGS),
    check: (i) => sealed.check(i),
  } } : {}),
  timestamp: {
    agent: timestamp,
    howToUse: `cappz-market hire ${PUBLIC_BASE}/timestamp --input '{"sha256":"<64 hex>","note":"optional"}' --max ${TIMESTAMP_PRICE} — or POST /jobs {"input":{"sha256":"…"}} → pay the stage shown → GET /jobs/<id>/stages/0/result`,
    validate: (i) => {
      const x = i as { sha256?: unknown; note?: unknown };
      if (typeof x?.sha256 !== 'string' || !/^[0-9a-fA-F]{64}$/.test(x.sha256)) return 'input.sha256 must be a SHA-256 in hex (64 characters).';
      if (x.note !== undefined && (typeof x.note !== 'string' || x.note.length > 200)) return 'input.note, when given, is text of at most 200 characters.';
      return null;
    },
  },
  webhook: {
    agent: webhook,
    howToUse: `cappz-market hire ${PUBLIC_BASE}/webhook --input '{"label":"my source"}' --max ${WEBHOOK_PRICE} — pay the deposit, then POST JSON or text (≤ 64 KB) to ${PUBLIC_BASE}/webhook/hooks/<jobId>; after ${WEBHOOK_DAYS} days pay the rest and GET /jobs/<id>/stages/1/result`,
    validate: (i) => {
      const x = i as { label?: unknown } | null | undefined;
      if (x?.label !== undefined && (typeof x.label !== 'string' || x.label.length > 100)) return 'input.label, when given, is text of at most 100 characters.';
      return null;
    },
  },
  'vault-check': {
    agent: vaultCheck,
    howToUse: `cappz-market hire ${PUBLIC_BASE}/vault-check --input '{"account":"r…","guard":"r… (optional)","recovery":["r…"],"policy":{…} (optional)}' --max ${VAULT_CHECK_PRICE} — or POST /jobs → pay → GET /jobs/<id>/stages/0/result`,
    validate: checkInputProblem,
  },
  'key-exposure': {
    agent: keyExposureAgent,
    howToUse: `cappz-market hire ${PUBLIC_BASE}/key-exposure --input '{"accounts":["r…"],"vault":"r… never-signed vault (optional)","bufferXrp":20,"maxExposureDays":30}' --max ${KEY_EXPOSURE_PRICE} — or POST /jobs → pay → GET /jobs/<id>/stages/0/result`,
    validate: keyExposureInputProblem,
  },
  ...(GUARD_SECRET ? { 'vault-guard': {
    agent: vaultGuard,
    howToUse: `1. GET ${PUBLIC_BASE}/vault-guard/guard/<vault r-address> → your guard address and setup. 2. Set up the signer list with it and disable the master key (guardSetupTransactions in @cappz/sdk/marketplace). 3. cappz-market hire ${PUBLIC_BASE}/vault-guard --input '{"account":"r…","policy":{"destinations":[{"address":"r…","label":"…"}],"limits":[{"asset":"XRP","perTx":"20000000","perWindow":"50000000"}]},"recovery":["r…","r…"],"alertUrl":"https://… (optional)"}' --max ${VAULT_GUARD_PRICE}. 4. For each payment: autofill it for 2 signers, POST ${PUBLIC_BASE}/vault-guard/cosign/<jobId> {"tx":…} → txBlob; add one operator signature (multisign) and submit.`,
    validate: guardInputProblem,
  } } : {}),
  ...(deadman ? { deadman: {
    agent: deadman.agent,
    howToUse: `cappz-market deadman-create --node ${PUBLIC_BASE} --trustees trustees.json --threshold 2 --check-in-days 30 --grace-days 7 --content letter.pdf (builds and seals on your computer, pays ${DEADMAN_PRICES.year} XRP a year in advance, or --plan month at ${DEADMAN_PRICES.month} XRP a month, or --plan lifetime, arms with a transaction from your wallet). Check in: cappz-market deadman-checkin --switch <id>. Free: GET ${PUBLIC_BASE}/deadman/release-key/<switchId>, GET ${PUBLIC_BASE}/deadman/switches/<switchId>[/release|/content]. Client: @cappz/sdk/deadman.`,
    validate: (i) => deadmanInputProblem(i, NETWORK),
    check: (i) => deadman.check(i),
  } } : {}),
  ...(xmlValidate.on ? { 'xml-validate': {
    agent: xmlValidate.agent,
    howToUse: xmlValidate.howToUse,
    // POST /jobs is answered by xmlValidate.route (validation happens there, before any job exists).
    validate: () => 'Send {"input":{"xml":"…"}} to /xml-validate/jobs.',
  } } : {}),
  // POST /jobs is answered by align.route (the check happens there, before any job exists).
  align: { agent: align.agent, howToUse: align.howToUse, validate: align.validate },
  // POST /jobs is answered by prove.route (the check and the prover's health come first, before any job exists).
  ...(prove ? { prove: { agent: prove.agent, howToUse: prove.howToUse, validate: prove.validate } } : {}),
  wakeup: { agent: wakeup.agent, howToUse: wakeup.howToUse, validate: wakeup.validate },
  snapshot: { agent: snapshot.agent, howToUse: snapshot.howToUse, validate: snapshot.validate },
  monitor: { agent: monitor.agent, howToUse: monitor.howToUse, validate: monitor.validate },
  ...outflow.agents,
  draw: {
    agent: draw,
    howToUse: `cappz-market hire ${PUBLIC_BASE}/draw --input '{"entries":["ann","bob","cy"],"winners":1,"public":true}' --max ${DRAW_PRICE} — or POST /jobs → pay the one stage → GET ${PUBLIC_BASE}/draw/commitments/<jobId> (share it before the draw) → after drawAt GET /jobs/<id>/stages/1/result (free)`,
    validate: (i) => drawInputProblem(i, Date.now(), DRAW_MAX_DAYS),
  },
};

// ─── Docs: guide (HTML), llms.txt, per-agent SKILL.md, verifier, OpenAPI ──────
// Templates in ./docs, filled with live values and re-read per request (edit without restarting).

const DOCS_DIR = new URL('./docs/', import.meta.url);
const VARS = docVars({
  publicBase: PUBLIC_BASE, network: NETWORK, payTo: PAY_TO, nodePublicKeyHex: key.publicKeyHex,
  timestampPrice: TIMESTAMP_PRICE, webhookPrice: WEBHOOK_PRICE, webhookDays: WEBHOOK_DAYS,
  drawPrice: DRAW_PRICE, drawMaxDays: DRAW_MAX_DAYS, drawMinLeadSeconds: DRAW_MIN_LEAD_MS / 1000,
  vaultCheckPrice: VAULT_CHECK_PRICE, vaultGuardPrice: VAULT_GUARD_PRICE, vaultGuardDays: VAULT_GUARD_DAYS,
  keyExposurePrice: KEY_EXPOSURE_PRICE, xmlValidatePrice: XML_VALIDATE_PRICE, alignPrice: ALIGN_PRICE, provePrice: PROVE_PRICE,
  wakeupPrice: WAKEUP_PRICE, wakeupMaxDays: WAKEUP_MAX_DAYS, snapshotPrice: SNAPSHOT_PRICE, monitorPricePerDay: MONITOR_PRICE,
  outflowGuardPricePerLeg: OUTFLOW_PRICES.guardPerLeg, outflowGuardDays: OUTFLOW_DAYS, outflowWatchPricePerLegDay: OUTFLOW_PRICES.watchPerLegDay, delegationExposurePrice: OUTFLOW_PRICES.exposure, outflowLedgers: outflow.offeredLedgers,
  trialUntil: NETWORK === 'mainnet' ? '' : TRIAL_UNTIL ?? '', deadmanPrice: DEADMAN_PRICES.year, deadmanMonthPrice: DEADMAN_PRICES.month,
  sealedPricePerGb: SEALED_PRICE, sealedDays: SEALED_SETTINGS.days, sealedGraceDays: SEALED_SETTINGS.graceDays,
  sealedMaxGb: SEALED_SETTINGS.maxGb, sealedMaxObjectMb: SEALED_SETTINGS.maxObjectBytes / 1024 ** 2,
  peerBase: env('CAPPZ_AGENT_PEER_BASE', '')!.replace(/\/+$/, ''),
});
async function doc(path: string): Promise<Response> {
  const d = DOC_FILES[path];
  const text = renderDoc(await Deno.readTextFile(new URL(d.file, DOCS_DIR)), VARS);
  return new Response(text, { headers: { 'content-type': d.type, 'cache-control': 'public, max-age=300', ...CORS } });
}
const docsFor = (name?: string) => ({
  guide: `${PUBLIC_BASE}/${name ? `#try-${name}` : ''}`, llms: `${PUBLIC_BASE}/llms.txt`, openapi: `${PUBLIC_BASE}/openapi.json`,
  ...(name ? { skill: `${PUBLIC_BASE}/${name}/SKILL.md` } : { skills: Object.keys(AGENTS).map((n) => `${PUBLIC_BASE}/${n}/SKILL.md`) }),
  verifier: `${PUBLIC_BASE}/verify.mjs`,
  agentCard: `${PUBLIC_BASE.replace(/\/agents$/, '')}/.well-known/agent-card.json`,
});
const signerInfo = () => ({ declaredBy: vouch ? { xrplAddress: vouch.address, walletPublicKey: vouch.wallet, declarationHash: vouch.hash, ...(vouch.anchor ? { onLedger: { network: vouch.anchor.network, txHash: vouch.anchor.txHash.toUpperCase() } } : {}), expiresAt: vouch.expiresAt, renewal: renewalOf(vouch.expiresAt), isPayTo: vouch.address === PAY_TO } : null });
/** 16.7.0 — the instance's signed A2A card. Signing follows signed(): paused (served unsigned) while no valid declaration vouches for the key. */
async function agentCard(): Promise<Response> {
  const peer = env('CAPPZ_AGENT_PEER_BASE', '')!.replace(/\/+$/, '');
  const paused = (mustBeDeclared() && !vouch) || (!!vouch && Date.now() >= Date.parse(vouch.expiresAt));
  const card = await nodeAgentCard({
    publicBase: PUBLIC_BASE, network: NETWORK, payTo: PAY_TO, version: sdkPackage.version,
    agents: Object.entries(AGENTS).map(([id, a]) => ({ id, card: a.agent.card(), howToUse: a.howToUse })),
    peer: peer ? { base: peer, network: NETWORK === 'mainnet' ? 'testnet' : 'mainnet' } : null,
    signer: { publicKeyHex: key!.publicKeyHex, declaredBy: signerInfo().declaredBy, ...(vouch?.declaration ? { keyDeclaration: vouch.declaration } : {}) },
  }, paused ? null : async (bytes) => new Uint8Array(await crypto.subtle.sign('Ed25519', key!.privateKey, bytes as BufferSource)));
  return new Response(JSON.stringify(card, null, 2), { headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=300', ...(paused ? { 'x-cappz-card-signing': 'paused: no valid declaration of the node key' } : {}), ...CORS } });
}
const wantsHtml = (req: Request) => (req.headers.get('accept') ?? '').includes('text/html');

function openapi(): unknown {
  const job = { type: 'object', description: 'Job view: job (id, state, stages) and pay (the next stage due: amount, destination, destinationTag, preparedTx).' };
  const pay = { description: 'Payment required: { message, resultSha256, pay: { amount, currency, destination, destinationTag, preparedTx } }' };
  const idParam = { name: 'jobId', in: 'path', required: true, schema: { type: 'string', pattern: '^job-[0-9a-f]{16}$' } };
  const agentPaths = (name: string, input: unknown) => ({
    [`/${name}/agent`]: { get: { summary: `Agent card: price, stages, payTo, network, signer`, responses: { 200: { description: 'Card' } } } },
    [`/${name}/jobs`]: { post: { summary: 'Open a job', requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['input'], properties: { input } } } } }, responses: { 200: { description: 'Opened', content: { 'application/json': { schema: job } } }, 422: { description: 'Bad input' } } } },
    [`/${name}/jobs/{jobId}`]: { get: { summary: 'Job state', parameters: [idParam], responses: { 200: { description: 'Job', content: { 'application/json': { schema: job } } } } } },
    [`/${name}/jobs/{jobId}/payments`]: { post: { summary: 'Report a payment (optional: payments are matched automatically within ~15 s)', parameters: [idParam], requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['txHash'], properties: { txHash: { type: 'string' } } } } } }, responses: { 200: { description: 'Recorded' }, 409: { description: 'Not a validated payment of this stage, or already used' } } } },
    [`/${name}/jobs/{jobId}/retry`]: { post: { summary: 'Retry failed work (paid stages stay paid)', parameters: [idParam], responses: { 200: { description: 'Job' } } } },
    [`/${name}/jobs/{jobId}/stages/{n}/result`]: { get: { summary: 'Stage result: 402 until paid, then the bytes (header x-result-sha256)', parameters: [idParam, { name: 'n', in: 'path', required: true, schema: { type: 'integer', minimum: 0 } }], responses: { 200: { description: 'Result JSON (signed)' }, 402: pay, 409: { description: 'Not ready yet' } } } },
  });
  return {
    openapi: '3.1.0',
    info: { title: `CAPPZ paid agents (${new URL(PUBLIC_BASE).host}, ${NETWORK})`, version: '1.0.0', description: `Pay-per-job agents paid in XRP on the XRP Ledger (${NETWORK}) to ${PAY_TO}. Results are signed with Ed25519 key ${key!.publicKeyHex}. No auth: pay each stage with its destinationTag. Guide: ${PUBLIC_BASE}/  llms.txt: ${PUBLIC_BASE}/llms.txt` },
    servers: [{ url: PUBLIC_BASE }],
    paths: {
      ...agentPaths('timestamp', { type: 'object', required: ['sha256'], properties: { sha256: { type: 'string', pattern: '^[0-9a-fA-F]{64}$' }, note: { type: 'string', maxLength: 200 } } }),
      ...agentPaths('webhook', { type: 'object', properties: { label: { type: 'string', maxLength: 100 } } }),
      ...agentPaths('sealed-store', { type: 'object', description: 'Open a box ({gb, writers, label?}) or renew one ({renews, gb?}).', properties: { gb: { type: 'integer', minimum: 1 }, writers: { type: 'array', minItems: 1, maxItems: 20, items: { type: 'string', pattern: '^0[23][0-9a-f]{64}$' } }, label: { type: 'string', maxLength: 100 }, renews: { type: 'string', pattern: '^job-[0-9a-f]{16}$' } } }),
      '/sealed-store/keys': { post: { summary: 'Key directory: publish a wallet-signed encryption key declaration (free)', requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['declaration'], properties: { declaration: { type: 'object' } } } } } }, responses: { 200: { description: 'Stored' }, 422: { description: 'Not a valid encryption declaration' } } } },
      '/sealed-store/keys/revocations': { post: { summary: 'Key directory: publish a wallet-signed revocation (free)', requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['revocation'], properties: { revocation: { type: 'object' } } } } } }, responses: { 200: { description: 'Stored' } } } },
      '/sealed-store/keys/{wallet}': { get: { summary: 'Key directory: a wallet\'s declarations and revocations (verify them yourself: evaluateKey)', parameters: [{ name: 'wallet', in: 'path', required: true, schema: { type: 'string', pattern: '^0[23][0-9a-f]{64}$' } }], responses: { 200: { description: '{wallet, declarations, revocations}' } } } },
      '/sealed-store/boxes/{boxId}': { get: { summary: 'A box: writers, quota, usage, state, periods and every {record, receipt}', parameters: [{ ...idParam, name: 'boxId' }], responses: { 200: { description: 'Box' }, 404: { description: 'Unknown box' } } } },
      '/sealed-store/boxes/{boxId}/objects': { post: { summary: 'Write sealed bytes (body) under a wallet-signed write record (header x-cappz-sealed-record, base64url JSON)', parameters: [{ ...idParam, name: 'boxId' }], requestBody: { required: true, content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } } }, responses: { 200: { description: '{writeId, receipt}' }, 402: { description: 'Box not paid' }, 403: { description: 'Not a writer' }, 409: { description: 'parent is not the current version' }, 410: { description: 'Box not in a paid period' }, 413: { description: 'Object too large' }, 422: { description: 'Bad record or bytes' }, 507: { description: 'Quota full' } } } },
      '/sealed-store/boxes/{boxId}/purges': { post: { summary: 'Free one version\'s bytes under a wallet-signed purge record', parameters: [{ ...idParam, name: 'boxId' }], requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['record'], properties: { record: { type: 'object' } } } } } }, responses: { 200: { description: '{purgeId, receipt}' } } } },
      '/sealed-store/boxes/{boxId}/blobs/{sha256}': { get: { summary: 'The stored (sealed) bytes of a live version', parameters: [{ ...idParam, name: 'boxId' }, { name: 'sha256', in: 'path', required: true, schema: { type: 'string', pattern: '^[0-9a-f]{64}$' } }], responses: { 200: { description: 'Bytes (header x-sha256)' }, 404: { description: 'No live version has these bytes' }, 410: { description: 'Box past its grace period' } } } },
      ...agentPaths('draw', {
        type: 'object', description: 'Either entries, or entriesSha256 with count.',
        properties: {
          entries: { type: 'array', minItems: 1, maxItems: 10_000, items: { type: 'string', minLength: 1, maxLength: 200 }, description: 'The list; each entry is one ticket.' },
          entriesSha256: { type: 'string', pattern: '^[0-9a-fA-F]{64}$', description: 'SHA-256 of the UTF-8 JSON array of entries (JSON.stringify), when the list stays private.' },
          count: { type: 'integer', minimum: 1, maximum: 1_000_000 },
          winners: { type: 'integer', minimum: 1, maximum: 1000, default: 1 },
          drawAt: { type: 'string', format: 'date-time', description: `When the draw happens: at most ${DRAW_MAX_DAYS} days ahead; never sooner than ${DRAW_MIN_LEAD_MS / 1000} s after the commitment (the default).` },
          label: { type: 'string', maxLength: 100 },
          public: { type: 'boolean', default: false, description: 'Serve the result (with entries, if sent) at /draw/draws/{jobId}.' },
        },
      }),
      ...agentPaths('vault-check', {
        type: 'object', required: ['account'],
        properties: {
          account: { type: 'string', description: 'The pooled account to check (XRPL classic address).' },
          guard: { type: 'string', description: 'The guard co-signer it should require.' },
          recovery: { type: 'array', maxItems: 8, items: { type: 'string' }, description: 'Offline recovery signers (treated as offline, not online keys).' },
          policy: { type: 'object', description: 'Optional outflow policy (destinations, limits): adds the worst case and reconciliation.' },
          approvals: { type: 'array', description: 'The guard\'s recorded approvals (with policy): every recent outflow is matched against them.' },
          limit: { type: 'integer', minimum: 1, maximum: 400, default: 200 },
        },
      }),
      ...agentPaths('key-exposure', {
        type: 'object', required: ['accounts'],
        properties: {
          accounts: { type: 'array', minItems: 1, maxItems: 10, items: { type: 'string' }, description: 'XRPL classic addresses to check.' },
          vault: { type: 'string', description: 'A vault whose keys never signed: adds a quickSweep transaction per account (refused if the vault is exposed).' },
          bufferXrp: { type: 'number', minimum: 0, description: 'XRP to keep in each account above its reserve when sweeping.' },
          maxExposureDays: { type: 'integer', minimum: 1, maximum: 3650, default: 30, description: 'How long a signing key may stay exposed before rotation is due.' },
        },
      }),
      ...(deadman ? {
        ...agentPaths('deadman', { type: 'object', description: 'A new switch ({policy, periods?}: build it with buildSwitch in @cappz/sdk/deadman) or a renewal ({renews: switchId, periods?}); 1–12 periods of 30 days.', properties: { policy: { type: 'object' }, renews: { type: 'string', pattern: '^dms-[0-9a-f]{16}$' }, periods: { type: 'integer', minimum: 1, maximum: 12 } } }),
        '/deadman/release-key/{switchId}': { get: { summary: 'The node\'s release key for a switch id (free, signed): seal the policy\'s verifiers, outer shares and escrow preimages to it', parameters: [{ name: 'switchId', in: 'path', required: true, schema: { type: 'string', pattern: '^dms-[0-9a-f]{16}$' } }], responses: { 200: { description: '{switchId, releaseKey, record}' } } } },
        '/deadman/switches/{switchId}': { get: { summary: 'Public status: state, deadline, last check-in, paid until, signed records', parameters: [{ name: 'switchId', in: 'path', required: true, schema: { type: 'string' } }], responses: { 200: { description: 'Status' }, 404: { description: 'No paid switch' } } } },
        '/deadman/switches/{switchId}/content': { post: { summary: 'Upload the content ciphertext the policy names (once)', requestBody: { required: true, content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } } }, responses: { 200: { description: 'Stored' }, 422: { description: 'Not the content the policy names' } } }, get: { summary: 'The ciphertext, after the trigger only', responses: { 200: { description: 'Bytes' }, 403: { description: 'Not triggered' } } } },
        '/deadman/switches/{switchId}/release': { get: { summary: 'After the trigger: the inner boxes (one per trustee), escrow fulfillments and the signed trigger record', responses: { 200: { description: 'Release' }, 404: { description: 'Not released' } } } },
      } : {}),
      ...(xmlValidate.on ? {
        ...agentPaths('xml-validate', { type: 'object', required: ['xml'], properties: { xml: { type: 'string', maxLength: 1048576, description: 'One ISO 20022 or FpML message as UTF-8 text (at most 1 MB, no DOCTYPE). Validated when the job opens and never stored; 422 lists the loaded schemas when its namespace has none, 413 when too large.' } } }),
        '/xml-validate/schemas': { get: { summary: 'The schema sets this node validates against (free): namespace, family, FpML version, and the manifest SHA-256 results name', responses: { 200: { description: '{ schemaSet, loaded, validator, maxBytes }' } } } },
      } : {}),
      ...agentPaths('align', { type: 'object', required: ['from', 'to', 'alignment'], properties: { from: { type: 'object', description: 'Your world-model spec (cappz-world-model/1).' }, to: { type: 'object', description: 'The other agent\'s world-model spec (cappz-world-model/1).' }, alignment: { type: 'object', description: 'The alignment between them (cappz-world-model-alignment/1); get a free proposal with cappz-market align.' }, scope: { type: 'array', items: { type: 'string' }, maxItems: 200, description: 'Concept ids of "from" this interaction uses (default: every mapped concept).' } }, description: 'At most 512 KB in all. Checked when the job opens and never stored; 422 with the free report when it cannot be checked (malformed, another spec version, unknown scope), 413 when too large.' }),
      '/align/formats': { get: { summary: 'The formats, check version and limits this node uses (free)', responses: { 200: { description: '{ spec, alignment, report, checker, maxBytes, maxScope, docs }' } } } },
      ...(prove ? {
        ...agentPaths('prove', { type: 'object', required: ['from', 'to', 'alignment'], properties: { from: { type: 'object', description: 'Your world-model spec (cappz-world-model/1).' }, to: { type: 'object', description: 'The other agent\'s world-model spec (cappz-world-model/1).' }, alignment: { type: 'object', description: 'An alignment the free check finds equivalent or refines (cappz-world-model-alignment/1).' }, univalent: { type: 'boolean', description: 'Also prove the record types equal by set univalence (equivalent alignments only).' } }, description: `At most 512 KB and ${15} fields per concept. 422 when it cannot be proved, 503 when the prover is not answering or busy; nothing is due then. Paid before the work starts.` }),
        '/prove/jobs/{jobId}/inputs': { post: { summary: 'Send the same specs again when the node lost them after payment (accepted only when their SHA-256 match the job)', responses: { 200: { description: '{ ok, next }' }, 422: { description: 'Not this job\'s specs' } } } },
      } : {}),
      ...(GUARD_SECRET ? {
        ...agentPaths('vault-guard', {
          type: 'object', required: ['account', 'policy'],
          properties: {
            account: { type: 'string' },
            policy: { type: 'object', required: ['destinations', 'limits'], properties: { destinations: { type: 'array', items: { type: 'object', required: ['address', 'label'], properties: { address: { type: 'string' }, tag: { type: 'integer' }, label: { type: 'string' } } } }, limits: { type: 'array', items: { type: 'object', required: ['asset', 'perTx', 'perWindow'], properties: { asset: { type: 'string', description: 'XRP (drops) or <currency>/<issuer> (decimal)' }, perTx: { type: 'string' }, perWindow: { type: 'string' } } } }, windowHours: { type: 'number', default: 24 }, maxFeeDrops: { type: 'integer', default: 1000 }, maxLedgerAhead: { type: 'integer', default: 20 } } },
            recovery: { type: 'array', maxItems: 8, items: { type: 'string' } },
            alertUrl: { type: 'string', description: 'https URL that receives a signed alert for any outflow the guard did not approve.' },
            label: { type: 'string', maxLength: 100 },
          },
        }),
        '/vault-guard/guard/{account}': { get: { summary: 'The guard address this node uses for a vault (free), with the signer-list weights to set up', parameters: [{ name: 'account', in: 'path', required: true, schema: { type: 'string' } }], responses: { 200: { description: '{ guard, network, derivation, weights }' } } } },
        '/vault-guard/cosign/{jobId}': { post: { summary: 'Ask the guard to co-sign one prepared (autofilled, unsigned) transaction', parameters: [idParam], requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['tx'], properties: { tx: { type: 'object' } } } } } }, responses: { 200: { description: '{ approved: true, txBlob, approval, record }' }, 422: { description: '{ approved: false, reasons, record }' }, 402: { description: 'Not paid' }, 410: { description: 'Period ended' } } } },
        '/vault-guard/status/{jobId}': { get: { summary: 'Period, policy, decisions and the last reconciliation time', parameters: [idParam], responses: { 200: { description: 'Status' } } } },
      } : {}),
      ...agentPaths('wakeup', { type: 'object', required: ['url'], properties: {
        url: { type: 'string', format: 'uri', description: 'Your HTTPS endpoint (public address). Each call is a POST {record, verify}; record is a node-signed WakeupFired.' },
        at: { type: 'string', format: 'date-time', description: 'First call (at least a minute ahead). Or inMinutes.' },
        inMinutes: { type: 'number', minimum: 1, default: 1, description: 'First call, minutes after the payment is recorded.' },
        everyMinutes: { type: 'integer', minimum: 5, description: 'Interval, with count above 1.' },
        count: { type: 'integer', minimum: 1, maximum: 1000, default: 1, description: `Calls (price ${WAKEUP_PRICE} XRP each); the last within ${WAKEUP_MAX_DAYS} days.` },
        payload: { description: 'Any JSON (≤ 4 KB), returned to you in every call.' },
        label: { type: 'string', maxLength: 100 },
      } }),
      '/wakeup/status/{jobId}': { get: { summary: 'Schedule, next call, delivered/failed counts and the last attempts (free)', parameters: [idParam], responses: { 200: { description: 'Status' } } } },
      ...agentPaths('snapshot', { type: 'object', required: ['url'], properties: {
        url: { type: 'string', format: 'uri', description: 'A public http(s) URL (ports 80, 443, 8080, 8443).' },
        includeBody: { type: 'boolean', default: true, description: 'Return the body (base64, ≤ 5 MB); the signed record always holds its SHA-256.' },
        label: { type: 'string', maxLength: 100 },
      } }),
      ...agentPaths('monitor', { type: 'object', required: ['url'], properties: {
        url: { type: 'string', format: 'uri' },
        everyMinutes: { type: 'integer', minimum: 5, maximum: 60, default: 5 },
        days: { type: 'integer', minimum: 1, maximum: 30, default: 1, description: `Price ${MONITOR_PRICE} XRP per day.` },
        expectStatus: { type: 'array', items: { type: 'integer' }, minItems: 2, maxItems: 2, description: 'Inclusive status range counted as up (default [200, 399]).' },
        contains: { type: 'string', maxLength: 200, description: 'Text the body must contain.' },
        alertUrl: { type: 'string', format: 'uri', description: 'HTTPS URL that receives each signed up/down change.' },
        label: { type: 'string', maxLength: 100 },
      } }),
      '/monitor/status/{jobId}': { get: { summary: 'Uptime so far, outages, latency, the last 20 checks and alerts (free)', parameters: [idParam], responses: { 200: { description: 'Status' } } } },
      ...(NETWORK !== 'mainnet' && TRIAL_UNTIL ? Object.fromEntries(['wakeup', 'snapshot', 'monitor'].flatMap((n) => [
        [`/${n}/try`, { post: { summary: `Free testnet trial of ${n} until ${TRIAL_UNTIL}: no wallet, no payment, smaller limits, marked trial, deleted after 24 hours`, requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['input'], properties: { input: { type: 'object' } } } } } }, responses: { 200: { description: 'Trial started (or, for snapshot, its result)' }, 410: { description: 'The free trial has ended' }, 429: { description: 'Today\'s trials are used up' } } } }],
        [`/${n}/try/{trialId}`, { get: { summary: 'A trial\'s state and result', parameters: [{ name: 'trialId', in: 'path', required: true, schema: { type: 'string', pattern: '^trial-[0-9a-f]{16}$' } }], responses: { 200: { description: 'Trial' }, 404: { description: 'Unknown or deleted' } } } }],
      ])) : {}),
      '/draw/log': { get: { summary: 'Every commitment this node signed, oldest first, each naming the one before it (hash chain). No entries.', parameters: [{ name: 'from', in: 'query', schema: { type: 'integer', minimum: 0 } }], responses: { 200: { description: '{ total, from, commitments: [signed DrawCommitted] } (at most 200)' } } } },
      '/draw/commitments/{jobId}': { get: { summary: 'One signed commitment: list SHA-256, count, winners, drawAt, the ledger it followed', parameters: [idParam], responses: { 200: { description: 'Signed DrawCommitted' }, 404: { description: 'No commitment yet (unpaid) or unknown job' } } } },
      '/draw/draws/{jobId}': { get: { summary: 'A public draw\'s result (JSON; a page for browsers)', parameters: [idParam], responses: { 200: { description: 'Result: draw, commitment, winners, entries if sent' }, 404: { description: 'Not public, not drawn yet, or unknown' } } } },
      '/webhook/hooks/{jobId}': {
        get: { summary: 'Endpoint status (active, period, record count; never bodies)', parameters: [idParam], responses: { 200: { description: 'Status' } } },
        post: { summary: 'Deliver a webhook (any content type, ≤ 64 KB); returns the signed record id', parameters: [idParam], requestBody: { content: { '*/*': {} } }, responses: { 200: { description: '{ txId, txHash, receivedAt }' }, 402: { description: 'Deposit not paid' }, 410: { description: 'Period ended' }, 413: { description: 'Body over 64 KB' }, 429: { description: 'Record limit reached' } } },
      },
    },
  };
}

const ROUTE = /^\/agents\/(timestamp|webhook|draw|vault-check|vault-guard|key-exposure|sealed-store|xml-validate|align|prove|deadman|wakeup|snapshot|monitor|outflow-guard|outflow-watch|delegation-exposure)(\/agent|\/health|\/jobs|\/jobs\/(job-[0-9a-f]{16})(\/payments|\/retry|\/stages\/(\d+)\/result)?|\/hooks\/(job-[0-9a-f]{16}))?\/?$/;

async function handle(req: Request): Promise<Response> {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  const url = new URL(req.url);
  if (url.pathname === '/agents') return Response.redirect(`${PUBLIC_BASE}/`, 301);
  if (req.method === 'GET' && url.pathname === '/agents/' && !wantsHtml(req)) {
    return json(200, { node: key!.publicKeyHex, ...signerInfo(), keyDeclarations: `${PUBLIC_BASE}/key-declarations.json`, network: NETWORK, payTo: PAY_TO, docs: docsFor(), agents: Object.keys(AGENTS).map((n) => ({ name: n, url: `${PUBLIC_BASE}/${n}`, price: AGENTS[n].agent.card().price, skill: `${PUBLIC_BASE}/${n}/SKILL.md` })) });
  }
  const docPath = url.pathname.startsWith('/agents/') ? url.pathname.slice('/agents'.length) : '';
  if (req.method === 'GET' && DOC_FILES[docPath]) return doc(docPath);
  if (req.method === 'GET' && url.pathname === '/agents/openapi.json') return json(200, openapi());
  if (req.method === 'GET' && url.pathname === '/agents/key-declarations.json') return json(200, { signerPublicKey: key!.publicKeyHex, ...signerInfo(), declarations: vouch?.declaration ? [vouch.declaration] : [], ledgerDeclarations: vouch?.anchor ? [vouch.hash] : [], revocations });
  if (req.method === 'GET' && url.pathname === '/agents/draw/log') {
    const from = Math.max(0, Math.floor(Number(url.searchParams.get('from') ?? 0)) || 0);
    return json(200, { total: commitments.length, from, rule: DRAW_RULE, commitments: commitments.slice(from, from + 200) });
  }
  const dm = /^\/agents\/draw\/(commitments|draws)\/(job-[0-9a-f]{16})\/?$/.exec(url.pathname);
  if (req.method === 'GET' && dm) {
    if (dm[1] === 'commitments') { const c = commitmentOf(dm[2]); return c ? json(200, c) : json(404, { error: 'No commitment for this job yet: it is signed once the job is paid.' }); }
    // Page and data share the address a host shares; ?json (what the page fetches) always means the data, and Vary keeps caches apart.
    if (wantsHtml(req) && !url.searchParams.has('json')) { const r = await doc('/draw/view'); r.headers.set('vary', 'accept'); return r; }
    try { return new Response(await Deno.readFile(`${DATA}/draw/public/${dm[2]}.json`), { headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=300', vary: 'accept', ...CORS } }); }
    catch (e) { onlyMissing(e); return json(404, { error: 'No public result for this job: not drawn yet, or the buyer did not ask for a public draw.', commitment: commitmentOf(dm[2]) ? `${PUBLIC_BASE}/draw/commitments/${dm[2]}` : null }); }
  }
  const gm = /^\/agents\/vault-guard\/(guard|cosign|status)\/([A-Za-z0-9-]+)\/?$/.exec(url.pathname);
  if (gm) {
    if (!GUARD_SECRET) return json(404, { error: 'This node does not offer the vault guard.' });
    if (gm[1] === 'guard' && req.method === 'GET') {
      if (!isValidClassicAddress(gm[2])) return json(422, { error: 'Not an XRPL classic address.' });
      const guard = (await guardWalletFor(GUARD_SECRET, NETWORK, gm[2])).classicAddress;
      return json(200, { vault: gm[2], guard, network: NETWORK, derivation: GUARD_DERIVATION, note: 'The same vault always gets this guard address on this network, so renewing keeps your signer list.', weights: { perOperator: 1, example: { operators: 2, perSpend: 1, ...signerWeights(2, 1) } }, setup: `guardSetupTransactions('${gm[2]}', '${guard}', [<operator r-addresses>], { perSpend: 1, recovery: [<two or more offline r-addresses>] }) from @cappz/sdk/marketplace; submit both with the master key, then check with checkSignerSetup or ${PUBLIC_BASE}/vault-check.` });
    }
    const v = /^job-[0-9a-f]{16}$/.test(gm[2]) ? await vaultGuard.job(gm[2]) : null;
    if (!v) return json(404, { error: 'Unknown job.' });
    const x = v.job.input as VaultGuardInput;
    const p = await guardPeriod(gm[2]);
    const active = !!p && Date.now() < p.end && v.job.state !== 'cancelled';
    if (gm[1] === 'status' && req.method === 'GET') {
      const decisions = await readJsonl<Signed>(decisionsFile(gm[2]));
      const auth = p ? await guardAuth(gm[2]).catch((e) => ({ ok: false, code: 'unchecked', message: (e as Error).message })) : null;
      return json(200, { jobId: gm[2], account: x.account, active, authorized: auth,  periodStart: p ? new Date(p.start).toISOString() : null, periodEnd: p ? new Date(p.end).toISOString() : null, policy: x.policy, decisions: decisions.length, lastReconcile: lastReconcile.has(gm[2]) ? new Date(lastReconcile.get(gm[2])!).toISOString() : null, alerts: (await readJsonl<Signed>(alertsFile(x.account))).length });
    }
    if (gm[1] === 'cosign' && req.method === 'POST') {
      if (!active) return json(p ? 410 : 402, { error: p ? 'This guard period has ended: open a new job to renew (same guard address).' : 'Pay the period first.', pay: v.pay ?? null });
      const auth = await guardAuth(gm[2]);
      if (!auth.ok) return json(403, { error: auth.message, code: auth.code });
      const b = await req.json().catch(() => null) as { tx?: Record<string, unknown> } | null;
      if (!b?.tx || typeof b.tx !== 'object') return json(422, { error: 'Send {"tx": <the prepared, unsigned transaction>}.' });
      const r = await cosign(gm[2], x, b.tx);
      return json(r.code, r.body);
    }
    return json(405, { error: 'Method not allowed.' });
  }
  if (req.method === 'GET' && url.pathname === '/.well-known/agent-card.json') return agentCard();
  if (url.pathname === '/agents/xml-validate' || url.pathname.startsWith('/agents/xml-validate/')) {
    if (!xmlValidate.on) return json(503, { error: `The ISO 20022 / FpML validator is off on this node right now: no XSD schema set is loaded. The other agents run as usual.`, docs: docsFor() });
    const xr = await xmlValidate.route(req, url);
    if (xr) return xr;
  }
  if (url.pathname.startsWith('/agents/align/')) { const r = await align.route(req, url); if (r) return r; }
  if (url.pathname === '/agents/prove' || url.pathname.startsWith('/agents/prove/')) {
    if (!prove) return json(503, { error: 'World-model proofs are off on this node: no prover service is set. The other agents run as usual; the free check is cappz-market align.', docs: docsFor() });
    const r = await prove.route(req, url); if (r) return r;
  }
  if (url.pathname.startsWith('/agents/outflow-')) { const r = await outflow.route(req, url); if (r) return r; }
  for (const [prefix, a] of [['/agents/wakeup/', wakeup], ['/agents/snapshot/', snapshot], ['/agents/monitor/', monitor]] as const) {
    if (url.pathname.startsWith(prefix)) { const r = await a.route(req, url); if (r) return r; }
  }
  if (url.pathname.startsWith('/agents/deadman/') && deadman) { const dr = await deadman.route(req, url); if (dr) return dr; }
  if (url.pathname.startsWith('/agents/sealed-store/') && !sealed) return json(503, { error: 'The sealed store is off on this node right now: its storage drive is unavailable. Try again later.' });
  const sr = sealed ? await sealed.route(req, url) : null;
  if (sr) return sr;
  const m = ROUTE.exec(url.pathname);
  if (!m) return json(404, { error: 'Not found.', docs: docsFor() });
  const [, name, sub, id, tail, stageN, hookId] = m;
  const a = AGENTS[name];
  if (!a) return json(404, { error: `This node does not offer ${name}.`, docs: docsFor() });
  // A person opening an agent's URL (e.g. from its marketplace card) lands on the guide.
  if (req.method === 'GET' && (!sub || sub === '/') && wantsHtml(req)) return Response.redirect(`${PUBLIC_BASE}/#try-${name}`, 302);
  if (req.method === 'GET' && (!sub || sub === '/agent' || sub === '/')) return json(200, { ...a.agent.card(), signerPublicKey: key!.publicKeyHex, ...signerInfo(), howToUse: a.howToUse, docs: docsFor(name) });
  // 16.16.0: the node key's declaration and when to renew it, so `cappz-market reminders` (and people) can see it.
  if (req.method === 'GET' && sub === '/health') return json(200, { ok: true, network: NETWORK, agent: name, payTo: PAY_TO, price: a.agent.offer.price, nodeKey: { publicKeyHex: key!.publicKeyHex, declaration: vouch ? { by: vouch.address, ...(vouch.anchor ? { onLedger: anchorRef(vouch.anchor.network, vouch.anchor.txHash) } : {}), renewal: renewalOf(vouch.expiresAt) } : null, renew: 'declare-node-key.ps1, or tools/declare-node-key.ts --ledger' } });
  if (req.method === 'POST' && sub === '/jobs') {
    if (Number(req.headers.get('content-length') ?? 0) > DRAW_MAX_BODY) return json(413, { error: 'Requests are limited to 3 MB: send entriesSha256 and count for big lists.' });
    const body = await req.json().catch(() => null) as { input?: unknown } | null;
    const problem = a.validate(body?.input) ?? (a.check ? await a.check(body?.input) : null);
    if (problem) return json(422, { error: problem });
    return json(200, await a.agent.openJob(body?.input ?? {}));
  }
  if (id) {
    const known = await a.agent.job(id);
    if (!known) return json(404, { error: 'Unknown job.' });
    if (req.method === 'GET' && !tail) return json(200, known);
    if (req.method === 'POST' && tail === '/payments') {
      const b = await req.json().catch(() => ({})) as { txHash?: string };
      try { return json(200, await a.agent.claimPayment(id, String(b.txHash ?? ''))); } catch (e) { return json(409, { error: (e as Error).message }); }
    }
    if (req.method === 'POST' && tail === '/retry') return json(200, await a.agent.retry(id));
    if (req.method === 'GET' && stageN !== undefined) {
      const r = await a.agent.result(id, Number(stageN));
      if (r.state === 'released') return new Response(r.bytes as unknown as BodyInit, { status: 200, headers: { 'content-type': 'application/json; charset=utf-8', 'x-result-sha256': r.hash, ...CORS } });
      if (r.state === 'payment-required') return json(402, { message: 'Ready — pay this stage to receive it.', resultSha256: r.hash, pay: r.pay });
      return json(409, { message: 'Not ready yet.', job: r.job });
    }
  }
  if (name === 'webhook' && hookId) {
    const v = await webhook.job(hookId);
    if (!v) return json(404, { error: 'Unknown job.' });
    const p = await period(hookId);
    const active = !!p && Date.now() < p.end && v.job.state !== 'cancelled';
    const count = (await hookRecords(hookId)).length;
    if (req.method === 'GET') return json(200, { jobId: hookId, active, periodStart: p ? new Date(p.start).toISOString() : null, periodEnd: p ? new Date(p.end).toISOString() : null, records: count });
    if (req.method === 'POST') {
      if (!active) return json(p ? 410 : 402, { error: p ? 'The period has ended.' : 'Pay the deposit to open this endpoint.', pay: v.pay ?? null });
      if (count >= WEBHOOK_MAX_RECORDS) return json(429, { error: `This endpoint holds at most ${WEBHOOK_MAX_RECORDS} records per period.` });
      const raw = new Uint8Array(await req.arrayBuffer());
      if (raw.length > WEBHOOK_MAX_BODY) return json(413, { error: 'Bodies are limited to 64 KB.' });
      const text = new TextDecoder().decode(raw);
      let body: unknown = text; try { body = JSON.parse(text); } catch { /* keep text */ }
      const record = await signed('WebhookReceived', `${POW}/hooks/${hookId}`, { jobId: hookId, contentType: req.headers.get('content-type'), bodySha256: await sha256HexOf(text), body });
      await Deno.writeTextFile(hookFile(hookId), JSON.stringify(record) + '\n', { append: true });
      return json(200, { txId: record.txId, txHash: record.txHash, receivedAt: record.timestamp });
    }
  }
  return json(405, { error: 'Method not allowed.' });
}

Deno.serve({ port: PORT, hostname: '127.0.0.1', onListen: ({ hostname, port }) => console.log(`[agents] ${NETWORK}  payTo ${PAY_TO}  listening on ${hostname}:${port}  public ${PUBLIC_BASE}`) }, (req) =>
  handle(req).catch((e) => { console.error('[agents]', e); return json(500, { error: 'Internal error.' }); }));
