/**
 * COPE node crystallized.
 * Node ID: v16-07-00-saml-reconcile-agent
 * Provenance: m/44'/144'/100'/principles/cope/v1#marketplace
 * governingPrinciple: m/44'/144'/100'/principles/cope/v1
 *
 * The SAML login reconciliation as a paid marketplace agent. A buyer has two
 * log exports (the IdP's sign-ins, the SaaS's SSO logins) and wants an
 * independent, signed answer to "did anyone log in with an assertion my IdP
 * never issued?" — evidence an auditor, insurer or incident responder can cite.
 *
 * Nobody's identity leaves the buyer's computer in the clear:
 *
 *   hashSamlRecords   (buyer's computer) subjects, assertion IDs, session IDs and
 *                     IP addresses become sha256(salt|value) under a salt that
 *                     never leaves; equality survives, so matching, replay and
 *                     clustering work on hashes. Application names stay readable
 *                     (they are needed to map apps and are not personal data).
 *   checkHashedRecords (service) refuses any record whose identifiers are not
 *                     64-hex hashes: a clear email is never accepted.
 *   reconcileSamlLogins (samlReconcile.ts, unchanged) + adviseSamlReconcile:
 *                     severity, what the pattern most likely means (each
 *                     hypothesis marked strong or possible), ordered actions.
 *   signSamlReport    Ed25519, domain-separated, by the service key.
 *   revealFindings    (buyer's computer) maps hashes in the findings back to the
 *                     real subjects with the local key, after the signed report
 *                     is received; the signature still covers the hashed form.
 *
 * Size: one run is bounded by what the service can hold in memory (a Cloudflare
 * Worker isolate has 128 MB; a parsed record costs about 4 KB at peak), so a run
 * takes at most MAX_SAML_RECORDS per side in at most MAX_SAML_BODY bytes. A
 * longer period is cut into time batches on the buyer's computer
 * (splitSamlBatches), each its own job and signed report; each batch carries the
 * whole export's coverage, its applications, the issuances its logins name by
 * assertion ID, and the assertions earlier batches saw used, so a cut changes no
 * verdict except one documented edge (see splitSamlBatches).
 *
 * Rules only: no model reads the logs.
 */

import { ed25519 } from '@noble/curves/ed25519.js';
import { canonicalJson, sha256HexOf } from './canonical.ts';
import { appIdOf, type IssuedAssertion, type LoginState, type ReconcileOptions, type ReconcileReport, type SpLogin } from './samlReconcile.ts';

/** Records per side in one run (measured: ~12k pairs peak well under a Worker's 128 MB). */
export const MAX_SAML_RECORDS = 12_000;
/** One run's request body. 12k pairs of hashed records are ~7 MB. */
export const MAX_SAML_BODY = 10 * 1024 * 1024;
const HEX64 = /^[0-9a-f]{64}$/;
const norm = (s: string) => s.trim().toLowerCase();

export interface SamlRevealKey { v: 1; kind: 'cappz.saml.reveal-key'; salt: string; values: Record<string, string> }

/** Hash every identifier of both exports under one salt (buyer's computer). Returns the hashed records and the key to reveal findings later. */
export async function hashSamlRecords(issued: readonly IssuedAssertion[], logins: readonly SpLogin[], o: { salt: string; aliases?: Record<string, string> }): Promise<{ issued: IssuedAssertion[]; logins: SpLogin[]; key: SamlRevealKey }> {
  if (!o.salt || o.salt.length < 16) throw new Error('Use a random salt of at least 16 characters (kept on this computer).');
  const values: Record<string, string> = {};
  const h = async (v: string) => { const d = await sha256HexOf(`${o.salt}|${v}`); values[d] = v; return d; };
  const subject = (s: string) => { const k = norm(s); return h(o.aliases?.[k] ?? k); };
  const label = (s: string) => s.replace(/^.*[\\/]/, '').slice(0, 64);
  const outIssued = await Promise.all(issued.map(async (x) => ({ at: x.at, subject: await subject(x.subject), app: x.app, ...(x.assertionId ? { assertionId: await h(x.assertionId) } : {}), source: label(x.source) })));
  const outLogins = await Promise.all(logins.map(async (x) => ({
    at: x.at, subject: await subject(x.subject), app: x.app,
    ...(x.assertionId ? { assertionId: await h(x.assertionId) } : {}),
    ...(x.sessionId ? { sessionId: await h(x.sessionId) } : {}),
    ...(x.ip ? { ip: await h(x.ip.trim()) } : {}),
    source: label(x.source),
  })));
  return { issued: outIssued, logins: outLogins, key: { v: 1, kind: 'cappz.saml.reveal-key', salt: o.salt, values } };
}

