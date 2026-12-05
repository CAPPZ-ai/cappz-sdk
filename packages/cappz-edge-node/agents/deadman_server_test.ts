/**
 * The dead-man switch agent end to end under Deno (16.7.0), against a stand-in ledger: release key, policy
 * check, content upload, arm, rejected and duress check-ins, the trigger, the release and the trustees' recovery.
 * Run: deno test --config deno.json --allow-read --allow-write --allow-env packages/cappz-edge-node/agents/deadman_server_test.ts
 * (the rules are tested in src/test/deadman-switch.test.ts.)
 */
import { createDeadman } from './deadmanServer.ts';
import type { JobEvent, JobStore } from '../../../src/lib/agentKit/paidAgent.ts';
import { buildSwitch, memoFor, memoTransaction, newSwitchId, openShare, pinKey, preimageCondition, recoverContent, type DeadmanRelease } from '../../../src/lib/deadman/deadmanSwitch.ts';
import { boxPublicKeyHex, generateBoxKeyPair } from '../../../src/lib/crypto/sealedBox.ts';
import { handoverTransaction } from '../../../src/lib/deadman/deadmanSwitch.ts';
import { Wallet } from 'xrpl';

const eq = (a: unknown, b: unknown, what: string) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${what}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); };
const DAY = 86_400_000;
const OWNER = 'rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe';

function memoryStore(): JobStore & { log: JobEvent[] } {
  const log: JobEvent[] = []; const results = new Map<string, Uint8Array>();
  return {
    log,
    async append(e) { log.push(e); }, async events() { return [...log]; }, async eventsFor(id) { return log.filter((e) => e.jobId === id); },
    async paymentUsed(h) { return log.some((e) => e.type === 'StagePaid' && e.txHash === h); },
    async putResult(j, s, b) { results.set(`${j}-${s}`, b); }, async getResult(j, s) { return results.get(`${j}-${s}`) ?? null; },
  };
}

