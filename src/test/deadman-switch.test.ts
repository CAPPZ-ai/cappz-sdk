// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { combineShares, splitSecret } from '../lib/deadman/shamir';
import {
  buildSwitch, deadmanStatus, eventsOf, memoFor, memoTransaction, memosFromAccountTx, newSwitchId, openShare, openVerifiers,
  pinKey, policyProblem, preimageCondition, recoverContent, releaseKeyFor, releaseOf, sealShareFor, openSharedShare,
  escrowFinishTransaction, LAPSE_GRACE_DAYS, type DeadmanEvent,
  handoverTransaction, handoverBlobProblem, handoverHealth, burnTicketTransaction, newInheritanceCode, heirKeyFromCode, openContacts, isHybridKeyHex,
  deadmanPaymentOf, deadmanPaymentProblem, deadmanPriceOf, paidDaysOf, LIFETIME_YEARS,
} from '../lib/deadman/deadmanSwitch';
import { Wallet } from 'xrpl';
import { generateBoxKeyPair, boxPublicKeyHex } from '../lib/crypto/sealedBox';

const DAY = 86_400_000;
const SECRET = 'node-secret-for-tests-0123456789abcdef';
const OWNER = 'rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe';
const hex = (s: string) => Buffer.from(s).toString('hex').toUpperCase();

describe('16.7.0 Shamir over GF(256)', () => {
  it('any threshold of the shares gives the secret; fewer do not', () => {
    const secret = crypto.getRandomValues(new Uint8Array(32));
    const s = splitSecret(secret, 5, 3);
    expect(combineShares([s[0], s[2], s[4]])).toEqual(secret);
    expect(combineShares([s[4], s[1], s[3]])).toEqual(secret);
    expect(combineShares([s[0], s[1]])).not.toEqual(secret);
    expect(combineShares(splitSecret(secret, 1, 1))).toEqual(secret);
    expect(() => splitSecret(secret, 2, 3)).toThrow();
  });
});

async function setup(o: { duress?: 'alert' | 'alert-and-release'; threshold?: number } = {}) {
  const switchId = newSwitchId();
  const release = await releaseKeyFor(SECRET, 'testnet', switchId);
  const t = await Promise.all([0, 1, 2].map(() => generateBoxKeyPair()));
  const trustees = t.map((k, i) => ({ id: `t${i + 1}`, encryptionKey: boxPublicKeyHex(k.publicKey).publicKey }));
  const preimage = crypto.getRandomValues(new Uint8Array(32));
  const cond = preimageCondition(preimage);
  const built = await buildSwitch({
    switchId, network: 'testnet', owner: OWNER, node: { base: 'https://node.example/agents', releaseKey: release.publicKey },
    checkInDays: 30, graceDays: 7, warnDays: 5, threshold: o.threshold ?? 2, trustees, ownerNotify: ['https://ntfy.sh/owner-topic'],
    pin: '4821', duressPin: o.duress ? '9911' : undefined, duress: o.duress,
    content: { name: 'letter.txt', type: 'text/plain', bytes: new TextEncoder().encode('Passwords are in the blue binder.') },
    escrows: [{ sequence: 77, destination: 'rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh', amountDrops: '5000000', condition: cond.condition, preimage }],
    now: '2026-12-05T00:00:00Z',
  });
  return { switchId, release, t, built, cond };
}
const row = (memo: string, at: number, i: number, account = OWNER) => ({ hash: `H${i}`, ledger_index: 1000 + i, validated: true, close_time_iso: new Date(at).toISOString(), meta: { TransactionResult: 'tesSUCCESS' }, tx_json: memoTransaction(account, memo) });

