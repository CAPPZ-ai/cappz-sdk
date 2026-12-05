/** 16.7.0 — AppUpgradeOffered / Requested / Approved have emitters, and replay applies the rules. */
import { describe, expect, it } from 'vitest';
import { appUpgradeDecidedEvent, appUpgradeOfferedEvent, appUpgradeRequestedEvent, appUpgradeWithdrawnEvent, autoAcceptAllows, compareVersions, emitAppUpgradeEvent, replayAppUpgrades, type AppUpgradeOfferInput, type AutoAcceptPolicy } from '../a2aAppUpgrade';
import type { A2ASyncEvent } from '../a2aSyncEvents';

const H = 'ab'.repeat(32);
const input = (o: Partial<AppUpgradeOfferInput> = {}): AppUpgradeOfferInput => ({
  publisherWallet: 'pub', packageId: 'cappz-app', version: '16.7.0', manifestHash: H, artifactKind: 'code',
  fromVersions: { minimum: '16.0.0', maximum: '16.6.0' }, expiresAt: '2026-12-31T00:00:00Z', ...o,
});
const policy: AutoAcceptPolicy = { publishers: ['pub'], packageIds: ['cappz-app'], artifactKinds: ['code'], versions: { minimum: '16.0.0', maximum: '16.99.0' } };
const t = (d: number) => new Date(Date.parse('2026-12-04T00:00:00Z') + d * 60_000).toISOString();
const NOW = Date.parse('2026-12-05T00:00:00Z');

describe('app upgrade front lifecycle', () => {
  it('compares versions in both notations', () => {
    expect(compareVersions('16.6.0', 'v16-06-00')).toBe(0);
    expect(compareVersions('16.10.0', '16.9.9')).toBe(1);
  });

  it('offer → request to the approver → owner approval naming the manifest', async () => {
    const ledger: A2ASyncEvent[] = [];
    const sink = { append: async (e: A2ASyncEvent) => { ledger.push(e); } };
    const offer = await emitAppUpgradeEvent(sink, appUpgradeOfferedEvent(input(), t(0)));
    expect(offer).toMatchObject({ eventType: 'AppUpgradeOffered', address: 'pub/admin/in-queue', bpmnSteps: ['OfferAppUpgrade'] });
    const req = await emitAppUpgradeEvent(sink, appUpgradeRequestedEvent(offer, { recipientWallet: 'copy-w', installedVersion: '16.6.0', copyId: 'c1' }, t(1)));
    expect(req).toMatchObject({ eventType: 'AppUpgradeRequested', address: 'copy-w/admin/in-queue', correlationId: offer.correlationId });
    const ok = await emitAppUpgradeEvent(sink, appUpgradeDecidedEvent(req, offer, { decidedBy: 'copy-w', approve: true }, t(2)));
    expect(ok.data).toMatchObject({ manifestHash: H, basis: 'owner', requestTxId: req.txId });
    const [o] = replayAppUpgrades(ledger, NOW);
    expect(o.token).toBe('offered');
    expect(o.requests[0]).toMatchObject({ token: 'approved', basis: 'owner', copyId: 'c1' });
  });

  it('auto-accept only when the recorded policy covers the offer', () => {
    const offer = appUpgradeOfferedEvent(input(), t(0));
    const req = appUpgradeRequestedEvent(offer, { recipientWallet: 'copy-w', installedVersion: '16.5.0' }, t(1));
    const ev = appUpgradeDecidedEvent(req, offer, { decidedBy: 'copy-w', approve: true, policy: { txId: 'policy-tx', policy } }, t(2));
    expect(ev.data).toMatchObject({ basis: 'policy', policyTxId: 'policy-tx' });
    expect(autoAcceptAllows({ ...policy, publishers: ['someone-else'] }, input())).toBe(false);
    expect(() => appUpgradeDecidedEvent(req, offer, { decidedBy: 'copy-w', approve: true, policy: { txId: 'p', policy: { ...policy, artifactKinds: ['model'] } } })).toThrow(/owner must decide/);
  });

  it('refuses bad offers and decisions by anyone but the approver; rejection needs a reason', () => {
    expect(() => appUpgradeOfferedEvent(input({ manifestHash: 'x' }), t(0))).toThrow(/manifestHash/);
    expect(() => appUpgradeOfferedEvent(input({ version: '16.6.0' }), t(0))).toThrow(/newer/);
    const offer = appUpgradeOfferedEvent(input(), t(0));
    const req = appUpgradeRequestedEvent(offer, { recipientWallet: 'copy-w', installedVersion: '16.6.0', approver: 'owner-w' }, t(1));
    expect(req.address).toBe('owner-w/admin/in-queue');
    expect(() => appUpgradeDecidedEvent(req, offer, { decidedBy: 'copy-w', approve: true })).toThrow(/Only owner-w/);
    expect(() => appUpgradeDecidedEvent(req, offer, { decidedBy: 'owner-w', approve: false })).toThrow(/reason/);
  });

  it('replay ignores requests after a withdrawal or expiry, foreign decisions and approvals of other bytes', () => {
    const offer = appUpgradeOfferedEvent(input(), t(0));
    const req = appUpgradeRequestedEvent(offer, { recipientWallet: 'copy-w', installedVersion: '16.6.0' }, t(1));
    const forged = { ...appUpgradeDecidedEvent(req, offer, { decidedBy: 'copy-w', approve: true }, t(2)), data: { ...appUpgradeDecidedEvent(req, offer, { decidedBy: 'copy-w', approve: true }, t(2)).data, decidedBy: 'mallory' } };
    const otherBytes = { ...appUpgradeDecidedEvent(req, offer, { decidedBy: 'copy-w', approve: true }, t(3)), data: { ...appUpgradeDecidedEvent(req, offer, { decidedBy: 'copy-w', approve: true }, t(3)).data, manifestHash: 'cd'.repeat(32) } };
    const wd = appUpgradeWithdrawnEvent(offer, 'bad build', t(4));
    const late = appUpgradeRequestedEvent(offer, { recipientWallet: 'copy-2', installedVersion: '16.6.0' }, t(5));
    const tooOld = appUpgradeRequestedEvent(offer, { recipientWallet: 'copy-3', installedVersion: '15.0.0' }, t(1));
    const [o] = replayAppUpgrades([offer, req, forged, otherBytes, wd, late, tooOld], NOW);
    expect(o.token).toBe('withdrawn');
    expect(o.requests.map((r) => [r.recipientWallet, r.token])).toEqual([['copy-w', 'awaiting-approval']]);
    expect(replayAppUpgrades([appUpgradeOfferedEvent(input(), t(0))], Date.parse('2027-01-01T00:00:00Z'))[0].token).toBe('expired');
  });
});
