// @vitest-environment node
/** 16.7.0 — an edge node advertises and withdraws relay capacity as node-signed TXs; buyers replay them. */
import { describe, expect, it } from 'vitest';
import { capacityAdvertisedTx, capacityWithdrawnTx, relayCapacityQuote, replayRelayCapacity, signCapacityTx, validateRelayCapacityOffer, DEFAULT_RELAY_PRICES, type RelayCapacityOffer } from '../relayCapability';
import { A2A_SYNC_EVENT_TYPES } from '../a2aSyncEvents';

async function nodeKey() {
  const kp = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']) as CryptoKeyPair;
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
  return { privateKey: kp.privateKey, publicKeyHex: Array.from(raw, (b) => b.toString(16).padStart(2, '0')).join('') };
}
const offer = (o: Partial<RelayCapacityOffer> = {}): RelayCapacityOffer => ({
  nodeAddress: 'rNode', endpoint: 'https://relay.example.com/cpz1', services: ['relay', 'replication'], networks: ['testnet'],
  capacity: { storageBytes: 100 * 1_073_741_824, maxReplicas: 50 }, prices: DEFAULT_RELAY_PRICES, validUntil: '2027-01-01T00:00:00.000Z', ...o,
});
const NOW = Date.parse('2026-12-04T00:00:00Z');

describe('relay capacity offers', () => {
  it('uses the published sheet by default and quotes a month', () => {
    expect(DEFAULT_RELAY_PRICES).toEqual({ asset: 'USD', perReplicaMonth: 1, perMB: 0.02, perMonth: 10 });
    expect(relayCapacityQuote(DEFAULT_RELAY_PRICES, { replicas: 3, months: 1, megabytes: 500 }).total).toBe(23);
  });

  it('refuses offers buyers cannot use or that leak addresses', () => {
    expect(validateRelayCapacityOffer(offer())).toEqual([]);
    expect(validateRelayCapacityOffer(offer({ endpoint: 'http://relay.example.com' })).join()).toMatch(/https/);
    expect(validateRelayCapacityOffer(offer({ endpoint: 'https://203.0.113.7/cpz1' })).join()).toMatch(/host name/);
    expect(validateRelayCapacityOffer(offer({ networks: [] })).join()).toMatch(/networks/);
    expect(validateRelayCapacityOffer(offer({ prices: { ...DEFAULT_RELAY_PRICES, perMB: -1 } })).join()).toMatch(/perMB/);
    expect(validateRelayCapacityOffer(offer({ capacity: { maxReplicas: 0 } })).join()).toMatch(/maxReplicas/);
  });

  it('both event types are sync-market vocabulary', () => {
    expect(A2A_SYNC_EVENT_TYPES).toContain('SyncCapabilityAdvertised');
    expect(A2A_SYNC_EVENT_TYPES).toContain('SyncCapabilityWithdrawn');
  });

  it('a signed advert is listed; its withdrawal by the same key removes it', async () => {
    const key = await nodeKey();
    const ad = await signCapacityTx(await capacityAdvertisedTx(offer(), '2026-12-01T00:00:00.000Z'), key);
    expect(ad.eventType).toBe('SyncCapabilityAdvertised');
    expect(ad.targetAddress).toBe('rNode/admin/in-queue');
    expect(ad.payload.capabilities).toMatchObject({ transports: ['relay', 'store-forward'], relayWilling: true });
    let r = await replayRelayCapacity([ad], { now: NOW, declaredKeys: () => [key.publicKeyHex] });
    expect(r.listed).toHaveLength(1);
    expect(r.listed[0]).toMatchObject({ trust: 'declared-key', offer: { prices: { perMB: 0.02 } } });
    const wd = await signCapacityTx(await capacityWithdrawnTx('rNode', String(ad.payload.capabilityHash), 'maintenance', '2026-12-02T00:00:00.000Z'), key);
    r = await replayRelayCapacity([ad, wd], { now: NOW });
    expect(r.listed).toEqual([]);
    expect(r.withdrawn[0]).toMatchObject({ reason: 'maintenance' });
  });

  it('sets aside tampered TXs, withdrawals by another key, and expired offers; the newest advert wins', async () => {
    const key = await nodeKey(); const other = await nodeKey();
    const ad = await signCapacityTx(await capacityAdvertisedTx(offer(), '2026-12-01T00:00:00.000Z'), key);
    const tampered = { ...ad, payload: { ...ad.payload, relayOffer: { ...offer(), prices: { ...DEFAULT_RELAY_PRICES, perMB: 0 } } } };
    const foreign = await signCapacityTx(await capacityWithdrawnTx('rNode', String(ad.payload.capabilityHash), 'x', '2026-12-02T00:00:00.000Z'), other);
    const r = await replayRelayCapacity([ad, tampered, foreign], { now: NOW });
    expect(r.listed).toHaveLength(1);
    expect(r.listed[0].trust).toBe('undeclared-key');
    expect(r.setAside.map((s) => s.reason)).toEqual(expect.arrayContaining(['signature does not verify', 'withdrawn by a key other than the one that advertised']));

    const newer = await signCapacityTx(await capacityAdvertisedTx(offer({ prices: { ...DEFAULT_RELAY_PRICES, perMB: 0.01 } }), '2026-12-03T00:00:00.000Z'), key);
    expect((await replayRelayCapacity([ad, newer], { now: NOW })).listed.map((l) => l.offer.prices.perMB)).toEqual([0.01]);
    const expired = await replayRelayCapacity([ad], { now: Date.parse('2027-02-01T00:00:00Z') });
    expect(expired.listed).toEqual([]);
    expect(expired.setAside[0].reason).toBe('offer expired');
  });

  it('will not sign an invalid offer', async () => {
    await expect(capacityAdvertisedTx(offer({ endpoint: 'https://localhost:41445' }))).rejects.toThrow(/localhost/);
  });
});