export interface SamlJobRecords { issued: IssuedAssertion[]; logins: SpLogin[]; options: ReconcileOptions }

/** The service's check of a request: shapes, sizes, and identifiers hashed (never accepted in the clear). */
export function checkHashedRecords(body: unknown): SamlJobRecords {
  const b = (typeof body === 'object' && body ? body : {}) as Record<string, unknown>;
  const use = 'Send {"issued": [...], "logins": [...], "options"?: {...}} with identifiers hashed on your computer: cappz-market saml-reconcile does it.';
  if (!Array.isArray(b.issued) || !Array.isArray(b.logins)) throw new Error(use);
  if (!b.issued.length) throw new Error('The IdP export has no issuance: nothing to reconcile against (check the export filter and format).');
  if (!b.logins.length) throw new Error('The SaaS export has no login: nothing to reconcile.');
  if (b.issued.length > MAX_SAML_RECORDS || b.logins.length > MAX_SAML_RECORDS) throw new Error(`At most ${MAX_SAML_RECORDS} records per side in one run: split the period (cappz-market saml-reconcile --split).`);
  const hashed = (v: unknown, field: string, i: number, side: string, required: boolean) => {
    if (v === undefined && !required) return;
    if (typeof v !== 'string' || !HEX64.test(v)) throw new Error(`${side}[${i}].${field} is not a hash: identifiers must be hashed on your computer (never sent in the clear). ${use}`);
  };
  const common = (r: unknown, i: number, side: string) => {
    const x = (typeof r === 'object' && r ? r : {}) as Record<string, unknown>;
    if (typeof x.at !== 'number' || !Number.isFinite(x.at)) throw new Error(`${side}[${i}].at must be epoch milliseconds.`);
    if (typeof x.app !== 'string' || !x.app.trim() || x.app.length > 200) throw new Error(`${side}[${i}].app is missing or too long.`);
    hashed(x.subject, 'subject', i, side, true); hashed(x.assertionId, 'assertionId', i, side, false);
    return x;
  };
  const issued = b.issued.map((r, i) => { const x = common(r, i, 'issued'); return { at: x.at as number, subject: x.subject as string, app: x.app as string, ...(x.assertionId ? { assertionId: x.assertionId as string } : {}), source: String(x.source ?? 'idp').slice(0, 64) }; });
  const logins = b.logins.map((r, i) => {
    const x = common(r, i, 'logins'); hashed(x.sessionId, 'sessionId', i, 'logins', false); hashed(x.ip, 'ip', i, 'logins', false);
    return { at: x.at as number, subject: x.subject as string, app: x.app as string, ...(x.assertionId ? { assertionId: x.assertionId as string } : {}), ...(x.sessionId ? { sessionId: x.sessionId as string } : {}), ...(x.ip ? { ip: x.ip as string } : {}), source: String(x.source ?? 'sp').slice(0, 64) };
  });
  const o = (typeof b.options === 'object' && b.options ? b.options : {}) as Record<string, unknown>;
  const num = (k: string, max: number) => { if (o[k] === undefined) return undefined; const n = Number(o[k]); if (!(n >= 0 && n <= max)) throw new Error(`options.${k} must be between 0 and ${max}.`); return n; };
  const apps = o.apps === undefined ? undefined : Object.fromEntries(Object.entries(o.apps as Record<string, unknown>).slice(0, 500).map(([k, v]) => [String(k).slice(0, 200), String(v).slice(0, 200)]));
  const options: ReconcileOptions = {
    ...(num('windowBeforeMs', 3_600_000) !== undefined ? { windowBeforeMs: num('windowBeforeMs', 3_600_000) } : {}),
    ...(num('skewMs', 900_000) !== undefined ? { skewMs: num('skewMs', 900_000) } : {}),
    ...(num('dedupeMs', 600_000) !== undefined ? { dedupeMs: num('dedupeMs', 600_000) } : {}),
    ...(o.oneToOne !== undefined ? { oneToOne: !!o.oneToOne } : {}),
    ...(apps ? { apps } : {}),
    ...batchOptions(o),
    maxRows: 2000,
  };
  return { issued, logins, options };
}

