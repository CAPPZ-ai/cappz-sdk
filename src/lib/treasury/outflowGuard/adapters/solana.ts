/**
 * COPE node crystallized.
 * Node ID: v16-10-00-outflow-guard-solana
 * Provenance: m/44'/144'/100'/principles/cope/v1#marketplace
 * governingPrinciple: m/44'/144'/100'/principles/cope/v1
 *
 * Solana leg of the multi-chain outflow guard, on the classic SPL Token program's native multisig: no third-party
 * program to trust. The vault is a Token multisig account (leg.account) that owns token accounts (including
 * wrapped SOL); native SOL cannot sit under this multisig, so the leg guards tokens only. Weights are emulated by
 * repeating keys in the multisig's 11 positions (solana/token.ts), so the guard plus k operators reach m and
 * operators alone never do.
 *
 * The guard co-signs a transaction MESSAGE (the exact bytes every signer signs) only when it contains nothing but
 * compute-budget settings and SPL Token Transfer / TransferChecked from vault token accounts under the multisig,
 * with a recent blockhash the guard itself saw. Refused outright: durable nonces (a signed transaction that never
 * expires), address lookup tables (accounts resolved on-chain, invisible to the guard), Token-2022, and any
 * instruction that would change who controls a vault account (Approve, SetAuthority, CloseAccount).
 *
 * Setup facts (leg.setup): { tokenAccounts: [{ address, mint }], operators: pubkey[], perSpend: k, recovery?: [pubkey, pubkey] }.
 * Units: integer token base units per mint; 'native' = lamports (fees only).
 * Heights: approvals expire at a block HEIGHT (lastValidBlockHeight); the reader's outflow cursor is a SLOT,
 * because signatures and transactions are indexed by slot. The two never meet: the core compares approval
 * expiry with ctx.height (block height) and passes outflow heads back to outflows() unchanged.
 */
import { ed25519 } from '@noble/curves/ed25519.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { toHex } from '../../../identity/canonical.ts';
import { base58Decode, base58Encode, isPubkey } from '../solana/base58.ts';
import {
  CB_IX, COMPUTE_BUDGET_PROGRAM, SYSTEM_ADVANCE_NONCE, SYSTEM_PROGRAM, TOKEN_2022_PROGRAM, TOKEN_IX, TOKEN_PROGRAM,
  parseMessage, parseWireTransaction, u32le, u64le, type CompiledInstruction, type SolMessage,
} from '../solana/message.ts';
import { decodeMultisig, decodeTokenAccount, multisigInvariantProblems, sameLayout, splMultisigLayout, weightsOf } from '../solana/token.ts';
import type { LedgerDef } from '../ledgers.ts';
import type { GuardReason, LedgerContext, LedgerReader, OutflowAdapter, OutflowApprovalV2, OutflowLeg, OutflowOutput, ParsedOutflow, SetupCheck, SetupFinding, ValidatedOutflow } from '../types.ts';

export { splMultisigLayout } from '../solana/token.ts';

export interface SolanaLegSetup { tokenAccounts: Array<{ address: string; mint: string }>; operators: string[]; perSpend: number; recovery?: string[] }
export interface SolanaRecentBlockhash { blockhash: string; lastValidBlockHeight: number }

/** Lamports per signature: the protocol's base fee (fee_structure; unchanged since launch). */
export const LAMPORTS_PER_SIGNATURE = 5000n;
/** Runtime defaults (agave execution_budget.rs): per-instruction default and the transaction maximum. */
export const DEFAULT_CU_PER_INSTRUCTION = 200_000n;
export const MAX_CU_LIMIT = 1_400_000n;
const U64_MAX = (1n << 64n) - 1n;
const MAX_FEE_LAMPORTS = 50_000_000n; // 0.05 SOL: far above any sane priority fee, still a hard cap.
const MAX_VALIDITY_BLOCKS = 300; // a blockhash lives 150 blocks; 300 leaves room without allowing more than the protocol does.

const setupOf = (leg: OutflowLeg) => leg.setup as unknown as SolanaLegSetup;

export const solanaFromBase64 = (s: string): Uint8Array => {
  if (typeof s !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(s)) throw new Error('not base64.');
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
};
export const solanaToBase64 = (b: Uint8Array): string => { let s = ''; for (const x of b) s += String.fromCharCode(x); return btoa(s); };

/** sha256 of the message bytes: the intent the guard signs, and what reconciliation recomputes from the ledger. */
export const solanaIntentHash = (messageBytes: Uint8Array): string => toHex(sha256(messageBytes));

const guardKey = (seed: Uint8Array) => {
  if (seed.length !== 32) throw new Error('The guard seed must be 32 bytes.');
  return { secret: seed, publicKey: base58Encode(ed25519.getPublicKey(seed)) };
};

