// @vitest-environment node
/**
 * Opt-in live check of token escrow on the real XRPL TESTNET (test money only; never mainnet). Skipped unless
 * CAPPZ_LIVE_TESTNET=1:
 *
 *   CAPPZ_LIVE_TESTNET=1 npx vitest run src/test/token-escrow.testnet.live.test.ts
 *
 * A throwaway issuer turns trust-line locking on with the exact AccountSet tools/allow-token-escrow.ts prints; the
 * buyer, seller and a fee collector set trust lines; the issuer pays the buyer. With the testnet CAPPZ issuer
 * overridden to the throwaway (an admin override, in this process only), a CAPPZ deal forms on the issuer facts read
 * from the ledger, each EscrowCreate leg is approved for its exact bytes (a substitution is refused), submitted,
 * recorded from the validated ledger, then finished after acceptance and recorded as released.
 */
import { describe, expect, it } from 'vitest';
import { Client, Wallet } from 'xrpl';
import { DemoRunner } from '../lib/marketplace/demo';
import * as M from '../lib/marketplace/model';
import { buildFeeSchedule, NO_FEES } from '../lib/marketplace/fees';
import { contractRail, newEscrowSecret, prepareEscrowFinish, prepareStageEscrows, settlementPolicyFor } from '../lib/marketplace/settlement';
import { evaluateSigningIntent } from '../lib/marketplace/signingApproval';
import { liveSigningDeps, seedSigner, signAndSubmit, signAndSubmitAll } from '../lib/marketplace/ledgerSigning';
import { applyNetworkAddressOverrides, CAPPZ_CURRENCY_HEX } from '../lib/network/networkConfig';
import { XRPL_ENDPOINTS, type LedgerTx } from '../lib/xrpl/ledgerCheck';
import { prepareAllowTrustLineLocking, readTokenEscrowBasis } from '../lib/marketplace/tokenEscrow';

const NET = 'testnet' as const;
const LIVE = process.env.CAPPZ_LIVE_TESTNET === '1';

