/**
 * COPE node crystallized. Node ID: v16-07-00-token-escrow.
 * Provenance: m/44'/144'/100'/principles/cope/v1#marketplace
 *
 * On-ledger escrow for issued tokens (XRPL TokenEscrow, XLS-85). A deal priced
 * in an issued token (CAPPZ, USD-tokenZ/1, …) escrows each stage on the ledger
 * — the same EscrowCreate / condition / EscrowFinish / CancelAfter shape and
 * 30-day cycle as XRP — only when the token's issuer allows trust-line locking
 * (AccountRoot lsfAllowTrustLineLocking) and charges no transfer fee. Whoever
 * forms the deal reads that from the validated ledger and the builder freezes
 * it in the terms (`tokenEscrow`, with the ledger index it was read at) along
 * with the rail: every replay agrees, whatever the issuer does later. Deals
 * formed without that fact keep the asset's default rail (ledger-staged), so
 * old deals replay exactly as before.
 *
 * Ledger semantics this relies on (rippled, XRPLF/rippled develop, verified
 * 2026-12-04; see docs/MARKETPLACE.md "Token escrow"):
 *  - EscrowCreate takes an issued-currency Amount once TokenEscrow is enabled;
 *    the issuer itself can never be the escrow source (tecNO_PERMISSION).
 *  - The issuer flag is checked only when an escrow is CREATED: clearing it
 *    later (AccountSet ClearFlag 17 — it IS reversible) stops new escrows but
 *    never strands open ones; their finish and cancel still work.
 *  - The issuer's TransferRate is locked at create (the lower of locked and
 *    current applies at finish) and is deducted FROM the escrowed amount, so a
 *    non-parity rate would short the seller and fee legs: such tokens stay on
 *    ledger-staged here.
 *  - At finish the destination needs a trust line (or must submit the finish
 *    itself to have one created); requireAuth applies to source and
 *    destination at create and the destination at finish; a frozen source or
 *    destination blocks create, a deep-frozen destination blocks finish; the
 *    owner can always cancel after CancelAfter (freeze not checked).
 */
import type { XrplNetwork } from '../xrpl/ledgerCheck';
import { xrplRpc } from '../xrpl/xrplRpc';
import { assetAvailability, assetLabel, paymentAsset, type Currency } from './paymentAssets';

/** AccountRoot lsfAllowTrustLineLocking. */
export const LSF_ALLOW_TRUST_LINE_LOCKING = 0x40000000;
/** AccountSet SetFlag / ClearFlag asfAllowTrustLineLocking. */
export const ASF_ALLOW_TRUST_LINE_LOCKING = 17;
/** TransferRate meaning "no transfer fee" (0 or absent on the ledger is the same). */
export const PARITY_TRANSFER_RATE = 1_000_000_000;
const LSF_REQUIRE_AUTH = 0x00040000;
const LSF_GLOBAL_FREEZE = 0x00400000;

/** Whether turning the issuer flag on can be undone, said plainly (printed by tools/allow-token-escrow.ts). */
export const TOKEN_ESCROW_FLAG_REVERSIBILITY = 'REVERSIBLE. asfAllowTrustLineLocking (17) can be cleared again with an AccountSet ClearFlag 17 (rippled AccountSet.cpp sets and clears it alike). Clearing it stops NEW token escrows only: escrows already open still finish or cancel, because the flag is checked only when an escrow is created. It is not like NoFreeze or AllowTrustLineClawback, which can never be undone.';

/**
 * The issuer facts a token deal escrows on, as the validated ledger showed them when the deal formed. Frozen in the
 * contract terms: the escrow Amount uses exactly this currency and issuer for the whole deal.
 */
export interface TokenEscrowBasis {
  network: XrplNetwork;
  code: Currency;
  currencyHex: string;
  issuer: string;
  allowTrustLineLocking: true;
  /** The issuer's TransferRate (PARITY_TRANSFER_RATE = none). Only parity forms a token escrow deal. */
  transferRate: number;
  requireAuth: boolean;
  /** The validated ledger the issuer was read at (null when the server did not say). */
  ledgerIndex: number | null;
  readAt: string;
}

export type TokenEscrowRead =
  | { state: 'escrowable'; basis: TokenEscrowBasis }
  | { state: 'staged'; reason: string; facts?: { allowTrustLineLocking: boolean; transferRate: number; globalFreeze: boolean } }
  | { state: 'unknown'; reason: string };

const parity = (rate: number) => rate === 0 || rate === PARITY_TRANSFER_RATE;