/** Which of the leg's keys a layout check uses (operators, k, recovery), or a reason the setup is malformed. */
function setupShapeProblem(s: SolanaLegSetup | undefined): string | null {
  if (!s || typeof s !== 'object') return 'setup: { tokenAccounts, operators, perSpend, recovery? }.';
  if (!Array.isArray(s.tokenAccounts) || s.tokenAccounts.length < 1 || s.tokenAccounts.length > 20) return 'setup.tokenAccounts: 1 to 20 { address, mint } (token accounts owned by the multisig).';
  for (const t of s.tokenAccounts) {
    if (!t || !isPubkey(t.address) || !isPubkey(t.mint)) return 'setup.tokenAccounts: each address and mint is a base58 32-byte key.';
  }
  if (new Set(s.tokenAccounts.map((t) => t.address)).size !== s.tokenAccounts.length) return 'setup.tokenAccounts: an address appears twice.';
  if (!Array.isArray(s.operators) || s.operators.length < 1 || s.operators.some((k) => !isPubkey(k))) return 'setup.operators: at least one base58 32-byte key.';
  if (!Number.isInteger(s.perSpend)) return 'setup.perSpend: the number of operators that co-sign each spend with the guard.';
  if (s.recovery !== undefined && (!Array.isArray(s.recovery) || s.recovery.length !== 2 || s.recovery.some((k) => !isPubkey(k)))) return 'setup.recovery: exactly 2 base58 keys, or leave it out.';
  // The shape must fit 11 positions whatever the guard key turns out to be; the zero key stands in for it.
  try { splMultisigLayout(SYSTEM_PROGRAM, s.operators, s.perSpend, s.recovery); } catch (e) { return `setup: ${(e as Error).message}`; }
  return null;
}

// ── Message analysis (shared by parse and the reader) ────────────────────────

interface TokenIxView { tag: number; accounts: string[]; data: Uint8Array }
const keyAt = (keys: readonly string[], i: number): string => keys[i] ?? `#${i}`;
const tokenView = (keys: readonly string[], ix: { accounts: number[]; data: Uint8Array }): TokenIxView => ({ tag: ix.data[0] ?? -1, accounts: ix.accounts.map((a) => keyAt(keys, a)), data: ix.data });

interface TransferView { source: string; destination: string; authority: string; signers: string[]; amount: bigint; mint?: string }
/** A Transfer / TransferChecked in its multisig-or-single-authority form, or null when the bytes are not one. */
function transferOf(v: TokenIxView): TransferView | null {
  if (v.tag === TOKEN_IX.Transfer && v.data.length === 9 && v.accounts.length >= 3) {
    // Transfer accounts: 0 source, 1 destination, 2 owner/delegate (the multisig), 3.. its signer accounts.
    return { source: v.accounts[0], destination: v.accounts[1], authority: v.accounts[2], signers: v.accounts.slice(3), amount: u64le(v.data, 1) };
  }
  if (v.tag === TOKEN_IX.TransferChecked && v.data.length === 10 && v.accounts.length >= 4) {
    // TransferChecked accounts: 0 source, 1 mint, 2 destination, 3 owner/delegate, 4.. signer accounts; data = amount u64, decimals u8.
    return { source: v.accounts[0], mint: v.accounts[1], destination: v.accounts[2], authority: v.accounts[3], signers: v.accounts.slice(4), amount: u64le(v.data, 1) };
  }
  return null;
}

const TOKEN_NAMES = Object.fromEntries(Object.entries(TOKEN_IX).map(([k, v]) => [v, k])) as Record<number, string>;
const GOVERNANCE_TAGS = new Set<number>([TOKEN_IX.Approve, TOKEN_IX.SetAuthority, TOKEN_IX.CloseAccount, TOKEN_IX.ApproveChecked]);

// ── Adapter ──────────────────────────────────────────────────────────────────