Deno.test('dead-man switch: arm, reject a wrong PIN, alert on duress, trigger, release, recover', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'cappz-deadman-' });
  const stores: Record<string, ReturnType<typeof memoryStore>> = {};
  const json = (code: number, body: unknown) => new Response(JSON.stringify(body), { status: code, headers: { 'content-type': 'application/json' } });
  // The stand-in ledger: the owner's transactions and the latest validated ledger's close time.
  const t0 = Date.now(); let now = t0; let index = 5000;
  const rows: Array<Record<string, unknown>> = [];
  const submit = (memo: string, at: number) => { rows.push({ hash: `TX${rows.length}`, ledger_index: ++index, validated: true, close_time_iso: new Date(at).toISOString(), meta: { TransactionResult: 'tesSUCCESS' }, tx_json: memoTransaction(OWNER, memo) }); };
  const ledger = async (method: string, p: Record<string, unknown>) => {
    if (method === 'ledger') return { ledger: { ledger_index: index, ledger_hash: 'LH'.repeat(32), close_time_iso: new Date(now).toISOString() } };
    if (method === 'account_tx') return { transactions: rows.filter((r) => (r.ledger_index as number) >= (p.ledger_index_min as number) && (r.ledger_index as number) <= (p.ledger_index_max as number)) };
    if (method === 'submit') { submitted.push(String(p.tx_blob)); return { engine_result: 'tesSUCCESS', tx_json: { hash: 'HANDOVER' } }; }
    if (method === 'account_info') return { account_data: { Flags: 0 } };
    if (method === 'account_objects') return { account_objects: ticketGone ? [] : [{ TicketSequence: 77 }] };
    throw new Error(method);
  };
  const submitted: string[] = []; let ticketGone = true;
  const emails: Array<{ to: string[]; text: string }> = [];
  const posts: Array<{ url: string; body: string }> = [];
  const dm = await createDeadman({
    network: 'testnet', payTo: 'rN7n7otQDd6FczFgLdSqtcsAUxDkw6fzRH', pow: 'rN7n7otQDd6FczFgLdSqtcsAUxDkw6fzRH', publicBase: 'https://node.test/agents', nodeKeyHex: 'ab'.repeat(32),
    dataDir: dir, secret: 'test-secret-0123456789-0123456789-abcdef', prices: { year: 1, month: 0.25 }, maxContentBytes: 1024 * 1024, pollMs: 0,
    ledger: ledger as never, fileJobStore: async (d) => (stores[d] ??= memoryStore()),
    signed: async (eventType, targetAddress, payload) => ({ eventType, targetAddress, payload, txHash: crypto.randomUUID() }),
    evidenceFor: () => ({}), verifyHow: 'test', json, cors: {},
    post: async (url, init) => { posts.push({ url, body: String(init.body) }); },
    email: { send: async (to, _subject, text) => { emails.push({ to, text }); } }, claimPage: 'https://app.test/trustee',
  });
  const route = (u: string, init?: RequestInit) => dm.route(new Request(`https://node.test${u}`, init), new URL(`https://node.test${u}`)).then((r) => r!);

  // 1. The owner asks for the release key and builds the switch on their computer.
  const switchId = newSwitchId();
  const rk = await (await route(`/agents/deadman/release-key/${switchId}`)).json() as { node: { base: string; releaseKey: string } };
  const keys = await Promise.all([0, 1, 2].map(() => generateBoxKeyPair()));
  const trustees = keys.map((k, i) => ({ id: `t${i + 1}`, encryptionKey: boxPublicKeyHex(k.publicKey).publicKey, notify: [`https://hooks.test/t${i + 1}`] }));
  const preimage = crypto.getRandomValues(new Uint8Array(32)); const cond = preimageCondition(preimage);
  const handed = Wallet.generate();
  const handoverBlob = handed.sign(handoverTransaction(handed.classicAddress, 'rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh', 77) as never).tx_blob;
  const built = await buildSwitch({
    switchId, network: 'testnet', owner: OWNER, node: rk.node, checkInDays: 30, graceDays: 7, warnDays: 5, threshold: 2, trustees,
    ownerNotify: ['https://ntfy.sh/owner-topic'], pin: '4821', duressPin: '9911', duress: 'alert',
    content: { name: 'will.txt', bytes: new TextEncoder().encode('The deed is in the safe.') }, message: 'Call the notary first.',
    escrows: [{ sequence: 12, destination: 'rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh', amountDrops: '25000000', condition: cond.condition, preimage }],
    handovers: [{ account: handed.classicAddress, heir: 'rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh', ticketSequence: 77, blobHex: handoverBlob }],
    emails: { owner: ['owner@example.com'], trustees: { t1: ['t1@example.com'] } },
  });
  eq(await dm.check({ policy: { ...built.policy, node: { ...rk.node, releaseKey: 'ab'.repeat(65) } } }) !== null, true, 'a policy sealed to another key is refused');
  eq(await dm.check({ policy: built.policy, periods: 2 }), null, 'the policy is accepted');
  eq(await dm.check({ policy: built.policy, plan: 'year', count: 101 }) !== null, true, 'at most 100 years at once');
  eq(await dm.check({ policy: built.policy, plan: 'month', count: 13 }) !== null, true, 'at most 12 months at once');
  eq(await dm.check({ policy: built.policy, plan: 'week' }) !== null, true, 'only month or year');
  eq((await dm.agent.openJob({ policy: built.policy, periods: 2 })).job.terms.price, 0.5, 'older clients: periods are months, at the month price');
  eq((await dm.agent.openJob({ policy: built.policy, plan: 'month', count: 3 })).job.terms.price, 0.75, '0.25 XRP a month');
  eq((await dm.agent.openJob({ policy: built.policy, plan: 'year', count: 100 })).job.terms.price, 100, 'a lifetime: 100 years for 100 XRP');
  const offer = await (await route(`/agents/deadman/release-key/${switchId}`)).json() as { prices: { year: number; month: number }; plans: Array<{ id: string; days: number; maxCount: number }>; pricePerPeriod: number };
  eq(JSON.stringify([offer.prices, offer.plans.map((p) => [p.id, p.days, p.maxCount]), offer.pricePerPeriod]), JSON.stringify([{ year: 1, month: 0.25 }, [['month', 30, 12], ['year', 365, 100]], 0.25]), 'the node lists both plans');
  const { job } = await dm.agent.openJob({ policy: built.policy, plan: 'year', count: 1 });
  eq(job.terms.price, 1, '1 XRP a year, paid in advance');
  eq((await route(`/agents/deadman/switches/${switchId}`)).status, 404, 'unpaid: no switch');
  await stores[`${dir}/jobs`].append({ type: 'StagePaid', jobId: job.jobId, at: new Date(t0).toISOString(), stage: 0, txHash: 'P'.repeat(64), delivered: '2' });
  eq(await dm.check({ policy: built.policy }) !== null, true, 'one policy per switch');

  // 2. Content: only the bytes the policy names, once.
  eq((await route(`/agents/deadman/switches/${switchId}/content`, { method: 'POST', body: new Uint8Array([1, 2, 3]) })).status, 422, 'other bytes refused');
  eq((await route(`/agents/deadman/switches/${switchId}/content`, { method: 'POST', body: built.ciphertext! as unknown as BodyInit })).status, 200, 'content stored');
  eq((await route(`/agents/deadman/switches/${switchId}/content`, { method: 'POST', body: built.ciphertext! as unknown as BodyInit })).status, 409, 'content never changes');
  eq((await route(`/agents/deadman/switches/${switchId}/content`)).status, 403, 'content not served before the trigger');

  // 3. Arm on the ledger; then a check-in with a wrong PIN, then one with the duress PIN.
  submit(await memoFor('arm', switchId, { policyHash: built.policyHash }), t0 + 60_000);
  now = t0 + DAY; await dm.tick(true);
  let st = await (await route(`/agents/deadman/switches/${switchId}`)).json() as Record<string, unknown>;
  eq(st.state, 'armed', 'armed from the ledger');
  eq(posts.some((p) => p.url === 'https://ntfy.sh/owner-topic' && p.body.includes('Ticket 77')), true, 'owner warned that the handover can no longer apply');
  ticketGone = false;
  submit(await memoFor('ck', switchId, { pinKeyHex: await pinKey('0000', switchId) }), t0 + 2 * DAY);
  submit(await memoFor('ck', switchId, { pinKeyHex: await pinKey('9911', switchId) }), t0 + 3 * DAY);
  now = t0 + 4 * DAY; await dm.tick(true);
  st = await (await route(`/agents/deadman/switches/${switchId}`)).json() as Record<string, unknown>;
  eq(st.state, 'armed', 'a duress check-in looks like a check-in');
  eq((st.lastCheckIn as { txHash: string }).txHash, 'TX2', 'the duress check-in moved the deadline');
  eq(JSON.stringify(st).includes('Duress'), false, 'nothing about duress in public');
  eq(posts.filter((p) => p.url === 'https://ntfy.sh/owner-topic' && p.body.includes('did not match your PIN')).length, 1, 'owner told about the rejected check-in');
  eq(posts.filter((p) => p.url.startsWith('https://hooks.test/') && p.body.includes('duress')).length, 3, 'every trustee alerted on duress');
  eq(posts.some((p) => p.url.includes('ntfy') && /duress/i.test(p.body)), false, 'the owner channel never hears of duress');

  // 4. Warning, grace, then the trigger (deadline day 33, trigger day 40).
  now = t0 + 29 * DAY; await dm.tick(true);
  eq(posts.some((p) => p.url.includes('ntfy') && p.body.includes('check in before')), true, 'owner warned');
  eq((await route(`/agents/deadman/switches/${switchId}/release`)).status, 404, 'not released before the trigger');
  now = t0 + 41 * DAY; await dm.tick(true);
  st = await (await route(`/agents/deadman/switches/${switchId}`)).json() as Record<string, unknown>;
  eq(st.state, 'triggered', 'triggered');
  const rel = await (await route(`/agents/deadman/switches/${switchId}/release`)).json() as { release: DeadmanRelease; record: { eventType: string; payload: { lastCheckIn: { txHash: string } } } };
  eq(rel.record.eventType, 'DeadmanTriggered', 'signed trigger record');
  eq(rel.record.payload.lastCheckIn.txHash, 'TX2', 'cites the last check-in');
  eq(posts.filter((p) => p.url.startsWith('https://hooks.test/') && p.body.includes('Call the notary first.')).length, 3, 'trustees told, with the owner\'s note');

  // 5. Two trustees recover the content; the escrow fulfillment is the one the condition needs.
  const ct = new Uint8Array(await (await route(`/agents/deadman/switches/${switchId}/content`)).arrayBuffer());
  const got = await recoverContent(rel.release, [await openShare(rel.release, 't1', keys[0].privateKey), await openShare(rel.release, 't3', keys[2].privateKey)], ct);
  eq(new TextDecoder().decode(got.bytes), 'The deed is in the safe.', 'content recovered');
  eq(rel.release.escrows[0].fulfillment, cond.fulfillment, 'escrow fulfillment released');

  // 6. Inheritance: the node submitted the owner's signed handover on trigger; emails said how to claim, carried no secret.
  eq(submitted, [handoverBlob], 'handover submitted once, on trigger');
  eq((rel.record.payload as unknown as { handovers: Array<{ result: string }> }).handovers[0].result, 'tesSUCCESS', 'trigger record cites the handover');
  const released = emails.filter((e) => e.to.includes('t1@example.com') && e.text.includes('released'));
  eq(released.length, 1, 'trustee emailed on release');
  eq(released[0].text.includes('https://app.test/trustee?node='), true, 'email links the claim page');
  eq(emails.some((e) => e.text.includes(handoverBlob) || e.text.includes('The deed')), false, 'no email carries a secret');
  eq(emails.some((e) => e.to.includes('owner@example.com') && /duress/i.test(e.text)), false, 'owner email never hears of duress');
  await Deno.remove(dir, { recursive: true });
});
