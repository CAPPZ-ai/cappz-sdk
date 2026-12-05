// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { DEMO_YOU, seedDemoMarket, type DemoRunner } from '../lib/marketplace/demo';
import * as M from '../lib/marketplace/model';
import { buildFeeSchedule, NO_FEES } from '../lib/marketplace/fees';
import { normalizeTx, type LedgerTx } from '../lib/xrpl/ledgerCheck';
import { contractRail, escrowAmount, prepareEscrowCancel, prepareEscrowFinish, prepareStageEscrows, prepareStagePayments, settlementPolicyFor } from '../lib/marketplace/settlement';
import { evaluateSigningIntent, type SigningIntent } from '../lib/marketplace/signingApproval';
import { judgeAsset, type AssetFacts } from '../lib/marketplace/counterpartyCheck';
import { applyNetworkAddressOverrides } from '../lib/network/networkConfig';
import { resolveMarket } from '../lib/marketplace/replay';
import {
  ASF_ALLOW_TRUST_LINE_LOCKING, LSF_ALLOW_TRUST_LINE_LOCKING, PARITY_TRANSFER_RATE, TOKEN_ESCROW_FLAG_REVERSIBILITY,
  prepareAllowTrustLineLocking, readTokenEscrowBasis, tokenEscrowFromAccountRoot, type TokenEscrowBasis,
} from '../lib/marketplace/tokenEscrow';

const START = '2026-11-01T12:00:00.000Z';
const BUYER = 'rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe', SELLER = 'rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh', ARC = 'rGWrZyQqhTp9Xu7G5Pkayo7bXjH4k4QYpf';
const CAPPZ_ISSUER = 'rUGJER9ryngy6i12ZW57zjRiBZQ9Cx8ecD'; // testnet, networkConfig
const CAPPZ_HEX = '434150505A000000000000000000000000000000';
const OTHER = 'rN7n7otQDd6FczFgLdlqtyMVrn3WkRxBPq';

const basis = (over: Partial<TokenEscrowBasis> = {}): TokenEscrowBasis => ({ network: 'testnet', code: 'CAPPZ', currencyHex: CAPPZ_HEX, issuer: CAPPZ_ISSUER, allowTrustLineLocking: true, transferRate: PARITY_TRANSFER_RATE, requireAuth: false, ledgerIndex: 1234, readAt: START, ...over });
const autofill = (tx: Record<string, unknown>, over: Record<string, unknown> = {}) => ({ ...tx, Fee: '12', Sequence: 42, LastLedgerSequence: 1000, ...over });
let n = 0;
const createdLt = (tx: Record<string, unknown>, seq: number, meta: Record<string, unknown> = {}): LedgerTx =>
  normalizeTx({ hash: (++n).toString(16).toUpperCase().padStart(64, 'B'), validated: true, ledger_index: 100, close_time_iso: START, tx_json: { ...tx, Sequence: seq }, meta: { TransactionResult: 'tesSUCCESS', ...meta } }, 'testnet', START);
const settleLt = (type: 'EscrowFinish' | 'EscrowCancel', seq: number): LedgerTx =>
  normalizeTx({ hash: (++n).toString(16).toUpperCase().padStart(64, 'C'), validated: true, ledger_index: 101, tx_json: { TransactionType: type, Account: BUYER, Owner: BUYER, OfferSequence: seq }, meta: { TransactionResult: 'tesSUCCESS' } }, 'testnet', START);

