/**
 * COPE node crystallized.
 * Node ID: v16-10-00-outflow-guard-xrpl
 * Provenance: m/44'/144'/100'/principles/cope/v1#marketplace
 * governingPrinciple: m/44'/144'/100'/principles/cope/v1
 *
 * XRP Ledger leg of the multi-chain outflow guard: the 15.48.0 Vault Guard behind the adapter interface. The
 * signer list (master key off, guard weight 2n+2−k, quorum 2n+2) makes the guard load-bearing; the guard co-signs
 * only Payments on the account's next sequence with a short LastLedgerSequence (xrplStructuralReasons), and the
 * core applies destinations, caps and the combined budget. Approvals expire with their LastLedgerSequence, so
 * the XRPL needs no containment spend.
 *
 * Setup facts (leg.setup): { operators: r…[], recovery?: r…[], perSpend?: number }.
 */
import { Wallet, isValidClassicAddress, type ECDSA } from 'xrpl';
import { amountUnits, checkSignerSetup, guardSetupTransactions, outflowIntentHash, setupFromAccountInfoRow, xrplStructuralReasons, XRPL_GOVERNANCE_TYPES, type LedgerAmount } from '../../vaultGuard.ts';
import type { LedgerDef } from '../ledgers.ts';
import type { LedgerContext, LedgerReader, OutflowAdapter, OutflowApprovalV2, OutflowLeg, OutflowOutput, ParsedOutflow, SetupCheck, ValidatedOutflow } from '../types.ts';

export interface XrplLegSetup { operators: string[]; recovery?: string[]; perSpend?: number }

const ASSET = /^([A-Z0-9]{3}|[0-9A-F]{40})\/r[1-9A-HJ-NP-Za-km-z]{24,34}$/;
const xrplAsset = (a: LedgerAmount): string => (typeof a === 'string' ? 'native' : `${a.currency}/${a.issuer}`);
const amountValue = (a: LedgerAmount): string => (typeof a === 'string' ? a : a.value);

const guardWallet = (seed: Uint8Array) => Wallet.fromEntropy(seed.slice(0, 16), { algorithm: 'ed25519' as ECDSA });

export const xrplAdapter: OutflowAdapter = {
  family: 'xrpl',
  units(asset, value) { return amountUnits(asset === 'native' ? 'XRP' : asset, String(value)); },
  legProblem(leg) {
    if (!isValidClassicAddress(leg.account)) return 'account must be an XRPL classic address.';
    for (const d of leg.destinations) if (!isValidClassicAddress(d.address)) return `destination ${d.address} is not an XRPL classic address.`;
    for (const l of leg.limits) if (l.asset !== 'native' && !ASSET.test(l.asset)) return `asset ${l.asset} must be native or <currency>/<issuer>.`;
    const s = leg.setup as unknown as XrplLegSetup;
    if (!Array.isArray(s.operators) || s.operators.length < 1 || s.operators.length > 8 || s.operators.some((a) => !isValidClassicAddress(a))) return 'setup.operators: 1 to 8 XRPL classic addresses.';
    if (s.recovery !== undefined && (!Array.isArray(s.recovery) || s.recovery.length === 1 || s.recovery.length > 8 || s.recovery.some((a) => !isValidClassicAddress(a)))) return 'setup.recovery: none, or 2 to 8 XRPL classic addresses.';
    if (s.perSpend !== undefined && (!Number.isInteger(s.perSpend) || s.perSpend < 1 || s.perSpend > s.operators.length)) return `setup.perSpend: 1 to ${s.operators.length}.`;
    if (!/^\d+$/.test(leg.maxFee) || Number(leg.maxFee) > 100_000) return 'maxFee: drops, at most 100000.';
    if (leg.maxValidityAhead > 1000) return 'maxValidityAhead: at most 1000 ledgers.';
    return null;
  },
  async guardIdentity(seed) { const w = guardWallet(seed); return { id: w.classicAddress, publicKey: w.publicKey }; },
  async parse(leg, _ledger, unsigned, ctx): Promise<ParsedOutflow> {
    const tx = unsigned as Record<string, unknown>;
    const reasons = xrplStructuralReasons(tx, { account: leg.account, allowedTypes: ['Payment'], maxFeeDrops: Number(leg.maxFee), maxLedgerAhead: leg.maxValidityAhead }, { nextSequence: Number(ctx.nextSequence), currentLedger: ctx.height });
    const amount = (tx.Amount ?? tx.DeliverMax) as LedgerAmount | undefined;
    const outputs: OutflowOutput[] = amount === undefined ? [] : [{ destination: String(tx.Destination ?? ''), ...(tx.DestinationTag !== undefined ? { tag: String(tx.DestinationTag) } : {}), asset: xrplAsset(amount), amount: amountValue(amount) }];
    return {
      intentHash: await outflowIntentHash(tx), account: String(tx.Account ?? ''), kind: 'outflow', outputs, fee: String(tx.Fee ?? ''),
      replay: { kind: 'sequence', value: String(tx.Sequence ?? '') }, expires: { kind: 'ledger', value: Number(tx.LastLedgerSequence ?? 0) || null }, reasons,
      facts: { type: tx.TransactionType ?? null, sequence: tx.Sequence ?? null },
    };
  },
  async cosign(_leg, _ledger, unsigned, _parsed, seed) {
    const signed = guardWallet(seed).sign({ ...(unsigned as Record<string, unknown>), SigningPubKey: '' } as Parameters<Wallet['sign']>[0], true);
    return { txBlob: signed.tx_blob, hash: signed.hash };
  },
  checkSetup(leg, _ledger, guard, facts): SetupCheck {
    if (!facts) return { state: 'unknown', findings: [{ code: 'unread', blocking: true, message: 'The account could not be read.' }] };
    const s = leg.setup as unknown as XrplLegSetup;
    const r = checkSignerSetup({ account: leg.account, guard: guard.id }, facts as never, s.recovery ?? []);
    return { state: r.state, findings: r.findings };
  },
  approvalLive(a: OutflowApprovalV2, ctx: LedgerContext) { return a.expires.value !== null && a.expires.value >= ctx.height; },
};