export const solanaAdapter: OutflowAdapter = {
  family: 'solana',
  units(_asset, value) {
    const v = String(value);
    if (!/^\d{1,20}$/.test(v)) throw new Error(`${v} is not a whole number of base units.`);
    const n = BigInt(v);
    if (n > U64_MAX) throw new Error(`${v} exceeds u64, the largest token amount.`);
    return n;
  },
  legProblem(leg, ledger: LedgerDef) {
    if (ledger.family !== 'solana') return `${ledger.id} is not a Solana ledger.`;
    if (!isPubkey(leg.account)) return 'account must be the SPL Token multisig account address (base58).';
    const shape = setupShapeProblem(setupOf(leg)); if (shape) return shape;
    const s = setupOf(leg);
    const vault = new Set(s.tokenAccounts.map((t) => t.address));
    if (vault.has(leg.account)) return 'the multisig account cannot also be a token account.';
    for (const d of leg.destinations) {
      if (!isPubkey(d.address)) return `destination ${d.address} is not a base58 token account address.`;
      if (vault.has(d.address)) return `destination ${d.address} is a vault token account (transfers between vault accounts are self-spends, always allowed and capped).`;
      if (d.tag !== undefined) return 'Solana destinations take no tag.';
    }
    const mints = new Set(s.tokenAccounts.map((t) => t.mint));
    for (const l of leg.limits) {
      if (l.asset === 'native') return 'native SOL cannot be held under an SPL Token multisig; limit wrapped SOL by its mint (So11111111111111111111111111111111111111112).';
      if (!mints.has(l.asset)) return `asset ${l.asset} is not the mint of any listed vault token account.`;
    }
    try { if (solanaAdapter.units('native', leg.maxFee) > MAX_FEE_LAMPORTS) return `maxFee: lamports, at most ${MAX_FEE_LAMPORTS}.`; } catch (e) { return `maxFee: ${(e as Error).message}`; }
    if (leg.maxValidityAhead > MAX_VALIDITY_BLOCKS) return `maxValidityAhead: at most ${MAX_VALIDITY_BLOCKS} blocks (a blockhash is valid for 150; set it at or above 151 to accept a fresh one).`;
    return null;
  },
  async guardIdentity(seed) { const k = guardKey(seed); return { id: k.publicKey, publicKey: k.publicKey }; },

  async parse(leg, _ledger, unsigned, ctx): Promise<ParsedOutflow> {
    const reasons: GuardReason[] = [];
    const no = (code: string, message: string) => { if (!reasons.some((r) => r.code === code && r.message === message)) reasons.push({ code, message }); };
    const empty = (intentHash: string): ParsedOutflow => ({ intentHash, account: '', kind: 'outflow', outputs: [], fee: '0', replay: { kind: 'blockhash', value: '' }, expires: { kind: 'block', value: null }, reasons });
    let bytes: Uint8Array;
    try { bytes = solanaFromBase64(String((unsigned as { message?: unknown })?.message ?? '')); if (!bytes.length) throw new Error('empty'); } catch {
      no('malformed', 'Expected { message: base64 } with the transaction message bytes (what every signer signs).');
      return empty('');
    }
    const intentHash = solanaIntentHash(bytes);
    let m: SolMessage;
    try { m = parseMessage(bytes); } catch (e) { no('malformed', `The message cannot be read exactly: ${(e as Error).message}`); return empty(intentHash); }

    if (m.addressTableLookups.length) no('address-lookup-table', 'The message loads accounts from address lookup tables; those are resolved on-chain when it lands, so the guard cannot see which accounts it touches. Send a legacy or v0 message without lookups.');

    const s = setupOf(leg);
    const vault = new Map(s.tokenAccounts.map((t) => [t.address, t.mint]));
    const policyKeys = new Set([...s.operators, ...(s.recovery ?? [])]);
    const required = m.accountKeys.slice(0, m.header.numRequiredSignatures);
    const outputs: OutflowOutput[] = [];
    const summary: string[] = [];
    const guardCandidates = new Set<string>();
    let transfers = 0; let selfTransfers = 0; let foreignAuthority: string | null = null;
    let cuLimit: bigint | null = null; let cuPrice = 0n; let cuPriceSet = false;

    for (const ix of m.instructions) {
      const program = m.accountKeys[ix.programIdIndex];
      if (program === SYSTEM_PROGRAM) {
        if (ix.data.length >= 4 && u32le(ix.data, 0) === SYSTEM_ADVANCE_NONCE) {
          no('durable-nonce', 'The message advances a durable nonce. A durable-nonce transaction never expires: once signed it can be held and submitted at any later time, which is how pre-signed transactions drain vaults. The guard only signs messages that expire with a recent blockhash.');
          summary.push('System.AdvanceNonceAccount');
        } else { no('program-not-allowed', 'The System program is not allowed: the guard co-signs SPL Token transfers from the vault only.'); summary.push('System'); }
      } else if (program === COMPUTE_BUDGET_PROGRAM) {
        const t = ix.data[0];
        if (t === CB_IX.SetComputeUnitLimit && ix.data.length === 5) {
          if (cuLimit !== null) no('malformed', 'SetComputeUnitLimit appears twice; the runtime rejects that.');
          cuLimit = BigInt(u32le(ix.data, 1)); summary.push(`ComputeBudget.SetComputeUnitLimit ${cuLimit}`);
        } else if (t === CB_IX.SetComputeUnitPrice && ix.data.length === 9) {
          if (cuPriceSet) no('malformed', 'SetComputeUnitPrice appears twice; the runtime rejects that.');
          cuPrice = u64le(ix.data, 1); cuPriceSet = true; summary.push(`ComputeBudget.SetComputeUnitPrice ${cuPrice}`);
        } else { no('instruction-not-allowed', 'Only SetComputeUnitLimit and SetComputeUnitPrice are allowed from the compute budget program.'); summary.push(`ComputeBudget#${t}`); }
      } else if (program === TOKEN_2022_PROGRAM) {
        no('token-2022', 'Token-2022 is not supported: its extensions (permanent delegate, transfer hooks, confidential transfers) can move funds outside the multisig.'); summary.push('Token2022');
      } else if (program === TOKEN_PROGRAM) {
        const v = tokenView(m.accountKeys, ix);
        const t = transferOf(v);
        const name = TOKEN_NAMES[v.tag] ?? `#${v.tag}`;
        if (!t) {
          const touchesVault = v.accounts.some((a) => vault.has(a) || a === leg.account);
          if (GOVERNANCE_TAGS.has(v.tag) && touchesVault) no('governance-change', `Token ${name} on a vault account changes who controls it (a delegate, a new owner, or closing it); only the owners' recovery quorum does that, never through the guard.`);
          else no('instruction-not-allowed', `Token ${name} is not allowed; the guard co-signs Transfer and TransferChecked only.`);
          summary.push(`Token.${name}`);
          continue;
        }
        transfers++;
        summary.push(`Token.${name} ${t.amount} ${t.source}→${t.destination}`);
        const mint = vault.get(t.source);
        if (!mint) { no('source-not-vault', `The transfer spends from ${t.source}, which is not one of the vault's token accounts.`); continue; }
        if (t.authority !== leg.account) { foreignAuthority ??= t.authority; no('authority-not-multisig', `The transfer is authorized by ${t.authority}, not the vault multisig ${leg.account} (a delegate or another owner).`); }
        if (t.mint !== undefined && t.mint !== mint) no('mint-mismatch', `TransferChecked names mint ${t.mint}, but ${t.source} holds ${mint}.`);
        if (!t.signers.length) no('no-multisig-signers', 'The transfer lists no multisig signer accounts.');
        for (const k of t.signers) if (!required.includes(k)) no('signer-not-signing', `${k} is listed as a multisig signer but does not sign the message; the runtime would refuse it.`);
        const guards = t.signers.filter((k) => !policyKeys.has(k));
        if (!guards.length) no('guard-not-signer', 'No multisig signer of this transfer is the guard: the guard\'s signature would add nothing.');
        for (const g of guards) guardCandidates.add(g);
        if (vault.has(t.destination)) { selfTransfers++; continue; }
        outputs.push({ destination: t.destination, asset: mint, amount: t.amount.toString() });
      } else {
        no('program-not-allowed', `Program ${program} is not allowed: the guard co-signs compute-budget settings and SPL Token transfers only.`);
        summary.push(`Program ${program}`);
      }
    }
    if (!transfers) no('no-transfer', 'The message transfers nothing from the vault; there is nothing for the guard to co-sign.');
    if (guardCandidates.size > 1) no('unknown-signer', `More than one multisig signer is neither an operator nor a recovery key (${[...guardCandidates].join(', ')}); exactly one, the guard, may be.`);
    const guard = guardCandidates.size === 1 ? [...guardCandidates][0] : null;
    if (guard && !required.includes(guard)) no('guard-not-signer', 'The guard is not a required signer in the message header.');

    // Replay and expiry: only a blockhash the guard's own reader fetched, and not one valid too far ahead.
    const known = (Array.isArray(ctx.recentBlockhashes) ? ctx.recentBlockhashes as SolanaRecentBlockhash[] : []).find((b) => b.blockhash === m.recentBlockhash);
    if (!known) no('blockhash-unknown', `The guard has not seen blockhash ${m.recentBlockhash} recently. It only signs blockhashes its own node fetched, so it knows exactly when the transaction expires; build on the blockhash the guard node publishes.`);
    else if (known.lastValidBlockHeight < ctx.height) no('blockhash-expired', `Blockhash ${m.recentBlockhash} expired at block height ${known.lastValidBlockHeight}; the ledger is at ${ctx.height}.`);
    else if (known.lastValidBlockHeight - ctx.height > leg.maxValidityAhead) no('expiry-too-far', `The transaction stays valid until block height ${known.lastValidBlockHeight}, ${known.lastValidBlockHeight - ctx.height} blocks ahead; the leg allows ${leg.maxValidityAhead}.`);

    // Fee = 5000 lamports per required signature + ceil(cuPrice × cuLimit / 1e6). Without an explicit limit the
    // runtime gives 200k per non-builtin instruction and 3k per builtin; 200k for every instruction bounds it from above.
    const limit = (cuLimit ?? DEFAULT_CU_PER_INSTRUCTION * BigInt(m.instructions.length));
    const effLimit = limit < MAX_CU_LIMIT ? limit : MAX_CU_LIMIT;
    const fee = LAMPORTS_PER_SIGNATURE * BigInt(m.header.numRequiredSignatures) + (cuPrice * effLimit + 999_999n) / 1_000_000n;

    return {
      intentHash, account: foreignAuthority ?? (transfers ? leg.account : ''),
      kind: transfers > 0 && selfTransfers === transfers ? 'self' : 'outflow',
      outputs, fee: fee.toString(),
      replay: { kind: 'blockhash', value: m.recentBlockhash },
      expires: { kind: 'block', value: known ? known.lastValidBlockHeight : null },
      reasons,
      facts: { blockhash: m.recentBlockhash, version: m.version, feePayer: m.accountKeys[0], signers: required, guard, instructions: summary },
    };
  },

  async cosign(_leg, _ledger, unsigned, parsed, seed) {
    const k = guardKey(seed);
    const bytes = solanaFromBase64(String((unsigned as { message?: unknown }).message ?? ''));
    // Sign exactly the bytes that were parsed and approved, and only as the guard the message names.
    if (solanaIntentHash(bytes) !== parsed.intentHash) throw new Error('The message differs from the one that was approved.');
    const m = parseMessage(bytes);
    const signerIndex = m.accountKeys.indexOf(k.publicKey);
    if (signerIndex < 0 || signerIndex >= m.header.numRequiredSignatures) throw new Error(`This leg's guard ${k.publicKey} is not a required signer of the message.`);
    if (parsed.facts?.guard !== k.publicKey) throw new Error(`The message's guard signer is ${String(parsed.facts?.guard)}, not this leg's guard ${k.publicKey}.`);
    return { signature: base58Encode(ed25519.sign(bytes, k.secret)), publicKey: k.publicKey, signerIndex };
  },

  checkSetup(leg, _ledger, guard, facts): SetupCheck {
    const f = facts as SolanaSetupFacts | null | undefined;
    if (!f || !Array.isArray(f.tokenAccounts)) return { state: 'unknown', findings: [{ code: 'unread', blocking: true, message: 'The multisig and token accounts could not be read.' }] };
    const s = setupOf(leg);
    const findings: SetupFinding[] = [];
    const add = (code: string, blocking: boolean, message: string) => findings.push({ code, blocking, message });
    if (!f.multisig) return { state: 'not-set-up', findings: [{ code: 'no-multisig', blocking: true, message: `${leg.account} does not exist yet; create it with InitializeMultisig using splMultisigLayout.` }] };
    if (f.multisig.owner !== TOKEN_PROGRAM) return { state: 'not-set-up', findings: [{ code: 'multisig-owner', blocking: true, message: `${leg.account} is owned by ${f.multisig.owner}, not the SPL Token program; only a Token multisig is supported here.` }] };
    let ms;
    try { ms = decodeMultisig(solanaFromBase64(f.multisig.data)); } catch (e) { return { state: 'not-set-up', findings: [{ code: 'multisig-data', blocking: true, message: `${leg.account} is not a Token multisig: ${(e as Error).message}` }] }; }
    if (!ms.isInitialized) return { state: 'not-set-up', findings: [{ code: 'multisig-uninitialized', blocking: true, message: `${leg.account} is not initialized.` }] };
    const actual = { m: ms.m, signers: ms.signers };
    let expected = null;
    try { expected = splMultisigLayout(guard.id, s.operators, s.perSpend, s.recovery); } catch (e) { add('layout-impossible', true, (e as Error).message); }
    if (expected && !sameLayout(actual, expected)) {
      const w = [...weightsOf(actual.signers)].map(([k, n]) => `${k}×${n}`).join(', ');
      add('multisig-mismatch', true, `The multisig has m = ${actual.m} over ${w}; the policy needs m = ${expected.m} with the guard ×${expected.signers.filter((x) => x === guard.id).length}, each operator ×1${s.recovery ? `, each recovery key ×${s.operators.length + 1}` : ''}.`);
    }
    for (const p of multisigInvariantProblems(actual, guard.id, s.operators, s.perSpend, s.recovery ?? [])) add('multisig-invariant', true, `On the ledger, ${p}`);
    for (const t of s.tokenAccounts) {
      const row = f.tokenAccounts.find((r) => r?.address === t.address);
      if (!row || !row.data) { add('token-account-missing', true, `Vault token account ${t.address} does not exist.`); continue; }
      if (row.owner !== TOKEN_PROGRAM) { add('token-account-program', true, `${t.address} is owned by ${row.owner}, not the classic SPL Token program${row.owner === TOKEN_2022_PROGRAM ? ' (Token-2022 is out of scope)' : ''}.`); continue; }
      let a;
      try { a = decodeTokenAccount(solanaFromBase64(row.data)); } catch (e) { add('token-account-data', true, `${t.address} is not a token account: ${(e as Error).message}`); continue; }
      if (a.owner !== leg.account) add('token-owner', true, `${t.address} is owned by ${a.owner}, not the multisig: whoever holds that key moves its funds without the guard.`);
      if (a.mint !== t.mint) add('token-mint', true, `${t.address} holds mint ${a.mint}, not ${t.mint} as the policy says.`);
      if (a.delegate) add('token-delegate', true, `${t.address} has a delegate ${a.delegate} for ${a.delegatedAmount} units: a delegate can move funds without the multisig. Revoke it.`);
      if (a.closeAuthority && a.closeAuthority !== leg.account) add('token-close-authority', true, `${t.address} can be closed by ${a.closeAuthority}${a.isNative !== null ? ', which takes its wrapped SOL' : ''}; set the close authority to the multisig or none.`);
      if (a.state === 'frozen') add('token-frozen', true, `${t.address} is frozen by the mint's freeze authority; nothing can be spent from it.`);
      if (a.state === 'uninitialized') add('token-uninitialized', true, `${t.address} is not initialized.`);
    }
    if (!s.recovery) add('no-recovery-path', false, 'No recovery keys: if the guard is lost, the operators alone cannot move funds. Add two offline recovery keys (one operator at most) or keep the guard secret backed up.');
    return { state: findings.some((x) => x.blocking) ? 'guard-bypassable' : 'guard-load-bearing', findings, facts: { m: actual.m, signers: actual.signers } };
  },

  approvalLive(a: OutflowApprovalV2, ctx: LedgerContext) { return a.expires.value !== null && ctx.height <= a.expires.value; },
};

