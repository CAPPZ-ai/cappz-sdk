/**
 * COPE node crystallized.
 * Node ID: v16-07-00-a2a-app-upgrade
 * Provenance: m/44'/144'/100'/principles/cope/v1
 * governingPrinciple: m/44'/144'/100'/principles/cope/v1
 *
 * Emitters for the front of the CPM app-upgrade recipient lifecycle, which
 * had event names but no writer (build-log entry 243, item 4):
 *
 *   AppUpgradeOffered    the publisher (app/template Transmitter) offers a
 *                        package version: id, version, manifest hash, the
 *                        versions it upgrades, artifact kind, expiry
 *   AppUpgradeWithdrawn  the publisher takes its offer back
 *   AppUpgradeRequested  a receiving copy asks its wallet's approver to take
 *                        the offered version (requester sends …Requested)
 *   AppUpgradeApproved   the approver replies yes, naming the exact manifest
 *   AppUpgradeRejected   the approver replies no, with a reason
 *
 * Approval is the owner's (basis 'owner') or an event-sourced auto-accept
 * policy the receiving wallet recorded (basis 'policy', its TX named), and
 * only when that policy covers publisher, package, artifact kind and version
 * range. Staged, Activated and RolledBack stay with the installer after the
 * transfer; DeploymentPackageAmended remains the version authority. Every
 * state comes from replay with the rules below, never from a status map.
 */

import { A2A_SYNC_BPMN_PATH, A2A_SYNC_GOVERNING_PRINCIPLE, adminInQueueAddress, type A2ASyncEvent } from './a2aSyncEvents.ts';
import type { SyncEventLedger } from './a2aSyncEngine.ts';

export type UpgradeArtifactKind = 'code' | 'model' | 'data';

export interface AppUpgradeOfferInput {
  publisherWallet: string;
  packageId: string;
  version: string;
  manifestHash: string;
  contentHash?: string;
  artifactKind: UpgradeArtifactKind;
  /** Installed versions this upgrade applies to (inclusive). */
  fromVersions: { minimum: string; maximum: string };
  expiresAt: string;
  /** The code SyncOffered that carries the bytes, when posted. */
  syncOfferId?: string;
}

export interface AutoAcceptPolicy {
  publishers: string[];
  packageIds: string[];
  artifactKinds: UpgradeArtifactKind[];
  /** Offered versions the wallet takes without asking its owner (inclusive). */
  versions: { minimum: string; maximum: string };
}

export type UpgradeOfferToken = 'offered' | 'withdrawn' | 'expired';
export type UpgradeRequestToken = 'awaiting-approval' | 'approved' | 'rejected';

export interface ReplayedUpgradeRequest {
  requestTxId: string;
  recipientWallet: string;
  copyId?: string;
  approver: string;
  installedVersion: string;
  token: UpgradeRequestToken;
  decisionTxId?: string;
  basis?: 'owner' | 'policy';
  reason?: string;
}

export interface ReplayedUpgradeOffer {
  offerTxId: string;
  offer: AppUpgradeOfferInput;
  token: UpgradeOfferToken;
  requests: ReplayedUpgradeRequest[];
}

const BPMN_STEP = {
  AppUpgradeOffered: 'OfferAppUpgrade',
  AppUpgradeWithdrawn: 'WithdrawAppUpgrade',
  AppUpgradeRequested: 'RequestAppUpgrade',
  AppUpgradeApproved: 'DecideAppUpgrade',
  AppUpgradeRejected: 'DecideAppUpgrade',
} as const;
type FrontEvent = keyof typeof BPMN_STEP;

let seq = 0;
const rid = (p: string) => `${p}-${Date.now().toString(36)}-${(seq++).toString(36)}-${Math.random().toString(36).slice(2, 7)}`;

