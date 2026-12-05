/**
 * COPE node crystallized.
 * Node ID: v16-07-00-legacy-retire-advisor
 * Provenance: m/44'/144'/100'/principles/cope/v1#marketplace
 * governingPrinciple: m/44'/144'/100'/principles/cope/v1
 *
 * The rules behind the CAPPZ legacy retirement reviewer, a paid marketplace
 * agent for teams moving off a legacy app (PHP) or a legacy signature check.
 * It reads the evidence the operator's own tools produced and says, per item,
 * what to do next — it never touches a route, a node or a key:
 *
 *   reviewVerifierShadow  a KeyZ Gate shadow report (shadowCompare.ts) → retire now
 *                         (with the edge.legacy.retire step), keep shadowing (and for
 *                         how long at the observed rate), or investigate first.
 *   reviewRouteReports    route shadow reports (responseShadow.ts) → per route: cut
 *                         over now (the exact php-port.ts cutover command), fix (the
 *                         mismatch locations grouped, with the compare rule that would
 *                         accept a harmless difference), keep shadowing with an ETA.
 *   reviewInventory       a php-port inventory (phpInventory.ts — routes, tables, cron;
 *                         no source code) → an ordered porting plan by wave, the tables
 *                         that block a wave, effort and the share of traffic each step moves.
 *
 * Shadow reports are checked against their reportHash so the review cites
 * exactly the evidence. Results are signed (Ed25519, domain-separated).
 */

import { ed25519 } from '@noble/curves/ed25519.js';
import { canonicalJson, sha256HexOf } from '../identity/canonical.ts';
import { DEFAULT_RETIRE_POLICY, type RetirePolicy, type ShadowReport } from '../identity/shadowCompare.ts';
import { DEFAULT_CUTOVER_POLICY, type CutoverPolicy, type RouteReport } from './responseShadow.ts';
import type { Inventory } from './phpInventory.ts';

const HEX64 = /^[0-9a-f]{64}$/;

async function checkHash(r: { reportHash?: unknown } & Record<string, unknown>, what: string): Promise<void> {
  if (!HEX64.test(String(r.reportHash ?? ''))) throw new Error(`The ${what} has no reportHash: send it as the tool wrote it.`);
  const { reportHash, ...body } = r;
  if ((await sha256HexOf(canonicalJson(body))) !== reportHash) throw new Error(`The ${what}'s contents do not match its reportHash: send it unchanged.`);
}

export type LegacyReviewInput =
  | { kind: 'verifier'; report: ShadowReport; policy?: RetirePolicy }
  | { kind: 'routes'; reports: RouteReport[]; policy?: CutoverPolicy }
  | { kind: 'inventory'; inventory: Inventory };

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

/** Validate the request; shadow reports must match their reportHash. */
export async function checkLegacyInput(input: unknown): Promise<LegacyReviewInput> {
  const use = 'Send {"input": {"kind": "verifier", "report": <compare-verifiers shadow report>} | {"kind": "routes", "reports": [<route reports>]} | {"kind": "inventory", "inventory": <php-port inventory JSON>}}.';
  if (!isObj(input)) throw new Error(use);
  if (input.kind === 'verifier') {
    const r = input.report;
    if (!isObj(r) || !isObj(r.counts) || typeof r.requests !== 'number' || !isObj(r.retire)) throw new Error(use);
    await checkHash(r, 'shadow report');
    return { kind: 'verifier', report: r as unknown as ShadowReport, ...(isObj(input.policy) ? { policy: { ...DEFAULT_RETIRE_POLICY, ...(input.policy as Partial<RetirePolicy>) } } : {}) };
  }
  if (input.kind === 'routes') {
    const rs = input.reports;
    if (!Array.isArray(rs) || !rs.length) throw new Error(use);
    if (rs.length > 500) throw new Error('At most 500 route reports per review.');
    for (const r of rs) { if (!isObj(r) || typeof r.route !== 'string' || !isObj(r.counts) || !isObj(r.cutover)) throw new Error(use); await checkHash(r, `route report for ${String(r.route)}`); }
    return { kind: 'routes', reports: rs as unknown as RouteReport[], ...(isObj(input.policy) ? { policy: { ...DEFAULT_CUTOVER_POLICY, ...(input.policy as Partial<CutoverPolicy>) } } : {}) };
  }
  if (input.kind === 'inventory') {
    const inv = input.inventory;
    if (!isObj(inv) || !Array.isArray(inv.routes) || !Array.isArray(inv.tables) || !isObj(inv.totals)) throw new Error(use);
    if (inv.routes.length > 5000) throw new Error('At most 5000 routes per inventory review.');
    if ((inv.routes as Array<Record<string, unknown>>).some((r) => 'text' in r || 'code' in r)) throw new Error('Send the inventory only (routes, tables, cron): no source code.');
    return { kind: 'inventory', inventory: inv as unknown as Inventory };
  }
  throw new Error(use);
}