describe.skipIf(!LIVE)('token escrow on XRPL testnet (live, opt-in)', () => {
  it('issuer allows locking → trust lines → escrow per leg (approved) → finish → recorded', async () => {
    const hashes: Record<string, string | string[]> = {};
    const client = new Client(XRPL_ENDPOINTS[NET]); await client.connect();
    try {
      const [issuer, buyer, seller, collector] = [(await client.fundWallet()).wallet, (await client.fundWallet()).wallet, (await client.fundWallet()).wallet, (await client.fundWallet()).wallet];
      const submit = async (w: Wallet, tx: Record<string, unknown>, label: string) => {
        const lt = await signAndSubmit(seedSigner(w.seed!), { ...tx, Account: w.classicAddress }, NET);
        expect(lt.result, label).toBe('tesSUCCESS');
        hashes[label] = lt.hash; return lt;
      };
      await submit(issuer, prepareAllowTrustLineLocking(issuer.classicAddress), 'issuer AccountSet asfAllowTrustLineLocking');
      for (const [w, label] of [[buyer, 'buyer'], [seller, 'seller'], [collector, 'collector']] as const) await submit(w, { TransactionType: 'TrustSet', LimitAmount: { currency: CAPPZ_CURRENCY_HEX, issuer: issuer.classicAddress, value: '1000000' } }, `${label} trust line`);
      await submit(issuer, { TransactionType: 'Payment', Destination: buyer.classicAddress, Amount: { currency: CAPPZ_CURRENCY_HEX, issuer: issuer.classicAddress, value: '100' } }, 'issuer pays buyer 100 CAPPZ');

      applyNetworkAddressOverrides({ testnet: { issuer: { address: issuer.classicAddress } } });
      const read = await readTokenEscrowBasis(NET, 'CAPPZ');
      expect(read.state).toBe('escrowable');
      if (read.state !== 'escrowable') return;

      const r = new DemoRunner(new Date(Date.now() - 60 * 60_000).toISOString());
      r.apply(await buildFeeSchedule('op', r.as('op', 1).at, { marketplace: { percent: { enabled: true, bps: 100 }, flat: { enabled: false, amounts: {} }, perRecord: { enabled: false, amounts: {} } }, securities: NO_FEES, recipients: [{ account: collector.classicAddress, label: 'Collector', bps: 10_000 }], collector: { account: collector.classicAddress, label: 'Collector' }, note: 'live: 1%' }));
      const profile = (partyId: string, xrplAccount: string) => ({ partyId, kind: 'organization' as const, name: partyId, roles: ['buyer', 'seller'] as const, region: 'TX', about: 'live', capabilities: { categories: ['agents'], canPlantNew: false }, xrplAccount });
      r.apply(await M.buildProfile(r.state, r.as('p-b', 1), profile('p-b', buyer.classicAddress) as never));
      r.apply(await M.buildProfile(r.state, r.as('p-s', 1), profile('p-s', seller.classicAddress) as never));
      r.apply(await M.buildListing(r.state, { ...r.as('p-s', 1), network: NET }, { listingId: 'l-live', sellerId: 'p-s', categoryId: 'agents', kind: 'service', title: 'Live token escrow', description: 'live', unit: 'job', pricePerUnit: { amount: 10, currency: 'CAPPZ' }, quantity: 1, region: 'TX', delivery: 'online', leadDays: 1, attributes: {}, milestones: [{ label: 'Done', share: 1, dueInDays: 7, evidence: 'hash', delivery: true }] }));
      const o = await M.buildOrder(r.state, { ...r.as('p-b', 1), network: NET, tokenEscrow: read.basis }, 'l-live', 1); r.apply(o.txs);
      let c = r.state.contracts.find((x) => x.contractId === o.contractId)!;
      expect(contractRail(c)).toBe('ledger-escrow');

      const secret = newEscrowSecret();
      const legs = await prepareStageEscrows(c, 0, buyer.classicAddress, seller.classicAddress, secret);
      const approve = (milestone: number) => ({ ...liveSigningDeps, approve: async (prepared: Record<string, unknown>) => {
        const now = new Date().toISOString();
        if (prepared.TransactionType === 'EscrowCreate') {
          const bad = await evaluateSigningIntent(r.state, { network: NET, contractId: c.contractId, milestone, tx: { ...prepared, Destination: buyer.classicAddress } }, now);
          expect(bad.approved).toBe(false);
        }
        const d = await evaluateSigningIntent(r.state, { network: NET, contractId: c.contractId, milestone, tx: prepared }, now);
        if (!d.approved) throw new Error(d.reasons.map((x) => x.message).join(' '));
      } });
      const created: LedgerTx[] = await signAndSubmitAll(seedSigner(buyer.seed!), legs.map((l) => l.tx), NET, undefined, approve(0));
      hashes['EscrowCreate legs'] = created.map((x) => x.hash);
      expect(created.every((x) => x.result === 'tesSUCCESS')).toBe(true);
      r.apply(await M.buildFundOnLedger(r.state, r.as('p-b', 1), c.contractId, settlementPolicyFor(NET), created.map((lt) => ({ milestone: 0, lt, condition: legs[0].condition }))));
      r.apply(await M.buildEvidence(r.state, r.as('p-s', 1), c.contractId, 0, { kind: 'document', hash: 'ab'.repeat(32), note: 'live' }));
      r.apply(await M.buildAffirm(r.state, r.as('p-b', 1), c.contractId, 0));
      c = r.state.contracts.find((x) => x.contractId === o.contractId)!;
      const e = c.ledgerEscrows[0];
      const finishes = [e.sequence, ...e.feeEscrows.map((f) => f.sequence)].map((q) => prepareEscrowFinish(buyer.classicAddress, buyer.classicAddress, q, e.condition, secret));
      const finished = await signAndSubmitAll(seedSigner(buyer.seed!), finishes, NET, undefined, approve(0));
      hashes['EscrowFinish legs'] = finished.map((x) => x.hash);
      r.apply(await M.buildSettleOnLedger(r.state, r.as('p-b', 1), c.contractId, 0, finished[0], settlementPolicyFor(NET), finished.slice(1)));
      c = r.state.contracts.find((x) => x.contractId === o.contractId)!;
      expect(c.state).toBe('completed');
      const bal = async (acct: string) => Number((await client.request({ command: 'account_lines', account: acct, peer: issuer.classicAddress, ledger_index: 'validated' })).result.lines.find((l) => l.currency === CAPPZ_CURRENCY_HEX)?.balance ?? 0);
      expect(await bal(seller.classicAddress)).toBe(9.9);
      expect(await bal(collector.classicAddress)).toBe(0.1);
      expect(await bal(buyer.classicAddress)).toBe(90);
      console.log('token escrow live testnet hashes', JSON.stringify({ issuer: issuer.classicAddress, contract: c.contractId, ...hashes }, null, 2));
    } finally {
      applyNetworkAddressOverrides({});
      await client.disconnect().catch(() => {});
    }
  }, 300_000);
});