async function market(withFees: boolean): Promise<DemoRunner> {
  const r = await seedDemoMarket(START);
  r.apply(await buildFeeSchedule('op', r.as('op', 1).at, withFees
    ? { marketplace: { percent: { enabled: true, bps: 100 }, flat: { enabled: false, amounts: {} }, perRecord: { enabled: false, amounts: {} } }, securities: NO_FEES, recipients: [{ account: ARC, label: 'Revenue', bps: 10_000 }], collector: { account: ARC, label: 'ARC' }, note: '1%' }
    : { marketplace: NO_FEES, securities: NO_FEES, recipients: [], note: 'fees off' }));
  for (const [id, acct] of [[DEMO_YOU, BUYER], ['north-star-grain', SELLER]] as const) { const p = r.state.parties.get(id)!; r.apply(await M.buildProfile(r.state, r.as(id, 1), { ...p, xrplAccount: acct })); }
  r.apply(await M.buildListing(r.state, { ...r.as('north-star-grain'), network: 'testnet' }, { listingId: 'l-cappz', sellerId: 'north-star-grain', categoryId: 'crops/grains', kind: 'sale', title: 'Wheat for CAPPZ', description: 'x', unit: 'bu', pricePerUnit: { amount: 4, currency: 'CAPPZ' }, quantity: 100, region: 'MN', delivery: 'ship', leadDays: 7, attributes: {}, milestones: [{ label: 'Half shipped', share: 0.5, dueInDays: 7, evidence: 'bill of lading', delivery: false }, { label: 'Delivered', share: 0.5, dueInDays: 14, evidence: 'receipt', delivery: true }] }));
  return r;
}
async function deal(facts?: TokenEscrowBasis, withFees = true) {
  const r = await market(withFees);
  const o = await M.buildOrder(r.state, { ...r.as(DEMO_YOU), network: 'testnet', ...(facts ? { tokenEscrow: facts } : {}) }, 'l-cappz', 25); r.apply(o.txs);
  return { r, contractId: o.contractId, c: () => r.state.contracts.find((x) => x.contractId === o.contractId)! };
}