function batchOptions(o: Record<string, unknown>): Pick<ReconcileOptions, 'coverage' | 'knownApps' | 'alreadyUsed'> {
  const out: Pick<ReconcileOptions, 'coverage' | 'knownApps' | 'alreadyUsed'> = {};
  if (o.coverage !== undefined) {
    const c = o.coverage as Record<string, unknown>;
    if (!c || typeof c.fromMs !== 'number' || typeof c.toMs !== 'number' || !Number.isFinite(c.fromMs) || !Number.isFinite(c.toMs) || c.fromMs > c.toMs) throw new Error('options.coverage must be {"fromMs", "toMs"} in epoch milliseconds, from ≤ to.');
    out.coverage = { fromMs: c.fromMs, toMs: c.toMs };
  }
  if (o.knownApps !== undefined) {
    if (!Array.isArray(o.knownApps) || o.knownApps.length > 2000) throw new Error('options.knownApps must be a list of at most 2000 application names.');
    out.knownApps = o.knownApps.map((x) => String(x).slice(0, 200));
  }
  if (o.alreadyUsed !== undefined) {
    if (!Array.isArray(o.alreadyUsed) || o.alreadyUsed.length > MAX_SAML_RECORDS) throw new Error(`options.alreadyUsed must be a list of at most ${MAX_SAML_RECORDS} {app, assertionId}.`);
    out.alreadyUsed = o.alreadyUsed.map((u, i) => {
      const x = (u ?? {}) as Record<string, unknown>;
      if (typeof x.assertionId !== 'string' || !HEX64.test(x.assertionId) || typeof x.app !== 'string') throw new Error(`options.alreadyUsed[${i}] must be {app, assertionId (hashed)}.`);
      return { app: x.app.slice(0, 200), assertionId: x.assertionId };
    });
  }
  return out;
}

// ─── Long periods: time batches (buyer's computer) ───────────────

export interface SamlBatch { index: number; from: string; to: string; issued: IssuedAssertion[]; logins: SpLogin[]; options: ReconcileOptions }

/**
 * Cut hashed records into runs of at most `max` records per side, by login time. Each batch gets:
 *   logins   a contiguous time slice;
 *   issued   the issuances inside [first login − windowBefore, last login + skew], plus any issuance a
 *            login of the batch names by assertion ID (so an assertion issued long before is still found);
 *   options  the caller's, plus coverage = the whole IdP export's range, knownApps = every app it issues
 *            for, and alreadyUsed = assertions of this batch's logins that an earlier batch's login already
 *            used with the right subject (a replay across a cut is still reported as reused).
 * The one edge a cut leaves: without assertion IDs, one issuance within windowBefore of a cut can account
 * for a login on each side of it (counted matched twice, not reused). Only issuances within that window of
 * a cut can be affected; the merge reports the cut times so a reviewer can look there.
 */