// ── Reader ───────────────────────────────────────────────────────────────────

export type SolRpc = <T>(method: string, params: unknown[]) => Promise<T>;

export interface SolanaSetupFacts {
  multisig: { owner: string; data: string } | null;
  tokenAccounts: Array<{ address: string; owner: string | null; data: string | null }>;
}

/** The last blockhashes this node fetched itself. Share one across readers so a node remembers what it saw. */
export class SolanaBlockhashCache {
  private items: SolanaRecentBlockhash[] = [];
  constructor(readonly keep = 30) {}
  add(b: SolanaRecentBlockhash) { if (!this.items.some((x) => x.blockhash === b.blockhash)) this.items.push(b); if (this.items.length > this.keep) this.items.splice(0, this.items.length - this.keep); }
  list(height: number): SolanaRecentBlockhash[] { this.items = this.items.filter((x) => x.lastValidBlockHeight >= height); return [...this.items]; }
  latest(): SolanaRecentBlockhash | null { return this.items[this.items.length - 1] ?? null; }
}

interface RpcTokenBalance { accountIndex: number; mint: string; owner?: string; programId?: string; uiTokenAmount: { amount: string } }
interface RpcInner { index: number; instructions: Array<{ programIdIndex: number; accounts: number[]; data: string }> }
export interface SolanaRpcTransaction {
  slot: number; blockTime?: number | null;
  transaction: [string, string] | string[];
  meta: { err: unknown; fee: number; preTokenBalances?: RpcTokenBalance[]; postTokenBalances?: RpcTokenBalance[]; innerInstructions?: RpcInner[] | null; loadedAddresses?: { writable: string[]; readonly: string[] } } | null;
}

