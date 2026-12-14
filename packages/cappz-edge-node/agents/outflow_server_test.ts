/**
 * The multi-chain outflow guard agent end to end under Deno (16.10.0), against a stand-in XRP Ledger: setup help,
 * a paid period, an in-policy co-signature, refusals, the per-block watch matching the approved payment, an
 * unapproved payment raising a signed alert, containment pausing the guard, and the owners' resume.
 * Run: deno test --config deno.json --allow-read --allow-write --allow-env --allow-net packages/cappz-edge-node/agents/outflow_server_test.ts
 * (the rules are tested in src/test/outflow-guard-*.test.ts.)
 */
import { createOutflow } from './outflow.ts';
import type { JobEvent, JobStore } from '../../../src/lib/agentKit/paidAgent.ts';
import { groupIdFor, signControl, signPolicy } from '../../../src/lib/treasury/outflowGuard/policy.ts';
import type { ControlRecord, OutflowGroupPolicy } from '../../../src/lib/treasury/outflowGuard/types.ts';
import { LSF_DISABLE_MASTER } from '../../../src/lib/treasury/vaultGuard.ts';
import { toHex } from '../../../src/lib/identity/canonical.ts';
import { ed25519 } from '@noble/curves/ed25519.js';
import { Wallet, decode } from 'xrpl';

const eq = (a: unknown, b: unknown, what: string) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${what}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); };
const ok = (c: boolean, what: string) => { if (!c) throw new Error(what); };

function memoryStore(): JobStore & { log: JobEvent[] } {
  const log: JobEvent[] = []; const results = new Map<string, Uint8Array>();
  return {
    log,
    async append(e) { log.push(e); }, async events() { return [...log]; }, async eventsFor(id) { return log.filter((e) => e.jobId === id); },
    async paymentUsed(h) { return log.some((e) => e.type === 'StagePaid' && e.txHash === h); },
    async putResult(j, s, b) { results.set(`${j}-${s}`, b); }, async getResult(j, s) { return results.get(`${j}-${s}`) ?? null; },
  };
}