export function splitSamlBatches(issuedIn: readonly IssuedAssertion[], loginsIn: readonly SpLogin[], options: ReconcileOptions = {}, max = MAX_SAML_RECORDS): SamlBatch[] {
  const before = options.windowBeforeMs ?? 5 * 60_000; const skew = options.skewMs ?? 2 * 60_000;
  const issued = [...issuedIn].sort((a, b) => a.at - b.at); const logins = [...loginsIn].sort((a, b) => a.at - b.at);
  if (!issued.length || !logins.length) return [];
  const app = (s: string) => appIdOf(s, options.apps);
  const coverage = { fromMs: issued[0].at, toMs: issued[issued.length - 1].at };
  const knownApps = [...new Set(issued.map((x) => x.app))];
  const byAssertion = new Map(issued.filter((x) => x.assertionId).map((x) => [`${app(x.app)}|${x.assertionId}`, x]));
  // first index of issued with at >= t
  const lowerBound = (t: number) => { let lo = 0, hi = issued.length; while (lo < hi) { const m = (lo + hi) >> 1; if (issued[m].at < t) lo = m + 1; else hi = m; } return lo; };
  const issuedFor = (ls: SpLogin[]) => {
    const a = lowerBound(ls[0].at - before), b = lowerBound(ls[ls.length - 1].at + skew + 1);
    const set = new Set(issued.slice(a, b));
    for (const l of ls) { const hit = l.assertionId ? byAssertion.get(`${app(l.app)}|${l.assertionId}`) : undefined; if (hit) set.add(hit); }
    return [...set].sort((x, y) => x.at - y.at);
  };
  const batches: SamlBatch[] = []; const usedEarlier = new Set<string>();
  let i = 0;
  while (i < logins.length) {
    let n = Math.min(max, logins.length - i);
    let slice = logins.slice(i, i + n); let iss = issuedFor(slice);
    while (iss.length > max && n > 1) { n = Math.max(1, Math.floor(n * max / iss.length * 0.95)); slice = logins.slice(i, i + n); iss = issuedFor(slice); }
    if (iss.length > max) throw new Error(`More than ${max} issuances fall in the window of one login at ${new Date(slice[0].at).toISOString()}: lower windowBeforeMs or filter the IdP export to the applications in the SaaS export.`);
    // Sent with the login's own app name: the service maps it exactly as it maps the logins.
    const seen = new Set<string>(); const alreadyUsed: Array<{ app: string; assertionId: string }> = [];
    for (const l of slice) { if (!l.assertionId) continue; const k = `${app(l.app)}|${l.assertionId}`; if (usedEarlier.has(k) && !seen.has(k)) { seen.add(k); alreadyUsed.push({ app: l.app, assertionId: l.assertionId }); } }
    for (const l of slice) { if (!l.assertionId) continue; const k = `${app(l.app)}|${l.assertionId}`; const hit = byAssertion.get(k); if (hit && hit.subject === l.subject) usedEarlier.add(k); }
    batches.push({ index: batches.length, from: new Date(slice[0].at).toISOString(), to: new Date(slice[slice.length - 1].at).toISOString(), issued: iss, logins: slice,
      options: { ...options, coverage, knownApps, ...(alreadyUsed.length ? { alreadyUsed } : {}) } });
    i += n;
  }
  return batches;
}

/** Buyer's computer: one view over several batches' signed reports. Each signed report still stands on its own; this summary is local. */
export function mergeSamlRuns(runs: ReadonlyArray<SignedSamlReport>) {
  const counts: Record<LoginState, number> = { matched: 0, orphan: 0, reused: 0, 'unmapped-app': 0, 'outside-coverage': 0 };
  const rank: SamlSeverity[] = ['none', 'low', 'medium', 'high', 'critical'];
  let severity: SamlSeverity = 'none';
  for (const r of runs) { for (const k of Object.keys(counts) as LoginState[]) counts[k] += r.report.counts[k] ?? 0; if (rank.indexOf(r.advice.severity) > rank.indexOf(severity)) severity = r.advice.severity; }
  const bad = counts.orphan + counts.reused; const gaps = counts['unmapped-app'] + counts['outside-coverage'];
  return {
    batches: runs.length, counts, severity, verdict: (bad ? 'findings' : gaps ? 'gaps-only' : 'clean') as ReconcileReport['verdict'],
    reportHashes: runs.map((r) => r.report.reportHash),
    cuts: runs.slice(1).map((r) => r.report.period.loginsFrom).filter(Boolean) as string[],
  };
}

export type SamlSeverity = 'critical' | 'high' | 'medium' | 'low' | 'none';

export interface SamlAdvice {
  kind: 'cappz-saml-reconcile';
  reportHash: string;
  verdict: ReconcileReport['verdict'];
  severity: SamlSeverity;
  hypotheses: Array<{ pattern: string; meaning: string; confidence: 'strong' | 'possible' }>;
  actions: Array<{ phase: 'contain' | 'preserve' | 'verify' | 'recover' | 'close-gaps'; action: string }>;
  clusters: { byIp: Array<{ ip: string; logins: number; subjects: number }>; bySubject: Array<{ subject: string; logins: number }>; byApp: Array<{ app: string; orphan: number; reused: number }> };
  summary: string;
  note: string;
}

