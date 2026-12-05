import { describe, it, expect } from 'vitest';
import { hashSamlRecords, checkHashedRecords, adviseSamlReconcile, verifySamlReport, revealFindings, splitSamlBatches, mergeSamlRuns, signSamlReport, MAX_SAML_RECORDS, type SignedSamlReport } from '../lib/identity/samlAdvisor';
import { reconcileSamlLogins, type IssuedAssertion, type SpLogin } from '../lib/identity/samlReconcile';
import { createShadowComparison } from '../lib/identity/shadowCompare';
import { createRouteShadow } from '../lib/legacyPort/responseShadow';
import { inventoryPhpApp } from '../lib/legacyPort/phpInventory';
import { checkLegacyInput, reviewVerifierShadow, reviewRouteReports, reviewInventory, verifyLegacyReview, type SignedLegacyReview } from '../lib/legacyPort/retireAdvisor';

const memoryD1 = () => {
  const events: Array<{ network: string; job_id: string; body: string }> = []; const results = new Map<string, Uint8Array>();
  return { prepare: (sql: string) => { let v: unknown[] = []; const st = {
    bind: (...b: unknown[]) => { v = b; return st; },
    run: async () => { if (sql.startsWith('INSERT INTO events')) events.push({ network: String(v[0]), job_id: String(v[1]), body: String(v[4]) }); else if (sql.startsWith('INSERT OR REPLACE INTO results')) results.set(`${v[0]}|${v[1]}|${v[2]}`, v[3] as Uint8Array); return {}; },
    all: async <T,>() => ({ results: events.filter((e) => e.network === v[0] && (v.length < 2 || e.job_id === v[1])).map((e) => ({ body: e.body })) as T[] }),
    first: async <T,>() => (sql.includes('FROM results') ? (results.has(`${v[0]}|${v[1]}|${v[2]}`) ? { bytes: results.get(`${v[0]}|${v[1]}|${v[2]}`) } : null) : null) as T | null,
  }; return st; }, events, results };
};
const SEED = '07'.repeat(32);
const ENV = (db: unknown) => ({ DB: db, CHECK_SIGNING_SEED: SEED, MIRROR_URL: '', MIRROR_KEY: '', PAY_TO_TESTNET: 'rnQ3gydd9kTdx6gHKzhNHSKHSq6whzdiMe', PAY_TO_MAINNET: 'rUqPbiwe2Z5rj2AewokbFHCGQPtwjtzjHM', PRICE_XRP: '0.01', AGENT_PAY_TO_MAINNET: 'rhszv2Ghe8NbqPDmmdJvJ4Cq2E3hjfYnYh' }) as never;
const ctx = { waitUntil: () => {} } as never;
const post = async (path: string, body: unknown, db = memoryD1()) => {
  const { default: worker } = await import('../../packages/cappz-check-worker/worker');
  const res = await worker.fetch(new Request(`http://x${path}`, { method: 'POST', body: JSON.stringify(body) }), ENV(db), ctx);
  return { res, db, body: await res.json() as Record<string, unknown> };
};
const resultOf = <T,>(db: ReturnType<typeof memoryD1>) => JSON.parse(new TextDecoder().decode([...db.results.values()][0])) as T;

const T0 = Date.parse('2026-11-09T08:00:00Z'); const m = (n: number) => T0 + n * 60_000;
const issued: IssuedAssertion[] = [
  { at: m(0), subject: 'Ana@corp.example', app: 'crm', assertionId: 'a-1', source: 'okta' },
  { at: m(10), subject: 'bo@corp.example', app: 'crm', assertionId: 'a-2', source: 'okta' },
  { at: m(20), subject: 'cy@corp.example', app: 'crm', source: 'okta' },
  { at: m(90), subject: 'dee@corp.example', app: 'crm', source: 'okta' },
];
const logins: SpLogin[] = [
  { at: m(1), subject: 'ana@corp.example', app: 'crm', assertionId: 'a-1', sessionId: 's1', ip: '10.0.0.1', source: 'saas' },
  { at: m(11), subject: 'ana@corp.example', app: 'crm', assertionId: 'a-2', sessionId: 's2', ip: '203.0.113.9', source: 'saas' },        // a-2 was issued to bo
  { at: m(21), subject: 'cy@corp.example', app: 'crm', sessionId: 's3', ip: '10.0.0.3', source: 'saas' },
  { at: m(40), subject: 'eve@corp.example', app: 'crm', sessionId: 's4', ip: '203.0.113.9', source: 'saas' },                            // never issued
  { at: m(50), subject: 'ana@corp.example', app: 'wiki', sessionId: 's5', ip: '10.0.0.1', source: 'saas' },                              // unmapped app
];

