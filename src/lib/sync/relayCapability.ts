/**
 * COPE node crystallized.
 * Node ID: v16-07-00-relay-capability
 * Provenance: m/44'/144'/100'/principles/cope/v1#local-first
 * governingPrinciple: m/44'/144'/100'/principles/cope/v1
 *
 * An edge node sells relay and replication capacity on the sync market
 * (a2a-sync.bpmn AdvertiseCapability / WithdrawCapability). The offer is a
 * SyncCapabilityAdvertised TX signed with the node's Ed25519 key (the edge
 * TX format of edgeJobs.ts, so verify.mjs and verifyEdgeTx check it); the
 * withdrawal is a SyncCapabilityWithdrawn TX naming the capability hash it
 * withdraws, signed by the same key. Buyers replay the TXs: a bad signature,
 * a withdrawal by another key or an expired offer is set aside, never shown
 * as available.
 *
 * The data block keeps the app's SyncCapabilityAdvertised shape
 * ({ walletAddress, capabilities, capabilityHash }) so wallet-written and
 * node-written adverts replay the same way; relayOffer adds the price sheet,
 * capacity, networks and endpoint. No coordinates, no IP addresses: the
 * endpoint is an https host name, as relay origins are (relayOrigins.ts).
 */

import { A2A_SYNC_BPMN_PATH, A2A_SYNC_GOVERNING_PRINCIPLE, adminInQueueAddress } from './a2aSyncEvents.ts';
import type { CarrierRung } from './transports/httpsRelay.ts';
import { canonicalJson, sha256HexOf, signEdgeTx, verifyEdgeTx, type SignedEdgeTx, type UnsignedEdgeTx } from '../functions/edgeJobs.ts';

export type RelayService = 'relay' | 'replication';
export type RelayMarketNetwork = 'devnet' | 'testnet' | 'mainnet';

/** What the node charges. asset is a payment-asset code (cappz/config/payment-assets/<id>); USD by default. */
export interface RelayCapacityPrices {
  asset: string;
  /** Each replica the node keeps, per month. */
  perReplicaMonth: number;
  /** Each MB carried or stored. */
  perMB: number;
  /** Subscription per month. */
  perMonth: number;
}

/** The published Replicator sheet: $1 per replica a month + $0.02/MB + $10 a month. */
export const DEFAULT_RELAY_PRICES: RelayCapacityPrices = { asset: 'USD', perReplicaMonth: 1, perMB: 0.02, perMonth: 10 };

export interface RelayCapacity {
  /** Bytes the node sets aside for replicas. */
  storageBytes?: number;
  maxReplicas?: number;
  maxConcurrentSessions?: number;
  /** Bytes a month the node will carry. */
  monthlyTransferBytes?: number;
}

export interface RelayCapacityOffer {
  nodeAddress: string;
  /** https://<host>[:port][/cpz1]: where buyers send ReplicaConnectRequested. */
  endpoint: string;
  services: RelayService[];
  networks: RelayMarketNetwork[];
  capacity: RelayCapacity;
  prices: RelayCapacityPrices;
  rungs?: CarrierRung[];
  /** ISO time after which buyers treat the offer as gone (re-advertise to extend). */
  validUntil?: string;
}

const NETWORKS: readonly RelayMarketNetwork[] = ['devnet', 'testnet', 'mainnet'];
const SERVICES: readonly RelayService[] = ['relay', 'replication'];

/** Every reason the offer may not be published; empty when it may. */
export function validateRelayCapacityOffer(o: RelayCapacityOffer): string[] {
  const errors: string[] = [];
  if (!o.nodeAddress?.trim()) errors.push('nodeAddress is required');
  let u: URL | null = null;
  try { u = new URL(o.endpoint); } catch { errors.push('endpoint is not a URL'); }
  if (u) {
    if (u.protocol !== 'https:') errors.push('endpoint must be https');
    if (u.username || u.password || u.search || u.hash) errors.push('endpoint carries no credentials, query or fragment');
    if (/^\d+\.\d+\.\d+\.\d+$/.test(u.hostname) || u.hostname.startsWith('[')) errors.push('endpoint must use a host name, not an IP address');
    if (u.hostname === 'localhost' || u.hostname === '127.0.0.1') errors.push('a localhost endpoint is not reachable by buyers');
  }
  if (!o.services?.length || o.services.some((s) => !SERVICES.includes(s))) errors.push('services: relay and/or replication');
  if (!o.networks?.length || o.networks.some((n) => !NETWORKS.includes(n))) errors.push('networks: devnet, testnet and/or mainnet');
  const p = o.prices;
  if (!p || !p.asset?.trim()) errors.push('prices.asset is required');
  for (const k of ['perReplicaMonth', 'perMB', 'perMonth'] as const) {
    if (!p || !Number.isFinite(p[k]) || p[k] < 0) errors.push(`prices.${k} must be 0 or more`);
  }
  for (const [k, v] of Object.entries(o.capacity ?? {})) {
    if (v !== undefined && (!Number.isFinite(v) || v <= 0)) errors.push(`capacity.${k} must be more than 0`);
  }
  if (o.validUntil !== undefined && !Number.isFinite(Date.parse(o.validUntil))) errors.push('validUntil is not a date');
  return errors;
}