export interface VerifierReview {
  kind: 'cappz-legacy-verifier-review';
  reportHash: string;
  advice: 'retire-now' | 'keep-shadow' | 'investigate';
  because: string[];
  eta?: string;
  steps: string[];
  savings?: string;
  summary: string;
}

const days = (n: number) => (n < 1 ? `${Math.ceil(n * 24)} hour(s)` : `${Math.ceil(n)} day(s)`);

export function reviewVerifierShadow(r: ShadowReport, policy: RetirePolicy = DEFAULT_RETIRE_POLICY): VerifierReview {
  const because: string[] = []; const steps: string[] = [];
  const looser = r.counts['cappz-looser'] ?? 0;
  const unaccepted = Object.entries(r.stricterReasons).filter(([k]) => !policy.acceptedStricterReasons.includes(k));
  let advice: VerifierReview['advice'];
  if (looser) {
    advice = 'investigate';
    because.push(`${looser} request(s) the gateway would allow but the legacy check denied`);
    steps.push(`Look up each looser sample (paths: ${[...new Set(r.looserSamples.map((s) => s.path))].slice(0, 5).join(', ') || 'none recorded'}): find what the legacy check refuses that the gateway does not, then add that rule (or show the legacy denial was wrong) before going further.`);
  }
  if (unaccepted.length) {
    advice ??= 'investigate';
    because.push(`stricter gateway verdicts for reasons the policy does not accept: ${unaccepted.map(([k, c]) => `${k} ×${c}`).join(', ')}`);
    steps.push('For each unaccepted stricter reason, decide whether the gateway is right (add it to acceptedStricterReasons with a note) or a client is mis-signing (fix the client first).');
  }
  let eta: string | undefined;
  if (!advice!) {
    if (r.retire.ready) {
      advice = 'retire-now';
      steps.push(`Record the retirement with the admin verb edge.legacy.retire citing reportHash ${r.reportHash} (it writes LegacyVerifierRetired).`, 'Switch nginx from the legacy check to the gateway (auth_request or proxy mode), keep the legacy code deployed but unused for one release, then remove it.', 'Keep shadow mode on a sample of traffic for a week after the switch as a regression net.');
    } else {
      advice = 'keep-shadow';
      because.push(...r.retire.because);
      const rate = r.days > 0 ? r.requests / r.days : 0;
      const needReq = Math.max(0, policy.minRequests - r.requests); const needDays = Math.max(0, policy.minDays - r.days);
      const waitDays = Math.max(needDays, rate > 0 ? needReq / rate : needReq ? Infinity : 0);
      if (Number.isFinite(waitDays)) eta = waitDays > 0 ? `about ${days(waitDays)} more at the observed ${Math.round(rate)} requests/day` : 'the volume and time gates are met';
      if (r.denials.cappz < policy.minDenials || r.denials.legacy < policy.minDenials) steps.push('Send known-bad requests through the shadow (expired, revoked, replayed, wrong digest) so both sides are seen denying.');
      if (r.counts['legacy-missing']) steps.push('Make the legacy route return X-Legacy-Verdict on every response (missing verdicts are not counted as agreement).');
      steps.push('Keep shadowing; ask again when the ETA has passed.');
    }
  }
  const lc = r.latencyMs.legacy; const cz = r.latencyMs.cappz;
  const savings = r.usdPerMillion.legacy > 0 ? `verify cost ${r.usdPerMillion.cappz.toFixed(4)} vs ${r.usdPerMillion.legacy.toFixed(4)} USD per million requests (${r.usdPerMillion.assumption.label}); p95 ${cz.p95.toFixed(2)} vs ${lc.p95.toFixed(2)} ms` : undefined;
  const summary = advice! === 'retire-now' ? `Retire now: ${r.requests} requests over ${r.days.toFixed(1)} days, ${r.agreementPct.toFixed(2)}% agreement, every gate passed.` : advice! === 'investigate' ? `Investigate first: ${because[0]}.` : `Keep shadowing${eta ? ` (${eta})` : ''}: ${because[0] ?? 'gates not met'}.`;
  return { kind: 'cappz-legacy-verifier-review', reportHash: r.reportHash, advice: advice!, because, ...(eta ? { eta } : {}), steps, ...(savings ? { savings } : {}), summary };
}