Deno.test({ name: 'outflow guard: setup, co-sign, refuse, watch, alert, contain, resume', sanitizeOps: false, sanitizeResources: false, fn: async () => {
  const dir = await Deno.makeTempDir({ prefix: 'cappz-outflow-' });
  const stores: Record<string, ReturnType<typeof memoryStore>> = {};
  const json = (code: number, body: unknown) => new Response(JSON.stringify(body), { status: code, headers: { 'content-type': 'application/json' } });
  let now = Date.parse('2026-12-10T12:00:00.000Z');

  // Owners, vault and the policy (one XRPL testnet leg; the combined budget in "usd").
  const owners = [0, 1, 2].map(() => ed25519.utils.randomSecretKey());
  const genesis = { owners: { keys: owners.map((s) => toHex(ed25519.getPublicKey(s))), quorum: 2 }, salt: 'node-test-salt-01' };
  const vault = Wallet.generate(); const desk = Wallet.generate().classicAddress; const thief = Wallet.generate().classicAddress;
  const ops = [Wallet.generate(), Wallet.generate()]; const rec = [Wallet.generate().classicAddress, Wallet.generate().classicAddress];
  const policy: OutflowGroupPolicy = {
    kind: 'cappz-outflow-policy/v2', groupId: await groupIdFor(genesis.owners, genesis.salt), genesis, version: 1, owners: genesis.owners, windowHours: 24,
    legs: [{ id: 'xrpl-hot', ledger: 'xrpl/testnet', account: vault.classicAddress, destinations: [{ address: desk, label: 'Desk' }], limits: [{ asset: 'native', perTx: '50000000', perWindow: '80000000' }], maxFee: '1000', maxValidityAhead: 20, setup: { operators: ops.map((o) => o.classicAddress), recovery: rec, perSpend: 1 } }],
    combined: { unit: 'usd', perWindow: '1000', rates: [{ asset: 'xrpl/testnet:native', price: '2', decimals: 6 }], ratesExpireAt: '2027-01-01T00:00:00.000Z' },
    containment: { triggers: ['unapproved', 'delegation', 'governance-change'], webhook: 'https://ops.test/suspend' },
  };
  const signedPolicy = { policy, signatures: [signPolicy(policy, owners[0]), signPolicy(policy, owners[1])] };
  const g = policy.groupId;

  // The stand-in ledger.
  let guardId = ''; let sequence = 42; let current = 1000;
  const rows: Array<Record<string, unknown>> = [];
  const xrplRpc = async (_net: string, method: string, p: Record<string, unknown>): Promise<unknown> => {
    if (method === 'account_info') return { account_data: { Account: vault.classicAddress, Sequence: sequence, Flags: LSF_DISABLE_MASTER, Balance: '500000000', signer_lists: [{ SignerQuorum: 6, SignerEntries: [{ SignerEntry: { Account: guardId, SignerWeight: 5 } }, ...ops.map((o) => ({ SignerEntry: { Account: o.classicAddress, SignerWeight: 1 } })), ...rec.map((a) => ({ SignerEntry: { Account: a, SignerWeight: 3 } }))] }] } };
    if (method === 'ledger_current') return { ledger_current_index: current };
    if (method === 'account_tx') return { transactions: rows.filter((r) => (r.ledger_index as number) >= (p.ledger_index_min as number)), ledger_index_max: current - 1 };
    throw new Error(`unexpected ${method}`);
  };
  const posts: Array<{ url: string; body: string }> = [];
  const fetchImpl = (async (u: string | URL | Request, init?: RequestInit) => { posts.push({ url: String(u), body: String(init?.body ?? '') }); return new Response('{}'); }) as typeof fetch;

  const of = await createOutflow({
    network: 'testnet', payTo: 'rN7n7otQDd6FczFgLdSqtcsAUxDkw6fzRH', pow: 'rN7n7otQDd6FczFgLdSqtcsAUxDkw6fzRH', publicBase: 'https://node.test/agents', nodeKeyHex: 'ab'.repeat(32),
    dataDir: dir, secret: 'cd'.repeat(32), prices: { guardPerLeg: 10, watchPerLegDay: 0.1, exposure: 1 }, guardDays: 30, endpoints: {}, xrplRpc: xrplRpc as never, ownHosts: [],
    fileJobStore: async (d) => (stores[d] ??= memoryStore()),
    signed: async (eventType, targetAddress, payload) => ({ eventType, targetAddress, payload, txHash: crypto.randomUUID(), timestamp: new Date(now).toISOString() }) as never,
    evidenceFor: () => ({}), verifyHow: 'test', json: json as never, fetchImpl, now: () => now, resolve: async () => ['93.184.216.34'],
  });
  const route = (u: string, init?: RequestInit) => of.route(new Request(`https://node.test${u}`, init), new URL(`https://node.test${u}`)).then((r) => r!);
  const post = (u: string, body: unknown) => route(u, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  ok(of.offeredLedgers.includes('xrpl/testnet') && !of.offeredLedgers.includes('xrpl/mainnet'), 'a testnet node offers test ledgers only');
  ok('outflow-guard' in of.agents && 'outflow-watch' in of.agents, 'guard and watch are offered');

  // 1. Setup help (free): the guard for the leg and its signer list.
  const setup = await (await post('/agents/outflow-guard/setup', { policy: signedPolicy })).json() as { groupId: string; legs: Array<{ guard: { id: string }; setup: unknown }> };
  eq(setup.groupId, g, 'setup names the group');
  guardId = setup.legs[0].guard.id;
  ok(/^r/.test(guardId) && JSON.stringify(setup.legs[0].setup).includes(guardId), 'the setup puts the guard in the signer list');
  eq((await post('/agents/outflow-guard/setup', { policy: { ...policy, legs: [{ ...policy.legs[0], ledger: 'xrpl/mainnet' }] } })).status, 422, 'a mainnet leg on a testnet node is refused');

  // 2. Hire and pay: the policy is adopted.
  const guard = of.agents['outflow-guard']!.agent;
  const forged = { policy, signatures: [signPolicy(policy, owners[0])] };
  ok(await of.agents['outflow-guard']!.check!({ policy: forged }) !== null, 'one owner signature is not a quorum');
  const { job } = await guard.openJob({ policy: signedPolicy, alertUrl: 'https://alerts.test/hook' });
  eq(job.terms.price, 10, '10 XRP per leg');
  eq((await post(`/agents/outflow-guard/cosign/${g}`, { leg: 'xrpl-hot', unsigned: {} })).status, 404, 'unknown group before adoption');
  await stores[`${dir}/outflow-guard`].append({ type: 'StagePaid', jobId: job.jobId, at: new Date(now).toISOString(), stage: 0, txHash: 'P'.repeat(64), delivered: '10' });
  void guard.work(job.jobId); // adopts, then waits for the period's end
  for (let i = 0; i < 50; i++) { if ((await route(`/agents/outflow-guard/status/${g}`)).status === 200) break; await new Promise((r) => setTimeout(r, 20)); }
  const status = await (await route(`/agents/outflow-guard/status/${g}`)).json() as { active: boolean; setup: Array<{ check: { state: string } }>; guard: { state: string } };
  eq([status.active, status.guard.state, status.setup[0].check.state], [true, 'guarding', 'guard-load-bearing'], 'active, guarding, load-bearing');

  // 3. Co-sign in policy; refuse what is not.
  const pay = (over: Record<string, unknown> = {}) => ({ TransactionType: 'Payment', Account: vault.classicAddress, Destination: desk, Amount: '35000000', Fee: '120', Sequence: sequence, LastLedgerSequence: current + 10, Flags: 0, SigningPubKey: '', ...over });
  const good = pay();
  const r1 = await (await post(`/agents/outflow-guard/cosign/${g}`, { leg: 'xrpl-hot', unsigned: good })).json() as { approved: boolean; signature: { txBlob: string } };
  ok(r1.approved, `in-policy payment approved: ${JSON.stringify(r1)}`);
  const guardSigned = decode(r1.signature.txBlob) as { Signers: Array<{ Signer: { Account: string } }> };
  eq(guardSigned.Signers[0].Signer.Account, guardId, 'signed by the guard');
  const refuse = async (unsigned: unknown, code: string, what: string) => {
    const r = await post(`/agents/outflow-guard/cosign/${g}`, { leg: 'xrpl-hot', unsigned });
    const b = await r.json() as { approved: boolean; reasons?: Array<{ code: string }> };
    ok(r.status === 422 && !b.approved && (b.reasons ?? []).some((x) => x.code === code), `${what}: expected ${code}, got ${JSON.stringify(b)}`);
  };
  await refuse(pay({ Destination: thief }), 'destination-not-allowed', 'a thief');
  await refuse(pay({ Amount: '60000000' }), 'over-tx-cap', 'over the per-transaction cap');
  await refuse(pay({ Amount: '50000000' }), 'over-window-cap', 'the live approval counts in the window (35 + 50 > 80)');
  await refuse(pay({ Sequence: sequence + 5 }), 'sequence-gap', 'a pre-signed future sequence');
  await refuse({ TransactionType: 'SignerListSet', Account: vault.classicAddress, SignerQuorum: 1, SignerEntries: [], Fee: '120', Sequence: sequence, LastLedgerSequence: current + 10 }, 'governance-change', 'a change of control');

  // 4. The approved payment validates: the watch matches it, no alert.
  rows.push({ hash: 'A'.repeat(64), ledger_index: 1003, validated: true, close_time_iso: new Date(now).toISOString(), meta: { TransactionResult: 'tesSUCCESS', delivered_amount: '35000000' }, tx_json: { ...good, Signers: guardSigned.Signers } });
  sequence++; current = 1005; now += 6000;
  await of.tick(); await new Promise((r) => setTimeout(r, 200));
  type Status = { reconciliation: { clean: boolean; notMatched: unknown[] }; alerts: Array<{ eventType: string }>; guard: { state: string; pauseHash?: string } };
  let st = await (await route(`/agents/outflow-guard/status/${g}`)).json() as Status;
  eq([st.reconciliation.clean, st.alerts.length], [true, 0], 'the approved payment is matched; no alert');

  // 5. A payment the guard never saw (keys stolen and the setup bypassed): signed alert; containment pauses the guard.
  rows.push({ hash: 'B'.repeat(64), ledger_index: 1007, validated: true, close_time_iso: new Date(now).toISOString(), meta: { TransactionResult: 'tesSUCCESS', delivered_amount: '40000000' }, tx_json: { ...pay({ Destination: thief, Amount: '40000000' }), Signers: [] } });
  sequence++; current = 1009; now += 6000;
  await of.tick(); await new Promise((r) => setTimeout(r, 200));
  st = await (await route(`/agents/outflow-guard/status/${g}`)).json() as Status;
  const types = st.alerts.map((a) => a.eventType);
  ok(types.includes('OutflowUnapproved') && types.includes('OutflowGuardPaused'), `alert and pause: ${types.join(', ')}`);
  eq(st.guard.state, 'paused', 'the guard is paused');
  ok(posts.some((p) => p.url === 'https://ops.test/suspend' && p.body.includes('OutflowUnapproved')), 'the owners\' webhook was called');
  ok(posts.some((p) => p.url === 'https://alerts.test/hook'), 'the hirer\'s alert URL was called');
  await refuse(pay({ Amount: '1000000' }), 'guard-paused', 'nothing is co-signed while paused');

  // 6. Resume: one owner is not enough; a quorum naming the pause is.
  const pauseHash = st.guard.pauseHash!;
  ok(/^[0-9a-f]{64}$/.test(pauseHash ?? ''), `the status names the pause: ${JSON.stringify(st.guard)}`);
  const base: ControlRecord = { kind: 'cappz-outflow-control/v1', groupId: g, action: 'resume', reason: 'reviewed: keys rotated', at: new Date(now).toISOString(), by: 'owners', resumes: pauseHash };
  eq((await post(`/agents/outflow-guard/control/${g}`, { record: { ...base, signatures: [signControl(base, owners[0])] } })).status, 422, 'one owner cannot resume');
  eq((await post(`/agents/outflow-guard/control/${g}`, { record: { ...base, signatures: [signControl(base, owners[0]), signControl(base, owners[2])] } })).status, 200, 'a quorum resumes');
  const after = await (await post(`/agents/outflow-guard/cosign/${g}`, { leg: 'xrpl-hot', unsigned: pay({ Amount: '1000000' }) })).json() as { approved: boolean };
  ok(after.approved, `resumed: 1 XRP fits (35 + 40 stolen + 1 of 80): ${JSON.stringify(after)}`);
  await refuse(pay({ Amount: '6000000', Sequence: sequence + 1 }), 'sequence-gap', 'the next sequence only');

  // 7. (16.14.1) An unclean stop left the saved watch state zero-filled: the file is set aside, watching restarts from the
  // current block, and the gap is raised once (signed), instead of the watch failing every tick.
  const statePath = `${dir}/groups/${g}/watch-state.json`;
  await Deno.writeFile(statePath, new Uint8Array(64));
  const warned: string[] = []; const warn = console.warn; console.warn = (m: string) => { warned.push(String(m)); };
  try {
    current = 1011; now += 6000; await of.tick(); await new Promise((r) => setTimeout(r, 200));
    current = 1013; now += 6000; await of.tick(); await new Promise((r) => setTimeout(r, 200));
  } finally { console.warn = warn; }
  st = await (await route(`/agents/outflow-guard/status/${g}`)).json() as Status;
  const gapsRaised = st.alerts.filter((a) => a.eventType === 'OutflowWatchGap' && JSON.stringify(a).includes('damaged'));
  eq(gapsRaised.length, 1, 'one signed gap for the damaged state');
  ok([...Deno.readDirSync(`${dir}/groups/${g}`)].some((e) => e.name.startsWith('watch-state.json.damaged-')), 'the damaged file is kept aside');
  ok(JSON.parse(Deno.readTextFileSync(statePath)).cursor['xrpl-hot'] >= 1011, 'watching resumed from the current block');
  ok(!warned.some((m) => m.includes('is not valid JSON')), `no parser error loop: ${warned.join(' | ')}`);
} });