/** Content hash of the offer (canonical JSON): what a withdrawal names. */
export async function relayCapabilityHash(offer: RelayCapacityOffer): Promise<string> {
  return sha256HexOf(canonicalJson(offer));
}

/** The app's SyncPartnerCapabilities view of the offer (matching scores read these). */
export function partnerCapabilitiesOf(offer: RelayCapacityOffer): Record<string, unknown> {
  return {
    transports: offer.services.includes('replication') ? ['relay', 'store-forward'] : ['relay'],
    reachability: 'relay-reachable',
    relayWilling: true,
    ...(offer.capacity.maxConcurrentSessions ? { maximumConcurrentSessions: offer.capacity.maxConcurrentSessions } : {}),
    ...(offer.validUntil ? { availableUntil: offer.validUntil } : {}),
  };
}

const payloadBase = (step: string) => ({ bpmnPath: A2A_SYNC_BPMN_PATH, bpmnSteps: [step], governingPrinciple: A2A_SYNC_GOVERNING_PRINCIPLE });

export async function capacityAdvertisedTx(offer: RelayCapacityOffer, at = new Date().toISOString()): Promise<UnsignedEdgeTx> {
  const errors = validateRelayCapacityOffer(offer);
  if (errors.length) throw new Error(`relay capacity offer refused: ${errors.join('; ')}`);
  const capabilityHash = await relayCapabilityHash(offer);
  return {
    txId: `SyncCapabilityAdvertised-${(await sha256HexOf(`${capabilityHash}|${at}`)).slice(0, 32)}`,
    timestamp: at,
    eventType: 'SyncCapabilityAdvertised',
    sourceAddress: offer.nodeAddress,
    targetAddress: adminInQueueAddress(offer.nodeAddress),
    payload: { walletAddress: offer.nodeAddress, capabilities: partnerCapabilitiesOf(offer), capabilityHash, relayOffer: offer as unknown as Record<string, unknown>, ...payloadBase('AdvertiseCapability') },
  };
}

export async function capacityWithdrawnTx(nodeAddress: string, capabilityHash: string, reason = 'operator-withdrawn', at = new Date().toISOString()): Promise<UnsignedEdgeTx> {
  if (!/^[0-9a-f]{64}$/.test(capabilityHash)) throw new Error('capabilityHash must be the 64-hex hash of the advertised offer');
  return {
    txId: `SyncCapabilityWithdrawn-${(await sha256HexOf(`${capabilityHash}|${at}`)).slice(0, 32)}`,
    timestamp: at,
    eventType: 'SyncCapabilityWithdrawn',
    sourceAddress: nodeAddress,
    targetAddress: adminInQueueAddress(nodeAddress),
    payload: { walletAddress: nodeAddress, capabilityHash, reason, ...payloadBase('WithdrawCapability') },
  };
}

export async function signCapacityTx(tx: UnsignedEdgeTx, key: { privateKey: CryptoKey; publicKeyHex: string }): Promise<SignedEdgeTx> {
  return signEdgeTx(tx, key);
}

export interface ListedRelayCapacity {
  offer: RelayCapacityOffer;
  capabilityHash: string;
  txId: string;
  advertisedAt: string;
  signerPublicKey: string;
  /** declared: the key is one the node's wallet declared (keyDeclaration.ts); else the buyer decides. */
  trust: 'declared-key' | 'undeclared-key';
}

export interface RelayCapacityReplay {
  listed: ListedRelayCapacity[];
  withdrawn: Array<{ capabilityHash: string; txId: string; reason: string }>;
  /** Set aside, with why (bad signature, unknown hash, other key, invalid offer, expired). */
  setAside: Array<{ txId: string; reason: string }>;
}

/**
 * Replay node-signed capability TXs. Rules: the signature verifies; the offer
 * is valid and its hash is the one recorded; a withdrawal names a hash this
 * node advertised and is signed by the key that advertised it; a newer advert
 * by the same node and key supersedes the older ones (so withdrawing the
 * newest leaves nothing listed); an offer past validUntil is set aside.
 */