describe('16.7.0 SAML login reconciliation agent', () => {
  it('hashes every identifier on the buyer side; the service refuses clear identifiers', async () => {
    const h = await hashSamlRecords(issued, logins, { salt: 'a-random-salt-0123456789' });
    expect(h.issued[0].subject).toMatch(/^[0-9a-f]{64}$/);
    expect(h.issued[0].subject).toBe(h.logins[0].subject); // case-normalised before hashing
    expect(JSON.stringify(h.logins)).not.toMatch(/corp\.example|203\.0\.113|s4/);
    expect(h.key.values[h.logins[3].subject]).toBe('eve@corp.example');
    expect(() => checkHashedRecords({ issued, logins })).toThrow(/not a hash/);
    await expect(hashSamlRecords(issued, logins, { salt: 'short' })).rejects.toThrow(/salt/);
    expect(() => checkHashedRecords({ issued: h.issued, logins: [] })).toThrow(/no login/);
  });

  it('advice: an assertion issued to someone else and a shared attacker IP are critical', async () => {
    const h = await hashSamlRecords(issued, logins, { salt: 'a-random-salt-0123456789' });
    const r = await reconcileSamlLogins(h.issued, h.logins);
    expect(r.counts).toMatchObject({ matched: 2, orphan: 2, 'unmapped-app': 1 });
    const a = adviseSamlReconcile(r);
    expect(a.severity).toBe('critical');
    expect(a.hypotheses.map((x) => x.pattern).join(' ')).toMatch(/issued to someone else/);
    expect(a.clusters.byIp[0]).toMatchObject({ logins: 2, subjects: 2 });
    expect(a.actions[0].phase).toBe('contain');
    expect(a.actions.some((x) => x.phase === 'close-gaps')).toBe(true);
    const clean = adviseSamlReconcile(await reconcileSamlLogins(h.issued, [h.logins[0]]));
    expect(clean).toMatchObject({ severity: 'none', verdict: 'clean' });
  });

  it('worker: signed report, records never stored, findings revealed only with the local key', async () => {
    const h = await hashSamlRecords(issued, logins, { salt: 'a-random-salt-0123456789' });
    const { res, body, db } = await post('/testnet/saml/jobs', { input: {}, records: { issued: h.issued, logins: h.logins, options: { windowBeforeMs: 300_000 } } });
    expect(res.status).toBe(201); expect((body.pay as { amount: string }).amount).toBe('2');
    const stored = db.events.map((e) => e.body).join('\n');
    expect(stored).not.toContain(h.logins[3].subject); // no record, even hashed, is kept
    expect(stored).toMatch(/loginsSha256/);
    const signed = resultOf<SignedSamlReport>(db);
    expect(verifySamlReport(signed)).toBe(true);
    expect(signed.advice.severity).toBe('critical');
    expect(verifySamlReport({ ...signed, advice: { ...signed.advice, severity: 'none' } })).toBe(false);
    const shown = revealFindings(signed, h.key);
    expect(shown.findings.map((f) => f.subject)).toContain('eve@corp.example');
    expect(shown.byIp[0].ip).toBe('203.0.113.9');
    const clear = await post('/testnet/saml/jobs', { input: {}, records: { issued, logins } });
    expect(clear.res.status).toBe(400); expect(clear.db.events).toHaveLength(0);
  });

  it('limits fit one Worker run; a longer period splits into batches that give the single-run counts', async () => {
    expect(MAX_SAML_RECORDS).toBe(12_000);
    const over = Array.from({ length: MAX_SAML_RECORDS + 1 }, (_, i) => ({ at: i, subject: 'a'.repeat(64), app: 'crm' }));
    expect(() => checkHashedRecords({ issued: over, logins: over.slice(0, 1) })).toThrow(/--split/);
    const big = await post('/testnet/saml/jobs', { input: {}, records: { issued: [], logins: [], pad: 'x'.repeat(11 * 1024 * 1024) } });
    expect(big.res.status).toBe(413); expect(String(big.body.error)).toMatch(/--split/); expect(big.db.events).toHaveLength(0);

    // 3 hours of logins: some by assertion ID, some by window, an assertion issued long before its login,
    // a replay across a cut, an app with issuances only in the first hour, an orphan in the last hour.
    const iss: IssuedAssertion[] = []; const lg: SpLogin[] = [];
    for (let i = 0; i < 180; i++) {
      const id = i % 2 === 0;
      iss.push({ at: m(i), subject: `u${i % 7}@corp.example`, app: i < 60 ? (i % 3 ? 'crm' : 'wiki') : 'crm', ...(id ? { assertionId: `as-${i}` } : {}), source: 'okta' });
      if (i % 3 || i >= 60) lg.push({ at: m(i) + 20_000, subject: `u${i % 7}@corp.example`, app: 'crm', ...(id ? { assertionId: `as-${i}` } : {}), source: 'saas' });
    }
    lg.push({ at: m(170), subject: 'u2@corp.example', app: 'crm', assertionId: 'as-2', source: 'saas' });   // replay of a first-batch assertion
    lg.push({ at: m(175), subject: 'u0@corp.example', app: 'wiki', source: 'saas' });                         // wiki only issued in hour 1
    lg.push({ at: m(176), subject: 'mallory@corp.example', app: 'crm', source: 'saas' });                     // never issued
    lg.push({ at: m(120) + 30_000, subject: 'u1@corp.example', app: 'crm', assertionId: 'as-10', source: 'saas' }); // issued 110 min before... and also used at m(10)
    const h = await hashSamlRecords(iss, lg, { salt: 'batch-salt-0123456789abcdef' });
    const single = await reconcileSamlLogins(h.issued, h.logins);
    const batches = splitSamlBatches(h.issued, h.logins, {}, 60);
    expect(batches.length).toBeGreaterThan(2);
    for (const b of batches) { expect(b.logins.length).toBeLessThanOrEqual(60); expect(b.issued.length).toBeLessThanOrEqual(60); }
    expect(batches.flatMap((b) => b.logins)).toHaveLength(h.logins.length);
    const runs: SignedSamlReport[] = [];
    for (const b of batches) {
      const checked = checkHashedRecords(JSON.parse(JSON.stringify({ issued: b.issued, logins: b.logins, options: b.options })));
      const report = await reconcileSamlLogins(checked.issued, checked.logins, checked.options);
      runs.push(signSamlReport({ report, advice: adviseSamlReconcile(report), at: '2026-12-05T00:00:00Z', network: 'testnet' }, SEED));
    }
    const merged = mergeSamlRuns(runs);
    expect(merged.counts).toEqual(single.counts);
    expect(merged.counts.reused).toBeGreaterThanOrEqual(2);
    expect(merged.verdict).toBe('findings');
    expect(merged.cuts).toHaveLength(batches.length - 1);
  });

  it('card: rules only, priced, skill linked', async () => {
    const { default: worker, agentPrice } = await import('../../packages/cappz-check-worker/worker');
    const e = ENV(memoryD1());
    expect([agentPrice(e, 'saml'), agentPrice(e, 'legacy')]).toEqual([2, 1]);
    const card = await (await worker.fetch(new Request('http://x/mainnet/saml/agent'), e, ctx)).json() as { model: unknown; skill: string; payTo: string };
    expect(card.model).toBeNull(); expect(card.skill).toMatch(/monitoring-saml-logins$/);
    const legacy = await (await worker.fetch(new Request('http://x/mainnet/legacy/agent'), e, ctx)).json() as { skill: string };
    expect(legacy.skill).toMatch(/retiring-legacy-apps$/);
  });
});