describe('issuer facts: when an issued token can be escrowed', () => {
  it('reads lsfAllowTrustLineLocking and the transfer rate; anything else stays stage by stage', async () => {
    expect(LSF_ALLOW_TRUST_LINE_LOCKING).toBe(0x40000000); expect(ASF_ALLOW_TRUST_LINE_LOCKING).toBe(17);
    expect(tokenEscrowFromAccountRoot('CAPPZ', 'testnet', { Account: CAPPZ_ISSUER, Flags: 0 }, 9, START).state).toBe('staged');
    const ok = tokenEscrowFromAccountRoot('CAPPZ', 'testnet', { Account: CAPPZ_ISSUER, Flags: LSF_ALLOW_TRUST_LINE_LOCKING }, 9, START);
    expect(ok).toEqual({ state: 'escrowable', basis: basis({ ledgerIndex: 9 }) });
    expect(tokenEscrowFromAccountRoot('CAPPZ', 'testnet', { Account: CAPPZ_ISSUER, Flags: LSF_ALLOW_TRUST_LINE_LOCKING, TransferRate: PARITY_TRANSFER_RATE }, 9, START).state).toBe('escrowable');
    const fee = tokenEscrowFromAccountRoot('CAPPZ', 'testnet', { Account: CAPPZ_ISSUER, Flags: LSF_ALLOW_TRUST_LINE_LOCKING, TransferRate: 1_002_000_000 }, 9, START);
    expect(fee.state === 'staged' && fee.reason).toMatch(/transfer fee \(0\.2000%\)/);
    expect(tokenEscrowFromAccountRoot('CAPPZ', 'testnet', { Account: CAPPZ_ISSUER, Flags: LSF_ALLOW_TRUST_LINE_LOCKING | 0x00400000 }, 9, START).state).toBe('staged');
    expect(tokenEscrowFromAccountRoot('CAPPZ', 'testnet', { Account: OTHER, Flags: LSF_ALLOW_TRUST_LINE_LOCKING }, 9, START).state).toBe('unknown');
    // A failed read is unknown (never escrowable); XRP reads nothing.
    const failing = (async () => { throw new Error('offline'); }) as unknown as typeof fetch;
    expect((await readTokenEscrowBasis('testnet', 'CAPPZ', START, failing)).state).toBe('unknown');
    expect((await readTokenEscrowBasis('testnet', 'XRP', START, failing)).state).toBe('staged');
    const answering = (async () => new Response(JSON.stringify({ result: { status: 'success', ledger_index: 77, account_data: { Account: CAPPZ_ISSUER, Flags: LSF_ALLOW_TRUST_LINE_LOCKING } } }))) as unknown as typeof fetch;
    expect(await readTokenEscrowBasis('testnet', 'CAPPZ', START, answering)).toEqual({ state: 'escrowable', basis: basis({ ledgerIndex: 77 }) });
  });

  it('the owner\'s AccountSet is unsigned, sets (or clears) flag 17, and the reversibility is stated', () => {
    expect(prepareAllowTrustLineLocking(CAPPZ_ISSUER)).toEqual({ TransactionType: 'AccountSet', Account: CAPPZ_ISSUER, SetFlag: 17 });
    expect(prepareAllowTrustLineLocking(CAPPZ_ISSUER, true)).toEqual({ TransactionType: 'AccountSet', Account: CAPPZ_ISSUER, ClearFlag: 17 });
    expect(TOKEN_ESCROW_FLAG_REVERSIBILITY).toMatch(/^REVERSIBLE\./);
  });

  it('the counterparty check says escrowable only when it is, and why a transfer fee keeps deals staged', () => {
    const facts = (allow: boolean, transferRate?: number): AssetFacts => ({ code: 'CAPPZ', label: 'CAPPZ', availability: 'available', issuer: CAPPZ_ISSUER, issuerFlags: { globalFreeze: false, requireAuth: false, allowTrustLineLocking: allow, ...(transferRate ? { transferRate } : {}) }, recipient: null, payer: null, escrowable: allow });
    expect(judgeAsset(facts(false, PARITY_TRANSFER_RATE), 1).map((x) => x.code)).toContain('asset-staged');
    const on = judgeAsset(facts(true, PARITY_TRANSFER_RATE), 1).find((x) => x.code === 'asset-escrowable')!;
    expect(on.text).toMatch(/a deal formed in it now escrows each stage/);
    expect(judgeAsset(facts(true, 1_005_000_000), 1).find((x) => x.code === 'asset-escrowable')!.text).toMatch(/paid stage by stage/);
  });
});