/** A getTransaction result (base64) → a validated outflow, or null when the vault only received. */
export function solanaValidatedFrom(leg: OutflowLeg, signature: string, tx: SolanaRpcTransaction): ValidatedOutflow | null {
  const s = setupOf(leg);
  if (!tx?.meta || !Array.isArray(tx.transaction)) return null;
  let message: SolMessage; let intentHash: string | null = null;
  try { const w = parseWireTransaction(solanaFromBase64(String(tx.transaction[0]))); message = w.message; intentHash = solanaIntentHash(w.messageBytes); } catch { return null; }
  const keys = [...message.accountKeys, ...(tx.meta.loadedAddresses?.writable ?? []), ...(tx.meta.loadedAddresses?.readonly ?? [])];
  const vault = new Map(s.tokenAccounts.map((t) => [t.address, t.mint]));
  // Any token account the multisig owns is the vault's, listed or not.
  for (const b of [...(tx.meta.preTokenBalances ?? []), ...(tx.meta.postTokenBalances ?? [])]) if (b.owner === leg.account && keys[b.accountIndex]) vault.set(keys[b.accountIndex], b.mint);

  // Top-level and inner (CPI) token instructions: a program can invoke Token with the multisig's signers.
  const all: Array<{ accounts: number[]; data: Uint8Array; programIdIndex: number }> = [...message.instructions];
  for (const inner of tx.meta.innerInstructions ?? []) for (const ix of inner.instructions) { try { all.push({ programIdIndex: ix.programIdIndex, accounts: ix.accounts, data: base58Decode(ix.data) }); } catch { /* unreadable inner data: balances still count */ } }
  const transfers: TransferView[] = []; const governance: string[] = []; const delegation: string[] = [];
  let touches = false;
  for (const ix of all as CompiledInstruction[]) {
    if (keys[ix.programIdIndex] !== TOKEN_PROGRAM) continue;
    const v = tokenView(keys, ix);
    const t = transferOf(v);
    if (t) { if (vault.has(t.source)) { transfers.push(t); touches = true; } continue; }
    const on = v.accounts[0];
    if (!vault.has(on)) continue;
    touches = true;
    if (v.tag === TOKEN_IX.SetAuthority) governance.push(`SetAuthority on ${on}`);
    else if (v.tag === TOKEN_IX.CloseAccount) governance.push(`CloseAccount ${on} → ${v.accounts[1] ?? '?'}`);
    else if (v.tag === TOKEN_IX.Approve || v.tag === TOKEN_IX.ApproveChecked) {
      const delegate = v.tag === TOKEN_IX.Approve ? v.accounts[1] : v.accounts[2];
      delegation.push(`Approve ${delegate} for ${v.data.length >= 9 ? u64le(v.data, 1) : '?'} on ${on} (SPL Token delegate)`);
    }
  }

  // Outputs from balance deltas (what actually left), named by direct transfers when they account for it.
  const amt = (b?: RpcTokenBalance) => (b ? BigInt(b.uiTokenAmount.amount) : 0n);
  const net = new Map<string, bigint>();
  const accts = new Set<number>([...(tx.meta.preTokenBalances ?? []), ...(tx.meta.postTokenBalances ?? [])].map((b) => b.accountIndex));
  for (const i of accts) {
    const k = keys[i]; if (!k || !vault.has(k)) continue;
    const pre = tx.meta.preTokenBalances?.find((b) => b.accountIndex === i); const post = tx.meta.postTokenBalances?.find((b) => b.accountIndex === i);
    const mint = (pre ?? post)!.mint;
    net.set(mint, (net.get(mint) ?? 0n) + amt(pre) - amt(post));
  }
  const success = tx.meta.err === null;
  // A failed transaction changed no authority or delegate; it still counts below if a policy key signed it.
  if (!success) { governance.length = 0; delegation.length = 0; }
  const outputs: OutflowOutput[] = [];
  let selfMoves = 0;
  for (const [mint, left] of net) {
    const known = success ? transfers.filter((t) => vault.get(t.source) === mint && !vault.has(t.destination)) : [];
    const knownSum = known.reduce((n, t) => n + t.amount, 0n);
    for (const t of known) outputs.push({ destination: t.destination, asset: mint, amount: t.amount.toString() });
    if (left > knownSum) outputs.push({ destination: 'unknown', asset: mint, amount: (left - knownSum).toString() });
  }
  if (success) selfMoves = transfers.filter((t) => vault.has(t.destination)).length;
  const moved = outputs.length > 0;
  if (!moved && !touches && !governance.length && !delegation.length) return null; // only received
  if (!success && !moved && !governance.length && !delegation.length) {
    // Anyone can land a failed transaction that merely names a vault account; it matters only when a policy key
    // (operator or recovery: every quorum needs one) actually signed it.
    const signed = new Set(message.accountKeys.slice(0, message.header.numRequiredSignatures));
    if (![...s.operators, ...(s.recovery ?? [])].some((k) => signed.has(k))) return null;
  }
  return {
    legId: leg.id, txid: signature, height: Number(tx.slot), at: tx.blockTime ? new Date(tx.blockTime * 1000).toISOString() : '',
    intentHash, success, outputs, fee: String(tx.meta.fee ?? 0),
    ...(success && !moved && selfMoves > 0 ? { self: true } : {}),
    ...(governance.length ? { governance: governance.join('; ') } : {}),
    ...(delegation.length ? { delegation: delegation.join('; ') } : {}),
  };
}