describe('16.7.0 dead-man switch: ledger check-ins, node release, trustee recovery', () => {
  it('policy: valid as built; the node refuses a wrong release key or a cycle longer than the paid time', async () => {
    const { built, release } = await setup();
    expect(policyProblem(built.policy, { network: 'testnet', releaseKey: release.publicKey, periods: 2 })).toBeNull();
    expect(policyProblem(built.policy, { network: 'mainnet' })).toMatch(/watches mainnet/);
    expect(policyProblem(built.policy, { network: 'testnet', releaseKey: 'ab'.repeat(65) })).toMatch(/release key/);
    expect(policyProblem({ ...built.policy, checkInDays: 90 }, { network: 'testnet', periods: 1 })).toMatch(/fit in the paid time/);
    expect(JSON.stringify(built.policy)).not.toContain('blue binder'); // content only as ciphertext
  });

  it('check-ins come from the owner\'s ledger transactions; a wrong PIN or another account does not count', async () => {
    const { switchId, built, release } = await setup();
    const v = await openVerifiers(built.policy, release.privateKey);
    const k = await pinKey('4821', switchId); const wrong = await pinKey('0000', switchId);
    const t0 = Date.parse('2026-12-05T00:00:00Z');
    const rows = [
      row(await memoFor('ck', switchId, { pinKeyHex: k }), t0 - DAY, 0),          // before arming: ignored
      row(await memoFor('arm', switchId, { policyHash: built.policyHash }), t0, 1),
      row(await memoFor('ck', switchId, { pinKeyHex: k }), t0 + 20 * DAY, 2),
      row(await memoFor('ck', switchId, { pinKeyHex: wrong }), t0 + 40 * DAY, 3),  // stolen seed, no PIN
      row(await memoFor('ck', switchId, { pinKeyHex: k }), t0 + 45 * DAY, 4, 'rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh'), // another account
    ];
    const ev = eventsOf(memosFromAccountTx(rows, OWNER), switchId, built.policyHash, v);
    expect(ev.map((e) => e.kind)).toEqual(['armed', 'checked-in', 'unrecognised']);
    const paidUntil = t0 + 60 * DAY;
    const at = (d: number) => deadmanStatus(built.policy, ev, { now: t0 + d * DAY, paidUntil });
    expect(at(30).state).toBe('armed');               // deadline moved to day 50 by the day-20 check-in
    expect(at(46).state).toBe('warning');
    expect(at(52).state).toBe('grace');
    expect(at(57)).toMatchObject({ state: 'triggered', triggeredBy: 'deadline', covered: true });
    expect(at(57).unrecognised).toHaveLength(1);
  });

  it('a duress check-in keeps the switch alive in public and alerts; with alert-and-release it triggers', async () => {
    for (const mode of ['alert', 'alert-and-release'] as const) {
      const { switchId, built, release } = await setup({ duress: mode });
      const v = await openVerifiers(built.policy, release.privateKey);
      const t0 = Date.parse('2026-12-05T00:00:00Z');
      const rows = [row(await memoFor('arm', switchId, { policyHash: built.policyHash }), t0, 1), row(await memoFor('ck', switchId, { pinKeyHex: await pinKey('9911', switchId) }), t0 + 10 * DAY, 2)];
      const st = deadmanStatus(built.policy, eventsOf(memosFromAccountTx(rows, OWNER), switchId, built.policyHash, v), { now: t0 + 11 * DAY, paidUntil: t0 + 90 * DAY });
      expect(st.duress).toHaveLength(1);
      expect(st.state).toBe(mode === 'alert' ? 'armed' : 'triggered');
    }
  });

  it('cancel with the PIN ends it; a duress cancel looks cancelled but keeps watching', async () => {
    const { switchId, built, release } = await setup({ duress: 'alert' });
    const v = await openVerifiers(built.policy, release.privateKey);
    const t0 = Date.parse('2026-12-05T00:00:00Z');
    const arm = row(await memoFor('arm', switchId, { policyHash: built.policyHash }), t0, 1);
    const real = eventsOf(memosFromAccountTx([arm, row(await memoFor('off', switchId, { pinKeyHex: await pinKey('4821', switchId) }), t0 + DAY, 2)], OWNER), switchId, built.policyHash, v);
    expect(deadmanStatus(built.policy, real, { now: t0 + 60 * DAY, paidUntil: t0 + 90 * DAY }).state).toBe('cancelled');
    const forced = eventsOf(memosFromAccountTx([arm, row(await memoFor('off', switchId, { pinKeyHex: await pinKey('9911', switchId) }), t0 + DAY, 2)], OWNER), switchId, built.policyHash, v);
    expect(deadmanStatus(built.policy, forced, { now: t0 + 20 * DAY, paidUntil: t0 + 90 * DAY })).toMatchObject({ publicState: 'cancelled', state: 'armed' });
    // Once due (day 37: a duress cancel is not a check-in), the release is public, and so is the state.
    expect(deadmanStatus(built.policy, forced, { now: t0 + 40 * DAY, paidUntil: t0 + 90 * DAY })).toMatchObject({ publicState: 'triggered', state: 'triggered' });
  });

  it('lapse: a trigger due inside paid time + grace releases; after it the switch lapses instead', async () => {
    const { built } = await setup();
    const t0 = Date.parse('2026-12-05T00:00:00Z');
    const ev: DeadmanEvent[] = [{ kind: 'armed', at: t0, hash: 'A', ledgerIndex: 1 }, { kind: 'checked-in', at: t0 + 25 * DAY, hash: 'B', ledgerIndex: 2 }, { kind: 'checked-in', at: t0 + 50 * DAY, hash: 'C', ledgerIndex: 3 }];
    expect(deadmanStatus(built.policy, ev, { now: t0 + 100 * DAY, paidUntil: t0 + 60 * DAY })).toMatchObject({ state: 'triggered', covered: true }); // due day 87 ≤ 60 + 30
    expect(deadmanStatus(built.policy, ev, { now: t0 + 100 * DAY, paidUntil: t0 + 40 * DAY })).toMatchObject({ state: 'lapsed', covered: false }); // due day 87 > 70
    expect(LAPSE_GRACE_DAYS).toBe(30);
  });

  it('release: the node strips only the outer layer; two trustees recover the content; escrow finishes with the fulfillment', async () => {
    const { built, release, t, cond } = await setup();
    const r = await releaseOf(built.policy, release.privateKey);
    expect(JSON.stringify(r)).not.toContain('blue binder');
    await expect(openShare(r, 't1', t[1].privateKey)).rejects.toThrow(); // trustee 2's key cannot open trustee 1's share
    const s1 = await openShare(r, 't1', t[0].privateKey);
    const s3 = await openShare(r, 't3', t[2].privateKey);
    await expect(recoverContent(r, [s1], built.ciphertext!)).rejects.toThrow(/1 of the 2/);
    const passed = await openSharedShare(await sealShareFor(s3, (await import('../lib/crypto/sealedBox')).boxPublicKeyHex(t[0].publicKey).publicKey), t[0].privateKey);
    const got = await recoverContent(r, [s1, passed], built.ciphertext!);
    expect(new TextDecoder().decode(got.bytes)).toBe('Passwords are in the blue binder.');
    expect(got.name).toBe('letter.txt');
    const tampered = built.ciphertext!.slice(); tampered[10] ^= 1;
    await expect(recoverContent(r, [s1, s3], tampered)).rejects.toThrow(/SHA-256/);
    expect(r.escrows[0].fulfillment).toBe(cond.fulfillment);
    expect(escrowFinishTransaction('rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh', r.escrows[0])).toMatchObject({ TransactionType: 'EscrowFinish', Owner: OWNER, OfferSequence: 77, Condition: cond.condition });
    // The release key is derived: the same switch always gets the same key, another switch another.
    expect((await releaseKeyFor(SECRET, 'testnet', built.policy.switchId)).publicKey).toBe(release.publicKey);
    expect((await releaseKeyFor(SECRET, 'mainnet', built.policy.switchId)).publicKey).not.toBe(release.publicKey);
  });

  it('memo transaction is an AccountSet with the deadman memo type', async () => {
    const tx = memoTransaction(OWNER, 'arm1 0123456789abcdef ' + 'a'.repeat(64));
    expect(tx).toMatchObject({ TransactionType: 'AccountSet', Account: OWNER });
    expect((tx.Memos as Array<{ Memo: { MemoType: string } }>)[0].Memo.MemoType).toBe(hex('cappz/deadman'));
  });
});