/** Decide from an issuer's AccountRoot (pure; exported for tests). */
export function tokenEscrowFromAccountRoot(code: Currency, network: XrplNetwork, account: Record<string, unknown>, ledgerIndex: number | null, readAt: string): TokenEscrowRead {
  const av = assetAvailability(code, network);
  if (av.state !== 'available' || !av.token) return { state: 'staged', reason: av.state === 'available' ? `${assetLabel(code)} is not an issued token.` : av.reason };
  if (String(account.Account ?? av.token.issuer) !== av.token.issuer) return { state: 'unknown', reason: `Read ${String(account.Account)}, not the ${assetLabel(code)} issuer ${av.token.issuer}.` };
  const flags = Number(account.Flags ?? 0);
  const rate = Number(account.TransferRate ?? 0);
  const facts = { allowTrustLineLocking: !!(flags & LSF_ALLOW_TRUST_LINE_LOCKING), transferRate: rate === 0 ? PARITY_TRANSFER_RATE : rate, globalFreeze: !!(flags & LSF_GLOBAL_FREEZE) };
  if (!facts.allowTrustLineLocking) return { state: 'staged', reason: `The ${assetLabel(code)} issuer does not allow trust-line locking: each stage is paid on the ledger when accepted.`, facts };
  if (!parity(rate)) return { state: 'staged', reason: `The ${assetLabel(code)} issuer allows trust-line locking but charges a transfer fee (${((rate / PARITY_TRANSFER_RATE - 1) * 100).toFixed(4)}%), which the ledger deducts from an escrow at finish: each stage is paid on the ledger when accepted instead.`, facts };
  if (facts.globalFreeze) return { state: 'staged', reason: `The ${assetLabel(code)} issuer has frozen the token.`, facts };
  return { state: 'escrowable', basis: { network, code, currencyHex: av.token.currencyHex, issuer: av.token.issuer, allowTrustLineLocking: true, transferRate: PARITY_TRANSFER_RATE, requireAuth: !!(flags & LSF_REQUIRE_AUTH), ledgerIndex, readAt } };
}

/** Read the issuer of `code` on `network` from the validated ledger (public read only). A failed read is `unknown`, never escrowable. */
export async function readTokenEscrowBasis(network: XrplNetwork, code: Currency, now: string = new Date().toISOString(), fetcher: typeof fetch = fetch): Promise<TokenEscrowRead> {
  const a = paymentAsset(code);
  if (a.kind !== 'issued') return { state: 'staged', reason: `${a.label} is not an issued token.` };
  const av = assetAvailability(code, network);
  if (av.state !== 'available' || !av.token) return { state: 'staged', reason: av.state === 'available' ? `${a.label} is not issued on ${network}.` : av.reason };
  try {
    const r = await xrplRpc<{ account_data: Record<string, unknown>; ledger_index?: number }>(network, 'account_info', { account: av.token.issuer, ledger_index: 'validated' }, fetcher);
    return tokenEscrowFromAccountRoot(code, network, r.account_data, typeof r.ledger_index === 'number' ? r.ledger_index : null, now);
  } catch (e) {
    return { state: 'unknown', reason: `The ${a.label} issuer could not be read (${(e as Error).message}); the deal is paid stage by stage.` };
  }
}

/** What is wrong with a basis for a deal in `code` (empty = it may freeze the ledger-escrow rail). */
export function tokenEscrowBasisProblems(b: TokenEscrowBasis | null | undefined, code: Currency, network?: XrplNetwork): string[] {
  if (!b) return ['No issuer facts: a token deal escrows on the ledger only when its issuer was read allowing trust-line locking.'];
  const p: string[] = [];
  if (b.code !== code) p.push(`The issuer facts are for ${assetLabel(b.code)}, not ${assetLabel(code)}.`);
  if (network && b.network !== network) p.push(`The issuer facts were read on ${b.network}, not ${network}.`);
  if (b.allowTrustLineLocking !== true) p.push('The issuer does not allow trust-line locking.');
  if (!parity(Number(b.transferRate))) p.push('The issuer charges a transfer fee, which an escrow would deduct from the seller and fee legs.');
  const av = assetAvailability(code, b.network);
  if (av.state !== 'available' || !av.token) p.push(av.state === 'available' ? `${assetLabel(code)} is not an issued token.` : av.reason);
  else if (av.token.issuer !== b.issuer || av.token.currencyHex.toUpperCase() !== String(b.currencyHex).toUpperCase()) p.push(`The issuer facts name ${b.issuer}, not the configured ${assetLabel(code)} issuer ${av.token.issuer} on ${b.network}.`);
  return p;
}

/**
 * The unsigned AccountSet an issuer signs in its own wallet to allow (or, with `clear`, stop) trust-line locking.
 * No Fee/Sequence: the wallet autofills them. Never signed or submitted here.
 */
export function prepareAllowTrustLineLocking(issuer: string, clear = false): Record<string, unknown> {
  return { TransactionType: 'AccountSet', Account: issuer, ...(clear ? { ClearFlag: ASF_ALLOW_TRUST_LINE_LOCKING } : { SetFlag: ASF_ALLOW_TRUST_LINE_LOCKING }) };
}

/**
 * What a formation caller adds to its Actor: the issuer read now, `{ tokenEscrow }` when escrowable, otherwise nothing
 * (the deal is paid stage by stage). Non-issued assets and a missing code read nothing.
 */
export async function tokenEscrowFormation(network: XrplNetwork, code: Currency | null | undefined, now: string = new Date().toISOString(), fetcher: typeof fetch = fetch): Promise<{ tokenEscrow?: TokenEscrowBasis }> {
  if (!code || paymentAsset(code).kind !== 'issued') return {};
  const r = await readTokenEscrowBasis(network, code, now, fetcher);
  return r.state === 'escrowable' ? { tokenEscrow: r.basis } : {};
}