describe('formation freezes the rail; old deals replay as before', () => {
  it('without issuer facts a CAPPZ deal is paid stage by stage (unchanged); with them it escrows on the ledger', async () => {
    const staged = await deal();
    expect(contractRail(staged.c())).toBe('ledger-staged'); expect(staged.c().tokenEscrow).toBeUndefined();
    const esc = await deal(basis());
    expect(esc.c().rail).toBe('ledger-escrow'); expect(esc.c().tokenEscrow).toEqual(basis());
    expect(esc.c().state).toBe('awaiting-funding');
    expect(esc.c().nextAction.action).toMatch(/^Fund the next stage/);
    // XRP deals ignore token facts; facts for another issuer, network or a transfer fee are refused.
    const r = await market(false);
    await expect(M.buildOrder(r.state, { ...r.as(DEMO_YOU), network: 'testnet', tokenEscrow: basis({ issuer: OTHER }) }, 'l-cappz', 1)).rejects.toThrow(/not the configured CAPPZ issuer/);
    await expect(M.buildOrder(r.state, { ...r.as(DEMO_YOU), network: 'devnet', tokenEscrow: basis() }, 'l-cappz', 1)).rejects.toThrow(/read on testnet, not devnet/);
    await expect(M.buildOrder(r.state, { ...r.as(DEMO_YOU), network: 'testnet', tokenEscrow: basis({ transferRate: 1_001_000_000 }) }, 'l-cappz', 1)).rejects.toThrow(/transfer fee/);
    await expect(M.buildOrder(r.state, { ...r.as(DEMO_YOU), network: 'testnet', tokenEscrow: basis({ code: 'USD-tokenZ/1' }) }, 'l-cappz', 1)).rejects.toThrow(/for RLUSD, not CAPPZ/);
  });

  it('a pre-16.7 deal (rail recorded, or absent before 15.31) replays on ledger-staged; the frozen issuer outlives a config change', async () => {
    const { r, contractId } = await deal();
    const placed = r.txs.find((t) => t.eventType === 'OrderPlaced' && (t.payload as { contractId?: string }).contractId === contractId)!;
    const { rail: _rail, ...legacyTerms } = (placed.payload as unknown as { terms: Record<string, unknown> }).terms;
    const legacy = resolveMarket(r.txs.map((t) => (t === placed ? { ...t, payload: { ...t.payload, terms: legacyTerms } } : t)));
    expect(contractRail(legacy.contracts.find((x) => x.contractId === contractId)!)).toBe('ledger-staged');
    expect(resolveMarket(r.txs).contracts.find((x) => x.contractId === contractId)!.state).toBe(r.state.contracts.find((x) => x.contractId === contractId)!.state);

    const esc = await deal(basis());
    applyNetworkAddressOverrides({ testnet: { issuer: { address: SELLER } } });
    try {
      const again = resolveMarket(esc.r.txs).contracts.find((x) => x.contractId === esc.contractId)!;
      expect(contractRail(again)).toBe('ledger-escrow');
      expect(escrowAmount(again, 1_000_000n)).toEqual({ currency: CAPPZ_HEX, issuer: CAPPZ_ISSUER, value: '1' });
    } finally { applyNetworkAddressOverrides({}); }
  });

  it('a subcontract of a token-escrow deal inherits the rail and the frozen issuer facts', async () => {
    const { r, contractId } = await deal(basis(), false);
    const p = r.state.parties.get('blue-ridge-herbs')!; r.apply(await M.buildProfile(r.state, r.as('blue-ridge-herbs', 1), { ...p, xrplAccount: ARC }));
    const sub = await M.buildSubcontract(r.state, { ...r.as('north-star-grain'), network: 'testnet' }, contractId, { subcontractorId: 'blue-ridge-herbs', title: 'Haul', quantity: 1, pricePerUnit: { amount: 10, currency: 'CAPPZ' }, serves: 0 });
    r.apply(sub.txs);
    const child = r.state.contracts.find((x) => x.contractId === sub.contractId)!;
    expect(child.rail).toBe('ledger-escrow'); expect(child.tokenEscrow).toEqual(basis());
  });
});