describe('16.7.0 inheritance: account handover on a Ticket, heir codes, quantum-safe keys only', () => {
  const HEIR = 'rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh';
  const signHandover = (w: Wallet, ticket: number, extra: Record<string, unknown> = {}) => w.sign({ ...handoverTransaction(w.classicAddress, HEIR, ticket), ...extra } as never).tx_blob;

  it('a handover is SetRegularKey(heir) on a Ticket, signed, with no expiry; anything else is refused', async () => {
    const w = Wallet.generate();
    const blob = signHandover(w, 41);
    expect(handoverBlobProblem(blob, { account: w.classicAddress, heir: HEIR, ticketSequence: 41 })).toBeNull();
    expect(handoverBlobProblem(blob, { account: w.classicAddress, heir: OWNER, ticketSequence: 41 })).toMatch(/SetRegularKey/);
    expect(handoverBlobProblem(signHandover(w, 41, { LastLedgerSequence: 99 }), { account: w.classicAddress, heir: HEIR, ticketSequence: 41 })).toMatch(/LastLedgerSequence/);
    expect(burnTicketTransaction(w.classicAddress, 41)).toMatchObject({ TransactionType: 'AccountSet', TicketSequence: 41, Sequence: 0 });
    // Health: ticket gone, master disabled, or a regular key that changed all break it.
    expect(handoverHealth(blob, { Flags: 0 }, [41])).toBeNull();
    expect(handoverHealth(blob, { Flags: 0 }, [40])).toMatch(/Ticket 41 .* is gone/);
    expect(handoverHealth(blob, { Flags: 0x00100000 }, [41])).toMatch(/master key, which is now disabled/);
    expect(handoverHealth(blob, null, [41])).toMatch(/no longer exists/);
  });

  it('the node releases the signed handover; the policy carries only a sealed copy and its hash', async () => {
    const w = Wallet.generate();
    const switchId = newSwitchId(); const release = await releaseKeyFor(SECRET, 'testnet', switchId);
    const heirCode = newInheritanceCode();
    expect(heirCode).toMatch(/^([0-9A-HJKMNP-TV-Z]{4}-){7}[0-9A-HJKMNP-TV-Z]{4}$/);
    const heirKey = await heirKeyFromCode(heirCode, switchId, 'ana');
    expect(isHybridKeyHex(heirKey.publicKey)).toBe(true);
    const blob = signHandover(w, 7);
    const built = await buildSwitch({
      switchId, network: 'testnet', owner: w.classicAddress, node: { base: 'https://n.example/agents', releaseKey: release.publicKey },
      checkInDays: 30, graceDays: 14, warnDays: 7, threshold: 1, trustees: [{ id: 'ana', encryptionKey: heirKey.publicKey }], ownerNotify: [], pin: '4821',
      content: { name: 'seeds.txt', bytes: new TextEncoder().encode('ledger nano: abandon ability able …') },
      handovers: [{ account: w.classicAddress, heir: HEIR, ticketSequence: 7, blobHex: blob }],
      emails: { owner: ['me@example.com'], trustees: { ana: ['ana@example.com'] } },
    });
    expect(policyProblem(built.policy, { network: 'testnet', releaseKey: release.publicKey, periods: 2 })).toBeNull();
    const pub = JSON.stringify(built.policy);
    expect(pub).not.toContain(blob); expect(pub).not.toContain('ana@example.com'); expect(pub).not.toContain('abandon');
    expect(await openContacts(built.policy, release.privateKey)).toEqual({ owner: ['me@example.com'], trustees: { ana: ['ana@example.com'] } });
    const r = await releaseOf(built.policy, release.privateKey);
    expect(r.handovers![0]).toMatchObject({ account: w.classicAddress, heir: HEIR, ticketSequence: 7, blob: blob.toUpperCase() });
    // The heir opens their share with the code alone (no wallet needed), then the file.
    const again = await heirKeyFromCode(heirCode.toLowerCase().replace(/-/g, ' '), switchId, 'ana');
    const got = await recoverContent(r, [await openShare(r, 'ana', again.privateKey)], built.ciphertext!);
    expect(new TextDecoder().decode(got.bytes)).toMatch(/^ledger nano/);
    await expect(heirKeyFromCode('short', switchId, 'ana')).rejects.toThrow(/32 letters/);
  });

  it('quantum-safe only: a P-256-only trustee or co-trustee key is refused', async () => {
    const classic = await generateBoxKeyPair({ classic: true });
    const { switchId, release } = await setup();
    await expect(buildSwitch({ switchId, network: 'testnet', owner: OWNER, node: { base: 'https://n.example', releaseKey: release.publicKey }, checkInDays: 30, graceDays: 7, warnDays: 5, threshold: 1,
      trustees: [{ id: 'old', encryptionKey: boxPublicKeyHex(classic.publicKey).publicKey }], ownerNotify: [], pin: '4821' })).rejects.toThrow(/quantum-safe/);
    const { built, t } = await setup();
    const r = await releaseOf(built.policy, release.privateKey).catch(() => null);
    expect(r).toBeNull(); // another switch's key cannot open it
    const own = await releaseOf(built.policy, (await releaseKeyFor(SECRET, 'testnet', built.policy.switchId)).privateKey);
    const s1 = await openShare(own, 't1', t[0].privateKey);
    expect(() => sealShareFor(s1, boxPublicKeyHex(classic.publicKey).publicKey)).toThrow(/quantum-safe/);
  });
});