const top = <T,>(m: Map<string, T>, score: (v: T) => number, n = 10) => [...m.entries()].sort((a, b) => score(b[1]) - score(a[1])).slice(0, n);

/** Rules only: severity, likely meaning and ordered actions for a reconciliation report. */
export function adviseSamlReconcile(r: ReconcileReport): SamlAdvice {
  const bad = r.findings.filter((f) => f.state === 'orphan' || f.state === 'reused');
  const ipMap = new Map<string, { logins: number; subjects: Set<string> }>();
  const subjMap = new Map<string, number>();
  for (const f of bad) {
    if (f.ip) { const e = ipMap.get(f.ip) ?? { logins: 0, subjects: new Set<string>() }; e.logins++; e.subjects.add(f.subject); ipMap.set(f.ip, e); }
    subjMap.set(f.subject, (subjMap.get(f.subject) ?? 0) + 1);
  }
  const byIp = top(ipMap, (v) => v.logins).map(([ip, v]) => ({ ip, logins: v.logins, subjects: v.subjects.size }));
  const bySubject = top(subjMap, (v) => v).map(([subject, logins]) => ({ subject, logins }));
  const byApp = Object.entries(r.byApp).filter(([, c]) => c.orphan + c.reused > 0).map(([app, c]) => ({ app, orphan: c.orphan, reused: c.reused })).sort((a, b) => (b.orphan + b.reused) - (a.orphan + a.reused));
  const { orphan, reused } = r.counts; const gaps = r.counts['unmapped-app'] + r.counts['outside-coverage'];
  const hypotheses: SamlAdvice['hypotheses'] = []; const actions: SamlAdvice['actions'] = [];

  const idMismatch = bad.filter((f) => /different subject/.test(f.because)).length;
  const neverIssuedId = bad.filter((f) => /never issued this assertion ID/.test(f.because)).length;
  if (idMismatch) hypotheses.push({ pattern: `${idMismatch} login(s) used an assertion ID the IdP issued to someone else`, meaning: 'an assertion was altered to name another user and the service provider accepted it — its signature check is broken or bypassed (the forged-assertion class)', confidence: 'strong' });
  if (neverIssuedId) hypotheses.push({ pattern: `${neverIssuedId} login(s) carried an assertion ID the IdP never issued`, meaning: 'a forged assertion was accepted, or the IdP export is incomplete for that period — check the export first, then the SP', confidence: 'strong' });
  if (reused) hypotheses.push({ pattern: `${reused} login(s) reused an issuance that already started a session`, meaning: 'assertion replay: a captured assertion was presented again (the SP does not enforce one-time use or a short validity window)', confidence: 'strong' });
  const sharedIp = byIp.filter((x) => x.subjects > 1);
  if (sharedIp.length) hypotheses.push({ pattern: `${sharedIp.length} IP address(es) behind unmatched logins for several users (largest: ${sharedIp[0].logins} logins, ${sharedIp[0].subjects} users)`, meaning: 'one actor using forged or replayed assertions across accounts', confidence: 'strong' });
  if (orphan && !idMismatch && !neverIssuedId) hypotheses.push({ pattern: `${orphan} orphan login(s) with no issuance in the window`, meaning: bySubject.length === 1 ? 'one account accessed without an IdP sign-in — a forged assertion or a non-SSO path (local password, API token) logged as SSO' : 'sessions the IdP never issued: forged assertions, a non-SSO login path recorded as SSO, or a clock offset larger than the window', confidence: orphan > 2 ? 'strong' : 'possible' });
  if (gaps) hypotheses.push({ pattern: `${gaps} login(s) could not be reconciled (${r.counts['unmapped-app']} unmapped application, ${r.counts['outside-coverage']} outside the IdP export's time range)`, meaning: 'a coverage gap, not a clean result: an application name that differs between the logs, an app not on SSO, or an export that starts too late', confidence: 'possible' });

  if (orphan + reused) {
    actions.push({ phase: 'contain', action: 'Revoke the sessions listed in findings now (by session ID where the SaaS shows it) and require a fresh IdP sign-in for the affected users.' });
    if (byIp.length) actions.push({ phase: 'contain', action: `Block or challenge the ${Math.min(byIp.length, 10)} IP address(es) in clusters.byIp at the SaaS or proxy while you investigate.` });
    actions.push({ phase: 'contain', action: 'If the SaaS is one you host, put SAML Guard in front of its assertion consumer service (shadow first, then enforce): it refuses ambiguous and cross-tenant responses.' });
    actions.push({ phase: 'preserve', action: 'Keep both original exports unchanged and record this report\'s reportHash and inputHashes with them; export the SaaS audit log for the same sessions (actions taken after login).' });
    actions.push({ phase: 'verify', action: 'Confirm the IdP export covers the whole period and every app (an incomplete export produces orphans); re-run with --apps mappings if names differ.' });
    actions.push({ phase: 'verify', action: 'Ask the SaaS vendor whether its SAML library is affected by a known signature-wrapping or parser-differential flaw, and what it logged as the assertion issuer for these sessions.' });
    actions.push({ phase: 'recover', action: 'Reset credentials and API tokens the affected accounts could create; review data the sessions read or changed.' });
    actions.push({ phase: 'preserve', action: 'From now on, seal issuances as they happen (edge node saml-reconcile seal) so a later edit of IdP logs is visible.' });
  }
  if (gaps) actions.push({ phase: 'close-gaps', action: `Map the ${Object.keys(r.byApp).filter((a) => r.byApp[a]['unmapped-app']).length} unmapped application name(s) with --apps, and export the IdP log from before the first SaaS login; then run again.` });

  const severity: SamlSeverity = idMismatch || sharedIp.length || reused >= 3 ? 'critical' : orphan + reused >= 3 ? 'high' : orphan + reused > 0 ? 'medium' : gaps ? 'low' : 'none';
  const summary = r.verdict === 'clean' ? `${r.counts.matched} login(s), every one matched to an IdP issuance: no forged-login signal in this period.` : `${severity.toUpperCase()}: ${r.summary}`;
  return {
    kind: 'cappz-saml-reconcile', reportHash: r.reportHash, verdict: r.verdict, severity, hypotheses, actions, clusters: { byIp, bySubject, byApp }, summary,
    note: 'Identifiers in this report are salted hashes made on the buyer\'s computer; cappz-market saml-reconcile reveals them locally. Each hypothesis is one, marked strong or possible; nothing here changed any system.',
  };
}