describe('a CAPPZ deal escrowed per stage on the ledger', () => {
  it('prepares token EscrowCreates (seller net + fee leg), records them from the validated ledger, releases by EscrowFinish', async () => {
    const { r, contractId, c } = await deal(basis());
    const secret = 'AB'.repeat(32);
    const legs = await prepareStageEscrows(c(), 0, BUYER, SELLER, secret, START);
    expect(legs.map((l) => l.account)).toEqual([SELLER, ARC]);
    // 25 bu × 4 CAPPZ = 100; stage 1 = 50; 1% fee = 0.5.
    expect(legs.map((l) => l.tx.Amount)).toEqual([{ currency: CAPPZ_HEX, issuer: CAPPZ_ISSUER, value: '49.5' }, { currency: CAPPZ_HEX, issuer: CAPPZ_ISSUER, value: '0.5' }]);
    expect(legs[0].tx.CancelAfter).toBe(legs[1].tx.CancelAfter);
    expect(() => prepareStagePayments(c(), 0, BUYER, SELLER, 'testnet')).toThrow(/not stage-by-stage/);
    const policy = settlementPolicyFor('testnet');
    const lts = legs.map((l, i) => createdLt(l.tx, 50 + i));
    // Another issuer or a short amount is refused; a locked transfer fee is refused.
    const wrongIssuer = createdLt({ ...legs[0].tx, Amount: { currency: CAPPZ_HEX, issuer: OTHER, value: '49.5' } }, 60);
    await expect(M.buildFundOnLedger(r.state, r.as(DEMO_YOU), contractId, policy, [{ milestone: 0, lt: wrongIssuer, condition: legs[0].condition }, { milestone: 0, lt: lts[1], condition: legs[0].condition }])).rejects.toThrow(/no EscrowCreate for the Seller leg/);
    const feeLocked = createdLt(legs[0].tx, 61, { AffectedNodes: [{ CreatedNode: { LedgerEntryType: 'Escrow', NewFields: { TransferRate: 1_002_000_000 } } }] });
    await expect(M.buildFundOnLedger(r.state, r.as(DEMO_YOU), contractId, policy, [{ milestone: 0, lt: feeLocked, condition: legs[0].condition }, { milestone: 0, lt: lts[1], condition: legs[0].condition }])).rejects.toThrow(/transfer fee/);
    r.apply(await M.buildFundOnLedger(r.state, r.as(DEMO_YOU), contractId, policy, lts.map((lt) => ({ milestone: 0, lt, condition: legs[0].condition }))));
    expect(c().escrow.funded).toBe(50); expect(c().ledgerEscrows[0].feeEscrows.map((f) => f.sequence)).toEqual([51]);
    expect(c().because).toMatch(/Escrow funded 50 CAPPZ on the ledger/);
    await expect(M.buildRelease(r.state, r.as(DEMO_YOU), contractId, 0)).rejects.toThrow();

    r.apply(await M.buildEvidence(r.state, r.as('north-star-grain'), contractId, 0, { kind: 'document', hash: 'ab'.repeat(32), note: '' }));
    r.apply(await M.buildAffirm(r.state, r.as(DEMO_YOU), contractId, 0));
    const rel = await M.buildSettleOnLedger(r.state, r.as(DEMO_YOU), contractId, 0, settleLt('EscrowFinish', 50), policy, [settleLt('EscrowFinish', 51)]);
    expect(rel[0].payload).toEqual(expect.objectContaining({ netToSeller: 49.5, fee: 0.5, onLedger: true }));
    expect(rel[1].payload).toEqual(expect.objectContaining({ currency: 'CAPPZ', settlement: 'validated' }));
    r.apply(rel);
    expect(c().milestoneStates[0].state).toBe('released');
    expect(c().nextAction.action).toMatch(/^Fund the next stage: 50 CAPPZ/);
  });
});