describe('16.8.0 paying for a switch: a year in advance, a month at a time, or a lifetime', () => {
  const prices = { year: 1, month: 0.25 };
  it('prices and paid days per plan; the older periods input means months', () => {
    expect(deadmanPaymentOf({})).toEqual({ plan: 'month', count: 1 });
    expect(deadmanPaymentOf({ periods: 3 })).toEqual({ plan: 'month', count: 3 });
    expect(deadmanPaymentOf({ plan: 'year' })).toEqual({ plan: 'year', count: 1 });
    expect(deadmanPriceOf(prices, { plan: 'year', count: 1 })).toBe(1);
    expect(deadmanPriceOf(prices, { plan: 'year', count: LIFETIME_YEARS })).toBe(100);
    expect(deadmanPriceOf(prices, { plan: 'month', count: 12 })).toBe(3);
    expect(paidDaysOf({ plan: 'year', count: 2 })).toBe(730);
    expect(paidDaysOf({ plan: 'month', count: 1 })).toBe(30);
  });
  it('refuses counts beyond each plan and unknown plans', () => {
    expect(deadmanPaymentProblem({ plan: 'year', count: 100 })).toBeNull();
    expect(deadmanPaymentProblem({ plan: 'year', count: 101 })).toMatch(/1 to 100/);
    expect(deadmanPaymentProblem({ plan: 'month', count: 13 })).toMatch(/1 to 12/);
    expect(deadmanPaymentProblem({ plan: 'week' })).toMatch(/month.*year/);
    expect(deadmanPaymentProblem({ plan: 'year', periods: 2 })).toMatch(/not both/);
    expect(deadmanPaymentProblem({ periods: 0 })).toMatch(/periods/);
  });
});