describe('16.7.0 legacy retirement reviewer', () => {
  const day = 86400_000;
  const verifierReport = async (o: { looser?: number; days: number; n: number; denials?: number }) => {
    let t = T0; const sc = createShadowComparison({ now: () => t });
    for (let i = 0; i < o.n; i++) { t = T0 + (o.days * day * i) / Math.max(1, o.n - 1); sc.record({ cappz: { allowed: true, reason: 'ok' }, cappzMs: 0.2, legacy: 'allow', legacyMs: 1.1, path: '/pay' }); }
    for (let i = 0; i < (o.denials ?? 0); i++) sc.record({ cappz: { allowed: false, reason: 'revoked' }, cappzMs: 0.2, legacy: 'deny', legacyMs: 1, path: '/pay' });
    for (let i = 0; i < (o.looser ?? 0); i++) sc.record({ cappz: { allowed: true, reason: 'ok' }, cappzMs: 0.2, legacy: 'deny', path: '/admin' });
    return sc.report({ instanceUsdPerHour: 0.034, vcpus: 2, label: 'c7g.large (assumption)' });
  };

  it('verifier: retire now, keep shadowing with an ETA, or investigate a looser verdict', async () => {
    const ready = reviewVerifierShadow(await verifierReport({ n: 10_000, days: 8, denials: 12 }));
    expect(ready.advice).toBe('retire-now'); expect(ready.steps[0]).toMatch(/edge\.legacy\.retire/); expect(ready.savings).toMatch(/USD per million/);
    const early = reviewVerifierShadow(await verifierReport({ n: 2000, days: 2, denials: 12 }));
    expect(early.advice).toBe('keep-shadow'); expect(early.eta).toMatch(/day/);
    const looser = reviewVerifierShadow(await verifierReport({ n: 10_000, days: 8, denials: 12, looser: 3 }));
    expect(looser.advice).toBe('investigate'); expect(looser.steps[0]).toMatch(/\/admin/);
  });

  it('routes: cut over with the exact command, fix with grouped differences, keep shadowing', async () => {
    let t = T0; const rs = createRouteShadow({ now: () => t });
    for (let i = 0; i < 1200; i++) { t = T0 + 8 * day * i / 1199; rs.record('GET /api/orders/:id', { outcome: 'match', method: 'GET', path: '/api/orders/1', legacyStatus: i % 50 ? 200 : 404 }); }
    for (let i = 0; i < 30; i++) rs.record('POST /api/orders', { outcome: i < 5 ? 'mismatch' : 'match', method: 'POST', path: '/api/orders', where: ['header:date', 'body:created_at'] });
    rs.record('GET /api/rare', { outcome: 'match', method: 'GET', path: '/api/rare' });
    const cost = { instanceUsdPerHour: 0.034, vcpus: 2, label: 'x' };
    const reports = [await rs.report('GET /api/orders/:id', cost), await rs.report('POST /api/orders', cost), await rs.report('GET /api/rare', cost)];
    const checked = await checkLegacyInput({ kind: 'routes', reports });
    const r = reviewRouteReports(checked.kind === 'routes' ? checked.reports : []);
    expect(r.routes.map((x) => x.advice)).toEqual(['cutover-now', 'fix', 'keep-shadow']);
    expect(r.routes[0].command).toContain('php-port.ts cutover --route "GET /api/orders/:id"');
    expect(r.routes[1].differences!.map((d) => d.where)).toEqual(expect.arrayContaining(['header:date', 'body:created_at']));
    expect(r.routes[1].differences!.find((d) => d.where === 'header:date')!.rule).toMatch(/ignoreHeaders/);
    await expect(checkLegacyInput({ kind: 'routes', reports: [{ ...reports[0], matchPct: 100, requests: 99999 }] })).rejects.toThrow(/reportHash/);
  });

  it('inventory: an ordered plan by wave, no source code accepted', async () => {
    const inv = inventoryPhpApp({ files: [
      { path: 'api/orders.php', text: '<?php $pdo->query("SELECT * FROM orders"); echo json_encode($rows);' },
      { path: 'api/order_create.php', text: '<?php $pdo->prepare("INSERT INTO orders (id) VALUES (?)"); session_start(); echo json_encode(["ok"=>1]);' },
      { path: 'pay.php', text: '<?php $k = getenv("STRIPE_SECRET_KEY"); curl_init("https://api.stripe.com");' },
    ], accessLog: '1.1.1.1 - - [09/Nov/2026:08:00:00 +0000] "GET /api/orders.php HTTP/1.1" 200 10\n'.repeat(5) });
    const r = await reviewInventory(inv);
    expect(r.plan.length).toBeGreaterThan(0);
    expect(r.plan[0].wave).toBeLessThanOrEqual(r.plan[r.plan.length - 1].wave);
    expect(r.summary).toMatch(/developer-days/);
    expect(r.inventoryHash).toMatch(/^[0-9a-f]{64}$/);
    await expect(checkLegacyInput({ kind: 'inventory', inventory: { ...inv, routes: [{ ...inv.routes[0], text: '<?php' }] } })).rejects.toThrow(/no source code/);
  });

  it('worker: signed review; edited evidence refused before any job opens', async () => {
    const report = await verifierReport({ n: 10_000, days: 8, denials: 12 });
    const { res, body, db } = await post('/mainnet/legacy/jobs', { input: { kind: 'verifier', report } });
    expect(res.status).toBe(201); expect((body.pay as { destination: string }).destination).toBe('rhszv2Ghe8NbqPDmmdJvJ4Cq2E3hjfYnYh');
    const signed = resultOf<SignedLegacyReview<{ advice: string; reportHash: string }>>(db);
    expect(verifyLegacyReview(signed)).toBe(true);
    expect(signed.review).toMatchObject({ advice: 'retire-now', reportHash: report.reportHash });
    const bad = await post('/mainnet/legacy/jobs', { input: { kind: 'verifier', report: { ...report, agreementPct: 100, requests: 1 } } });
    expect(bad.res.status).toBe(400); expect(bad.db.events).toHaveLength(0);
  });
});