export interface RouteReview {
  kind: 'cappz-legacy-route-review';
  routes: Array<{ route: string; reportHash: string; advice: 'cutover-now' | 'fix' | 'keep-shadow'; because: string[]; command?: string; eta?: string; differences?: Array<{ where: string; count: number; rule?: string }>; notes: string[] }>;
  order: string[];
  summary: string;
}

/** A compare rule that would accept a harmless difference at this location (only for kinds that are usually noise). */
function ruleFor(where: string): string | undefined {
  const w = where.toLowerCase();
  if (/^header:(date|server|x-powered-by|set-cookie|etag|last-modified|x-request-id)/.test(w)) return `ignoreHeaders: ['${where.slice(7)}'] — usually noise`;
  if (/(timestamp|created_at|updated_at|generated|nonce|request_?id|csrf)/.test(w)) return `ignoreJsonPaths: ['${where.replace(/^body:/, '')}'] — only if the value is a time or nonce, not data`;
  if (/order|sort/.test(w)) return 'unorderedJsonPaths for this array — only if the client does not rely on order';
  return undefined;
}

export function reviewRouteReports(reports: readonly RouteReport[], policy: CutoverPolicy = DEFAULT_CUTOVER_POLICY): RouteReview {
  const routes: RouteReview['routes'] = reports.map((r) => {
    const because: string[] = []; const notes = [...r.cutover.notes];
    const mism = r.counts.mismatch; const errs = r.counts['port-error'];
    if (r.cutover.ready) {
      if (Object.keys(r.effects).length) notes.push(`On cut-over the port starts writing: ${Object.entries(r.effects).map(([e, n]) => `${e} ×${n}`).join(', ')} (counted dry-run in shadow) — confirm the legacy code stops writing the same records at the same moment.`);
      return { route: r.route, reportHash: r.reportHash, advice: 'cutover-now' as const, because: [`${r.requests} compared requests over ${r.days.toFixed(1)} days, ${r.matchPct.toFixed(2)}% matched`], command: `deno run -A packages/cappz-edge-node/tools/php-port.ts cutover --route "${r.route}" --operator operator.json`, notes };
    }
    if (mism > policy.maxMismatches || errs > policy.maxPortErrors) {
      const counts = new Map<string, number>();
      for (const s of r.samples) for (const w of s.where) counts.set(w, (counts.get(w) ?? 0) + 1);
      const differences = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([where, count]) => ({ where, count, ...(ruleFor(where) ? { rule: ruleFor(where) } : {}) }));
      if (mism) because.push(`${mism} response(s) differ`);
      if (errs) because.push(`${errs} port error(s): fix the handler before anything else`);
      return { route: r.route, reportHash: r.reportHash, advice: 'fix' as const, because, differences, notes };
    }
    because.push(...r.cutover.because);
    const rate = r.days > 0 ? r.requests / r.days : 0;
    const wait = Math.max(policy.minDays - r.days, rate > 0 ? (policy.minRequests - r.requests) / rate : policy.minRequests > r.requests ? Infinity : 0);
    const eta = Number.isFinite(wait) ? (wait > 0 ? `about ${days(wait)} more at ${Math.round(rate)} requests/day` : undefined) : 'no traffic observed: send requests or lower minRequests for a rarely used route with a reason';
    return { route: r.route, reportHash: r.reportHash, advice: 'keep-shadow' as const, because, ...(eta ? { eta } : {}), notes };
  });
  const rank = { 'cutover-now': 0, fix: 1, 'keep-shadow': 2 } as const;
  const order = [...routes].sort((a, b) => rank[a.advice] - rank[b.advice]).map((r) => r.route);
  const n = (a: keyof typeof rank) => routes.filter((r) => r.advice === a).length;
  return { kind: 'cappz-legacy-route-review', routes, order, summary: `${n('cutover-now')} route(s) ready to cut over, ${n('fix')} to fix, ${n('keep-shadow')} to keep shadowing.` };
}

export interface InventoryReview {
  kind: 'cappz-legacy-inventory-review';
  inventoryHash: string;
  plan: Array<{ step: number; wave: number; routes: string[]; effortDays: number; effort: string; trafficShare: number; blockedBy: string[]; why: string }>;
  hosted: string[];
  risks: string[];
  summary: string;
}

const EFFORT_DAYS = { S: 0.5, M: 2, L: 5 } as const;