describe('signing approval for token escrow', () => {
  it('approves the exact token EscrowCreate the deal allows and refuses every substitution', async () => {
    const { r, contractId, c } = await deal(basis());
    const [leg, fee] = await prepareStageEscrows(c(), 0, BUYER, SELLER, 'CD'.repeat(32), START);
    const now = r.as(DEMO_YOU, 1).at;
    const decide = (tx: Record<string, unknown>, intent: Partial<SigningIntent> = {}) => evaluateSigningIntent(r.state, { network: 'testnet', contractId, milestone: 0, tx, ...intent }, now);
    const codes = async (over: Record<string, unknown>) => { const d = await decide(autofill(leg.tx, over)); return d.approved ? [] : d.reasons.map((x) => x.code); };
    const ok = await decide(autofill(leg.tx));
    expect(ok.approved).toBe(true);
    if (ok.approved) expect(ok.approval).toEqual(expect.objectContaining({ action: 'fund', destination: SELLER, amountDrops: '49500000' }));
    expect((await decide(autofill(fee.tx))).approved).toBe(true);
    // Same value spelled differently is the same amount (the approval still covers only these exact bytes).
    expect(await codes({ Amount: { currency: CAPPZ_HEX.toLowerCase(), issuer: CAPPZ_ISSUER, value: '49.500000' } })).toEqual([]);
    expect(await codes({ Amount: { currency: '524C555344000000000000000000000000000000', issuer: CAPPZ_ISSUER, value: '49.5' } })).toContain('amount-not-token');
    expect(await codes({ Amount: { currency: CAPPZ_HEX, issuer: OTHER, value: '49.5' } })).toContain('amount-not-token');
    expect(await codes({ Amount: '49500000' })).toContain('amount-not-token');
    expect(await codes({ Amount: { currency: CAPPZ_HEX, issuer: CAPPZ_ISSUER, value: '49.6' } })).toContain('leg-mismatch');
    expect(await codes({ Destination: OTHER })).toContain('leg-mismatch');
    expect(await codes({ CancelAfter: (leg.tx.CancelAfter as number) + 60 * 86_400 })).toContain('hold-too-long');
    expect(await codes({ CancelAfter: undefined })).toContain('no-cancel-after');
    expect(await codes({ Condition: undefined })).toContain('no-condition');
    expect(await codes({ FinishAfter: 1 })).toContain('tx-extra-fields');
    expect(await codes({ Memos: [] })).toContain('memo');
    // A token-escrow deal is not paid by direct Payments.
    expect((await decide(autofill({ TransactionType: 'Payment', Account: BUYER, Destination: SELLER, Amount: leg.tx.Amount }))).approved).toBe(false);
  });

  it('a stage-by-stage token deal never gets a token EscrowCreate approved; release and refund of a token escrow are', async () => {
    const staged = await deal();
    const tokenEscrowTx = autofill({ TransactionType: 'EscrowCreate', Account: BUYER, Destination: SELLER, Amount: { currency: CAPPZ_HEX, issuer: CAPPZ_ISSUER, value: '49.5' }, Condition: 'A0258020' + 'EE'.repeat(32) + '810120', CancelAfter: 900_000_000 });
    const d = await evaluateSigningIntent(staged.r.state, { network: 'testnet', contractId: staged.contractId, milestone: 0, tx: tokenEscrowTx }, staged.r.as(DEMO_YOU, 1).at);
    expect(d.approved ? [] : d.reasons.map((x) => x.code)).toEqual(expect.arrayContaining(['not-xrp', 'not-escrowable']));

    const { r, contractId, c } = await deal(basis(), false);
    const secret = 'CD'.repeat(32);
    const [leg] = await prepareStageEscrows(c(), 0, BUYER, SELLER, secret, START);
    r.apply(await M.buildFundOnLedger(r.state, r.as(DEMO_YOU), contractId, settlementPolicyFor('testnet'), [{ milestone: 0, lt: createdLt(leg.tx, 70), condition: leg.condition }]));
    const now = r.as(DEMO_YOU, 1).at;
    const finish = autofill(prepareEscrowFinish(BUYER, BUYER, 70, leg.condition, secret), { Sequence: 71 });
    const ask = async (tx: Record<string, unknown>) => { const x = await evaluateSigningIntent(r.state, { network: 'testnet', contractId, milestone: 0, tx }, now); return x.approved ? [] : x.reasons.map((y) => y.code); };
    expect(await ask(finish)).toContain('not-accepted');
    r.apply(await M.buildEvidence(r.state, r.as('north-star-grain'), contractId, 0, { kind: 'document', hash: 'ab'.repeat(32), note: '' }));
    r.apply(await M.buildAffirm(r.state, r.as(DEMO_YOU), contractId, 0));
    expect(await ask(finish)).toEqual([]);
    expect(await ask({ ...finish, OfferSequence: 69 })).toContain('offer-sequence');
    expect(await ask(autofill(prepareEscrowCancel(BUYER, BUYER, 70), { Sequence: 72 }))).toEqual([]);
    expect(await ask(autofill(prepareEscrowCancel(BUYER, OTHER, 70)))).toContain('owner');
  });
});