/** The SignerListSet + AccountSet(disable master) that make this leg's guard load-bearing (sign with the master key). */
export function xrplLegSetupTransactions(leg: OutflowLeg, guardId: string) {
  const s = leg.setup as unknown as XrplLegSetup;
  return guardSetupTransactions(leg.account, guardId, s.operators, { perSpend: s.perSpend ?? 1, recovery: s.recovery ?? [] });
}

/** An account_tx row (API v2) → a validated outflow, or null when the account only received. */
export async function xrplValidatedFrom(leg: OutflowLeg, row: { hash?: string; tx_json?: Record<string, unknown>; meta?: { TransactionResult?: string; delivered_amount?: unknown }; close_time_iso?: string; ledger_index?: number }): Promise<ValidatedOutflow | null> {
  const tx = row.tx_json;
  if (!tx || !row.meta || tx.Account !== leg.account) return null;
  const type = String(tx.TransactionType ?? '');
  const amount = (row.meta.delivered_amount ?? tx.Amount ?? tx.DeliverMax) as LedgerAmount | undefined;
  const pays = ['Payment', 'EscrowCreate', 'CheckCash', 'PaymentChannelCreate', 'AMMDeposit', 'OfferCreate'].includes(type);
  return {
    legId: leg.id, txid: String(row.hash), height: Number(row.ledger_index ?? tx.ledger_index ?? 0), at: String(row.close_time_iso ?? ''),
    intentHash: await outflowIntentHash(tx), success: row.meta.TransactionResult === 'tesSUCCESS',
    outputs: pays && amount !== undefined
      ? [{ destination: String(tx.Destination ?? ''), ...(tx.DestinationTag !== undefined ? { tag: String(tx.DestinationTag) } : {}), asset: xrplAsset(amount!), amount: amountValue(amount!) }] : [],
    fee: String(tx.Fee ?? '0'),
    ...(type === 'DelegateSet' ? { delegation: `DelegateSet ${String(tx.Authorize ?? '')} (XRPL permission delegation)` } : XRPL_GOVERNANCE_TYPES.has(type) ? { governance: type } : {}),
  };
}

export type JsonRpc = <T = Record<string, unknown>>(method: string, params: Record<string, unknown>) => Promise<T>;

/** XRPL reader over JSON-RPC (the node's own rippled, or public servers). */
export function xrplReader(rpc: JsonRpc, opts: { maxTxs?: number } = {}): LedgerReader {
  const max = opts.maxTxs ?? 2000;
  return {
    async context(leg) {
      const info = await rpc<{ account_data: { Sequence: number } }>('account_info', { account: leg.account, ledger_index: 'current' });
      const cur = await rpc<{ ledger_current_index: number }>('ledger_current', {});
      return { height: cur.ledger_current_index, time: new Date().toISOString(), nextSequence: info.account_data.Sequence };
    },
    async setupFacts(leg) {
      const info = await rpc<Record<string, unknown>>('account_info', { account: leg.account, ledger_index: 'validated', signer_lists: true });
      return setupFromAccountInfoRow(info as never);
    },
    async outflows(leg, sinceHeight) {
      const txs: ValidatedOutflow[] = [];
      let marker: unknown; let head = sinceHeight; let rows = 0;
      do {
        const r = await rpc<{ transactions?: Array<Record<string, unknown>>; marker?: unknown; ledger_index_max?: number }>('account_tx', { account: leg.account, ledger_index_min: sinceHeight + 1, ledger_index_max: -1, forward: true, limit: 200, api_version: 2, ...(marker ? { marker } : {}) });
        head = Math.max(head, Number(r.ledger_index_max ?? head));
        for (const row of r.transactions ?? []) { rows++; const v = await xrplValidatedFrom(leg, row as never); if (v) txs.push(v); }
        marker = r.marker;
      } while (marker && rows < max);
      return { txs, head, complete: !marker };
    },
  };
}