export async function reviewInventory(inv: Inventory): Promise<InventoryReview> {
  const inventoryHash = await sha256HexOf(canonicalJson(inv));
  const total = inv.totals.hits || inv.routes.reduce((s, r) => s + (r.hits || 0), 0);
  const plan: InventoryReview['plan'] = [];
  const written = new Set<string>();
  for (const wave of [1, 2, 3, 4] as const) {
    const rs = inv.routes.filter((r) => r.wave === wave && r.destination === 'edge-node').sort((a, b) => b.hits - a.hits);
    if (!rs.length) continue;
    const writes = new Set(rs.flatMap((r) => r.uses.writes));
    const blockedBy = inv.tables.filter((t) => writes.has(t.table) && t.writers.some((w) => !rs.some((r) => r.key === w) && !written.has(w))).map((t) => `${t.table} (also written by ${t.writers.filter((w) => !rs.some((r) => r.key === w)).slice(0, 3).join(', ')})`);
    rs.forEach((r) => written.add(r.key));
    const effort = rs.reduce((s, r) => s + EFFORT_DAYS[r.effort], 0);
    const hits = rs.reduce((s, r) => s + (r.hits || 0), 0);
    plan.push({ step: plan.length + 1, wave, routes: rs.map((r) => r.key), effortDays: effort, effort: `about ${effort.toFixed(1)} developer-day(s) (S 0.5, M 2, L 5 per route — an assumption, not a quote)`, trafficShare: total ? Math.round((1000 * hits) / total) / 10 : 0, blockedBy, why: wave === 1 ? 'read-only routes: shadow-safe, nothing to coordinate' : wave === 2 ? 'routes that write tables only they write' : wave === 3 ? 'routes sharing tables with other routes: move the table\'s writers together' : 'sessions, uploads, mail or large libraries: port last' });
  }
  const hosted = inv.routes.filter((r) => r.destination === 'hosted-secrets-last').map((r) => `${r.key} (holds ${r.uses.secrets.join(', ') || 'a third-party secret'}: hosted, secrets-last)`);
  const risks = [...inv.warnings];
  const hot = inv.routes.filter((r) => r.errorRate > 0.05).map((r) => `${r.key}: ${(r.errorRate * 100).toFixed(1)}% legacy errors — shadow will show noise; fix or rule them first`);
  risks.push(...hot.slice(0, 20));
  if (inv.unmapped.length) risks.push(`${inv.unmapped.length} logged path(s) map to no route (top: ${inv.unmapped.slice(0, 3).map((u) => u.path).join(', ')}) — rewrites or a front controller the inventory did not see`);
  if (!inv.totals.hits) risks.push('No access log was given: the order is by wave only, not by traffic. Add --log (the access log) to the inventory for a traffic-weighted plan.');
  for (const c of inv.cron) risks.push(`cron ${c.schedule} ${c.command} → ${c.becomes}`);
  const totalDays = plan.reduce((s, p) => s + p.effortDays, 0);
  return { kind: 'cappz-legacy-inventory-review', inventoryHash, plan, hosted, risks, summary: `${inv.totals.routes} routes in ${plan.length} step(s), about ${totalDays.toFixed(1)} developer-days by the stated assumption; ${hosted.length} route(s) stay hosted (secrets-last); ${plan[0] ? `step 1 moves ${plan[0].trafficShare}% of traffic` : 'nothing to port to the edge node'}.` };
}

export async function reviewLegacy(input: LegacyReviewInput): Promise<VerifierReview | RouteReview | InventoryReview> {
  if (input.kind === 'verifier') return reviewVerifierShadow(input.report, input.policy);
  if (input.kind === 'routes') return reviewRouteReports(input.reports, input.policy);
  return reviewInventory(input.inventory);
}

const DOMAIN = 'cappz-legacy-review-v1\n';
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const unhex = (h: string) => new Uint8Array((h.match(/../g) ?? []).map((x) => parseInt(x, 16)));

export interface SignedLegacyReview<T> { review: T; at: string; network: string; signature: { alg: 'Ed25519'; publicKey: string; value: string } }

export function signLegacyReview<T>(body: Omit<SignedLegacyReview<T>, 'signature'>, seedHex: string): SignedLegacyReview<T> {
  const seed = unhex(seedHex);
  return { ...body, signature: { alg: 'Ed25519', publicKey: hex(ed25519.getPublicKey(seed)), value: hex(ed25519.sign(new TextEncoder().encode(DOMAIN + canonicalJson(body)), seed)) } };
}

export function verifyLegacyReview<T>(s: SignedLegacyReview<T>, expectedPublicKey?: string): boolean {
  if (expectedPublicKey && s.signature?.publicKey?.toLowerCase() !== expectedPublicKey.toLowerCase()) return false;
  const { signature, ...body } = s;
  try { return ed25519.verify(unhex(signature.value), new TextEncoder().encode(DOMAIN + canonicalJson(body)), unhex(signature.publicKey)); } catch { return false; }
}