export interface SolanaReaderOptions {
  commitment?: 'confirmed' | 'finalized';
  /** Shared memory of blockhashes this node fetched (default: a new one per reader, 30 deep). */
  blockhashes?: SolanaBlockhashCache;
  /** Most signatures listed per address before the read counts as cut off. */
  maxSignatures?: number;
  /** Most transactions fetched per read. */
  maxTxs?: number;
}

/**
 * Solana reader over JSON-RPC. context() fetches a fresh blockhash every time and keeps the last ~30: the guard
 * only signs blockhashes it has itself seen recently, so it knows their lastValidBlockHeight first-hand instead of
 * trusting the requester. Operators build on the blockhash the node publishes (SolanaBlockhashCache.latest()).
 *
 * outflows(): the cursor is a SLOT. Signatures are listed newest first per vault address (the multisig itself and
 * every vault token account), until one at or before the cursor; transactions are then read oldest first, whole
 * slots at a time, and head = the last slot fully read. A cut-off read reports complete = false (a gap).
 */
export function solanaReader(rpc: SolRpc, opts: SolanaReaderOptions = {}): LedgerReader & { blockhashes: SolanaBlockhashCache } {
  const commitment = opts.commitment ?? 'confirmed';
  const cache = opts.blockhashes ?? new SolanaBlockhashCache();
  const maxSigs = opts.maxSignatures ?? 5000;
  const maxTxs = opts.maxTxs ?? 1000;
  return {
    blockhashes: cache,
    async context() {
      const [height, latest] = await Promise.all([
        rpc<number>('getBlockHeight', [{ commitment }]),
        rpc<{ context?: { slot?: number }; value: SolanaRecentBlockhash }>('getLatestBlockhash', [{ commitment }]),
      ]);
      cache.add({ blockhash: latest.value.blockhash, lastValidBlockHeight: Number(latest.value.lastValidBlockHeight) });
      // cursorHeight: the current SLOT, where an outflow watch starts (outflows() counts in slots; height is block height).
      const slot = latest.context?.slot;
      return { height: Number(height), time: new Date().toISOString(), recentBlockhashes: cache.list(Number(height)), ...(typeof slot === 'number' ? { cursorHeight: slot } : {}) };
    },
    async setupFacts(leg): Promise<SolanaSetupFacts> {
      const s = setupOf(leg);
      const addrs = [leg.account, ...s.tokenAccounts.map((t) => t.address)];
      const r = await rpc<{ value: Array<{ owner: string; data: [string, string] } | null> }>('getMultipleAccounts', [addrs, { encoding: 'base64', commitment }]);
      const row = (i: number) => r.value[i];
      return {
        multisig: row(0) ? { owner: row(0)!.owner, data: row(0)!.data[0] } : null,
        tokenAccounts: s.tokenAccounts.map((t, i) => ({ address: t.address, owner: row(i + 1)?.owner ?? null, data: row(i + 1)?.data[0] ?? null })),
      };
    },
    async outflows(leg, sinceHeight) {
      const s = setupOf(leg);
      const sigs = new Map<string, number>();
      let complete = true;
      for (const addr of [leg.account, ...s.tokenAccounts.map((t) => t.address)]) {
        let before: string | undefined; let listed = 0;
        for (;;) {
          const page = await rpc<Array<{ signature: string; slot: number }>>('getSignaturesForAddress', [addr, { limit: 1000, commitment, ...(before ? { before } : {}) }]);
          let reached = false;
          for (const e of page) { if (e.slot <= sinceHeight) { reached = true; break; } sigs.set(e.signature, e.slot); listed++; }
          if (reached || page.length < 1000) break;
          if (listed >= maxSigs) { complete = false; break; }
          before = page[page.length - 1].signature;
        }
      }
      const ordered = [...sigs].sort((a, b) => a[1] - b[1]);
      let take = ordered;
      if (ordered.length > maxTxs) {
        // Read whole slots only, so the head never splits one.
        complete = false;
        const cut = ordered[maxTxs - 1][1];
        take = ordered.filter(([, slot]) => slot < cut);
        if (!take.length) take = ordered.filter(([, slot]) => slot <= cut);
      }
      const txs: ValidatedOutflow[] = [];
      let head = sinceHeight;
      for (const [sig, slot] of take) {
        const tx = await rpc<SolanaRpcTransaction | null>('getTransaction', [sig, { encoding: 'base64', maxSupportedTransactionVersion: 0, commitment }]);
        if (!tx) { complete = false; head = Math.min(head, slot - 1); break; } // not served yet: never split a slot
        const v = solanaValidatedFrom(leg, sig, tx);
        if (v) txs.push(v);
        head = Math.max(head, slot);
      }
      return { txs, head, complete };
    },
  };
}