const DOMAIN = 'cappz-saml-reconcile-v1\n';
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const unhex = (h: string) => new Uint8Array((h.match(/../g) ?? []).map((x) => parseInt(x, 16)));

export interface SignedSamlReport { report: ReconcileReport; advice: SamlAdvice; at: string; network: string; signature: { alg: 'Ed25519'; publicKey: string; value: string } }

export function signSamlReport(body: Omit<SignedSamlReport, 'signature'>, seedHex: string): SignedSamlReport {
  const seed = unhex(seedHex);
  return { ...body, signature: { alg: 'Ed25519', publicKey: hex(ed25519.getPublicKey(seed)), value: hex(ed25519.sign(new TextEncoder().encode(DOMAIN + canonicalJson(body)), seed)) } };
}

export function verifySamlReport(s: SignedSamlReport, expectedPublicKey?: string): boolean {
  if (expectedPublicKey && s.signature?.publicKey?.toLowerCase() !== expectedPublicKey.toLowerCase()) return false;
  const { signature, ...body } = s;
  try { return ed25519.verify(unhex(signature.value), new TextEncoder().encode(DOMAIN + canonicalJson(body)), unhex(signature.publicKey)); } catch { return false; }
}

/** Buyer's computer: replace hashes in a copy of the findings and clusters with the values they came from. The signed original is unchanged. */
export function revealFindings(s: SignedSamlReport, key: SamlRevealKey) {
  const r = (v?: string) => (v && key.values[v]) || v;
  return {
    findings: s.report.findings.map((f) => ({ ...f, subject: r(f.subject)!, assertionId: r(f.assertionId), sessionId: r(f.sessionId), ip: r(f.ip) })),
    byIp: s.advice.clusters.byIp.map((x) => ({ ...x, ip: r(x.ip)! })),
    bySubject: s.advice.clusters.bySubject.map((x) => ({ ...x, subject: r(x.subject)! })),
  };
}