/** Dotted numeric versions (16.6.0, v16-06-00): -1, 0, 1. */
export function compareVersions(a: string, b: string): number {
  const parts = (v: string) => v.replace(/^v/i, '').split(/[.-]/).map((x) => Number(x) || 0);
  const x = parts(a); const y = parts(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}
const within = (v: string, r: { minimum: string; maximum: string }) => compareVersions(v, r.minimum) >= 0 && compareVersions(v, r.maximum) <= 0;

/** Does the wallet's recorded policy let it take this offer without its owner? */
export function autoAcceptAllows(policy: AutoAcceptPolicy, offer: AppUpgradeOfferInput): boolean {
  return policy.publishers.includes(offer.publisherWallet)
    && policy.packageIds.includes(offer.packageId)
    && policy.artifactKinds.includes(offer.artifactKind)
    && within(offer.version, policy.versions);
}

function event(eventType: FrontEvent, address: string, correlationId: string, data: Record<string, unknown>, at: string): A2ASyncEvent {
  return {
    txId: rid('tx'), eventType, address, correlationId, governingPrinciple: A2A_SYNC_GOVERNING_PRINCIPLE,
    bpmnSteps: [BPMN_STEP[eventType]], timestamp: at, data: { ...data, bpmnPath: A2A_SYNC_BPMN_PATH },
  };
}

export function appUpgradeOfferedEvent(o: AppUpgradeOfferInput, at = new Date().toISOString()): A2ASyncEvent {
  if (!o.publisherWallet?.trim() || !o.packageId?.trim() || !o.version?.trim()) throw new Error('An upgrade offer needs publisherWallet, packageId and version.');
  if (!/^[0-9a-f]{64}$/i.test(o.manifestHash ?? '')) throw new Error('manifestHash must be the 64-hex hash of the package manifest.');
  if (!['code', 'model', 'data'].includes(o.artifactKind)) throw new Error('artifactKind must be code, model or data.');
  if (compareVersions(o.fromVersions.minimum, o.fromVersions.maximum) > 0) throw new Error('fromVersions.minimum is above maximum.');
  if (compareVersions(o.version, o.fromVersions.maximum) <= 0) throw new Error('The offered version must be newer than every version it upgrades.');
  if (!(Date.parse(o.expiresAt) > Date.parse(at))) throw new Error('An upgrade offer must expire in the future.');
  return event('AppUpgradeOffered', adminInQueueAddress(o.publisherWallet), rid('upgrade'), { ...o }, at);
}

export function appUpgradeWithdrawnEvent(offer: A2ASyncEvent, reason: string, at = new Date().toISOString()): A2ASyncEvent {
  const publisher = String(offer.data.publisherWallet);
  return event('AppUpgradeWithdrawn', adminInQueueAddress(publisher), offer.correlationId, { offerTxId: offer.txId, publisherWallet: publisher, reason }, at);
}

/** The receiving copy asks its approver (the wallet itself unless another is named). */
export function appUpgradeRequestedEvent(offer: A2ASyncEvent, r: { recipientWallet: string; installedVersion: string; copyId?: string; approver?: string; missingConstituents?: string[] }, at = new Date().toISOString()): A2ASyncEvent {
  if (offer.eventType !== 'AppUpgradeOffered') throw new Error('An upgrade request answers an AppUpgradeOffered.');
  if (!r.recipientWallet?.trim() || !r.installedVersion?.trim()) throw new Error('An upgrade request needs recipientWallet and installedVersion.');
  const approver = r.approver ?? r.recipientWallet;
  return event('AppUpgradeRequested', adminInQueueAddress(approver), offer.correlationId, {
    offerTxId: offer.txId, packageId: offer.data.packageId, version: offer.data.version, manifestHash: offer.data.manifestHash,
    recipientWallet: r.recipientWallet, approver, installedVersion: r.installedVersion,
    ...(r.copyId ? { copyId: r.copyId } : {}), ...(r.missingConstituents?.length ? { missingConstituents: r.missingConstituents } : {}),
  }, at);
}

/** The approver replies. basis 'policy' must name the auto-accept policy TX and that policy must allow the offer. */
export function appUpgradeDecidedEvent(
  request: A2ASyncEvent,
  offer: A2ASyncEvent,
  d: { decidedBy: string; approve: boolean; reason?: string; policy?: { txId: string; policy: AutoAcceptPolicy } },
  at = new Date().toISOString(),
): A2ASyncEvent {
  if (request.eventType !== 'AppUpgradeRequested' || String(request.data.offerTxId) !== offer.txId) throw new Error('The decision must answer a request for this offer.');
  if (d.decidedBy !== String(request.data.approver)) throw new Error(`Only ${String(request.data.approver)} decides this request.`);
  if (!d.approve && !d.reason?.trim()) throw new Error('A rejection carries a reason the requester can read.');
  if (d.policy && !autoAcceptAllows(d.policy.policy, offer.data as unknown as AppUpgradeOfferInput)) throw new Error('The auto-accept policy does not cover this offer; the owner must decide.');
  const recipient = String(request.data.recipientWallet);
  return event(d.approve ? 'AppUpgradeApproved' : 'AppUpgradeRejected', adminInQueueAddress(recipient), request.correlationId, {
    requestTxId: request.txId, offerTxId: offer.txId, decidedBy: d.decidedBy, recipientWallet: recipient,
    basis: d.policy ? 'policy' : 'owner', ...(d.policy ? { policyTxId: d.policy.txId } : {}),
    ...(d.approve ? { manifestHash: offer.data.manifestHash, version: offer.data.version } : { reason: d.reason }),
  }, at);
}

/** Write an emitter's event to a sync ledger (chainletSyncLedger in the app). */
export async function emitAppUpgradeEvent(ledger: Pick<SyncEventLedger, 'append'>, e: A2ASyncEvent): Promise<A2ASyncEvent> {
  await ledger.append(e);
  return e;
}

/**
 * Replay rules: a withdrawal counts only from the publisher; a request
 * counts only against a live offer (not withdrawn, not expired at the
 * request), for an installed version the offer upgrades; a decision counts
 * only from the request's approver while it awaits approval, and an approval
 * must name the offer's manifest hash. Anything else is ignored.
 */
export function replayAppUpgrades(events: readonly A2ASyncEvent[], now = Date.now()): ReplayedUpgradeOffer[] {
  const offers = new Map<string, ReplayedUpgradeOffer>();
  const requestIndex = new Map<string, { offer: ReplayedUpgradeOffer; req: ReplayedUpgradeRequest }>();
  const live = (o: ReplayedUpgradeOffer, at: string) => o.token === 'offered' && Date.parse(o.offer.expiresAt) > Date.parse(at);
  for (const e of [...events].sort((a, b) => a.timestamp.localeCompare(b.timestamp) || a.txId.localeCompare(b.txId))) {
    if (e.eventType === 'AppUpgradeOffered') {
      offers.set(e.txId, { offerTxId: e.txId, offer: e.data as unknown as AppUpgradeOfferInput, token: 'offered', requests: [] });
    } else if (e.eventType === 'AppUpgradeWithdrawn') {
      const o = offers.get(String(e.data.offerTxId));
      if (o && o.token === 'offered' && String(e.data.publisherWallet) === o.offer.publisherWallet && e.address === adminInQueueAddress(o.offer.publisherWallet)) o.token = 'withdrawn';
    } else if (e.eventType === 'AppUpgradeRequested') {
      const o = offers.get(String(e.data.offerTxId));
      const installed = String(e.data.installedVersion ?? '');
      if (!o || !live(o, e.timestamp) || !within(installed, o.offer.fromVersions)) continue;
      const req: ReplayedUpgradeRequest = {
        requestTxId: e.txId, recipientWallet: String(e.data.recipientWallet), approver: String(e.data.approver), installedVersion: installed,
        token: 'awaiting-approval', ...(typeof e.data.copyId === 'string' ? { copyId: e.data.copyId } : {}),
      };
      o.requests.push(req);
      requestIndex.set(e.txId, { offer: o, req });
    } else if (e.eventType === 'AppUpgradeApproved' || e.eventType === 'AppUpgradeRejected') {
      const hit = requestIndex.get(String(e.data.requestTxId));
      if (!hit || hit.req.token !== 'awaiting-approval' || String(e.data.decidedBy) !== hit.req.approver) continue;
      if (e.eventType === 'AppUpgradeApproved' && String(e.data.manifestHash) !== hit.offer.offer.manifestHash) continue;
      hit.req.token = e.eventType === 'AppUpgradeApproved' ? 'approved' : 'rejected';
      hit.req.decisionTxId = e.txId;
      hit.req.basis = e.data.basis === 'policy' ? 'policy' : 'owner';
      if (typeof e.data.reason === 'string') hit.req.reason = e.data.reason;
    }
  }
  for (const o of offers.values()) if (o.token === 'offered' && Date.parse(o.offer.expiresAt) <= now) o.token = 'expired';
  return [...offers.values()];
}