export async function replayRelayCapacity(
  txs: readonly SignedEdgeTx[],
  opts: { now?: number; declaredKeys?: (nodeAddress: string) => readonly string[] | null | undefined } = {},
): Promise<RelayCapacityReplay> {
  const now = opts.now ?? Date.now();
  const adverts = new Map<string, { item: ListedRelayCapacity }>();
  const withdrawn: RelayCapacityReplay['withdrawn'] = [];
  const setAside: RelayCapacityReplay['setAside'] = [];
  const ordered = [...txs].sort((a, b) => a.timestamp.localeCompare(b.timestamp) || a.txId.localeCompare(b.txId));
  for (const tx of ordered) {
    if (tx.eventType !== 'SyncCapabilityAdvertised' && tx.eventType !== 'SyncCapabilityWithdrawn') continue;
    let ok = false;
    try { ok = await verifyEdgeTx(tx); } catch { ok = false; }
    if (!ok) { setAside.push({ txId: tx.txId, reason: 'signature does not verify' }); continue; }
    const hash = String(tx.payload.capabilityHash ?? '');
    if (tx.eventType === 'SyncCapabilityAdvertised') {
      const offer = tx.payload.relayOffer as unknown as RelayCapacityOffer | undefined;
      if (!offer || validateRelayCapacityOffer(offer).length) { setAside.push({ txId: tx.txId, reason: 'not a valid relay capacity offer' }); continue; }
      if (offer.nodeAddress !== tx.sourceAddress) { setAside.push({ txId: tx.txId, reason: 'offer names another node' }); continue; }
      if ((await relayCapabilityHash(offer)) !== hash) { setAside.push({ txId: tx.txId, reason: 'capabilityHash does not match the offer' }); continue; }
      const declared = opts.declaredKeys?.(offer.nodeAddress) ?? null;
      // A newer advert by the same node and key supersedes the older ones: withdrawing it leaves nothing listed.
      for (const [h, prev] of adverts) if (prev.item.offer.nodeAddress === offer.nodeAddress && prev.item.signerPublicKey === tx.signerPublicKey) adverts.delete(h);
      adverts.set(hash, { item: { offer, capabilityHash: hash, txId: tx.txId, advertisedAt: tx.timestamp, signerPublicKey: tx.signerPublicKey, trust: declared?.includes(tx.signerPublicKey) ? 'declared-key' : 'undeclared-key' } });
    } else {
      const ad = adverts.get(hash);
      if (!ad || ad.item.offer.nodeAddress !== tx.sourceAddress) { setAside.push({ txId: tx.txId, reason: 'withdraws no advert of this node' }); continue; }
      if (ad.item.signerPublicKey !== tx.signerPublicKey) { setAside.push({ txId: tx.txId, reason: 'withdrawn by a key other than the one that advertised' }); continue; }
      adverts.delete(hash);
      withdrawn.push({ capabilityHash: hash, txId: tx.txId, reason: String(tx.payload.reason ?? '') });
    }
  }
  // Newest live advert per node (and signing key) is the one listed.
  const newest = new Map<string, ListedRelayCapacity>();
  for (const { item } of adverts.values()) {
    if (item.offer.validUntil && Date.parse(item.offer.validUntil) <= now) { setAside.push({ txId: item.txId, reason: 'offer expired' }); continue; }
    const k = `${item.offer.nodeAddress}|${item.signerPublicKey}`;
    const prev = newest.get(k);
    if (!prev || prev.advertisedAt < item.advertisedAt) newest.set(k, item);
  }
  return { listed: [...newest.values()].sort((a, b) => b.advertisedAt.localeCompare(a.advertisedAt)), withdrawn, setAside };
}

/** What a buyer pays for `replicas` replicas over `months` months carrying `megabytes` MB at this offer. */
export function relayCapacityQuote(prices: RelayCapacityPrices, use: { replicas: number; months: number; megabytes: number }): { asset: string; total: number; lines: Array<{ what: string; amount: number }> } {
  const r = (n: number) => Math.round(n * 1e6) / 1e6;
  const lines = [
    { what: `${use.replicas} replica(s) × ${use.months} month(s) × ${prices.perReplicaMonth}`, amount: r(use.replicas * use.months * prices.perReplicaMonth) },
    { what: `${use.megabytes} MB × ${prices.perMB}`, amount: r(use.megabytes * prices.perMB) },
    { what: `subscription ${use.months} month(s) × ${prices.perMonth}`, amount: r(use.months * prices.perMonth) },
  ];
  return { asset: prices.asset, total: r(lines.reduce((n, l) => n + l.amount, 0)), lines };
}
