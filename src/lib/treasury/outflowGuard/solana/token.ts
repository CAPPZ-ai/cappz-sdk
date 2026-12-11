/**
 * COPE node crystallized.
 * Node ID: v16-10-00-outflow-guard-solana
 * Provenance: m/44'/144'/100'/principles/cope/v1#marketplace
 * governingPrinciple: m/44'/144'/100'/principles/cope/v1
 *
 * SPL Token (classic program) account layouts and the weighted native multisig the Solana leg stands on.
 *
 * Weights without a third-party program: the Token program's `validate_owner` walks every provided signer over
 * every multisig position and marks EACH unmatched position holding that key (no early break), and
 * `InitializeMultisig` does not reject repeated keys. So a key listed w times counts w times toward m. With at
 * most 11 positions (MAX_SIGNERS) that emulates the XRPL signer-list weights for small operator sets:
 *
 *   with recovery (exactly 2 keys): m = 2n+2; guard 2n+2−k positions; each operator 1; each recovery key n+1
 *   without recovery:               m = n+1;  guard n+1−k positions;  each operator 1
 *
 * Layouts (spl-token interface state.rs): Multisig = m u8 | n u8 | is_initialized u8 | signers [Pubkey; 11] (355
 * bytes); Account = mint 32 | owner 32 | amount u64 | delegate COption<Pubkey> (u32 tag + 32) | state u8 |
 * is_native COption<u64> (u32 tag + 8) | delegated_amount u64 | close_authority COption<Pubkey> (165 bytes).
 */
import { base58Encode, isPubkey } from './base58.ts';
import { u32le, u64le } from './message.ts';

export const MAX_SIGNERS = 11;
export const MULTISIG_LEN = 355;
export const TOKEN_ACCOUNT_LEN = 165;

export interface MultisigState { m: number; n: number; isInitialized: boolean; signers: string[] }
export interface TokenAccountState {
  mint: string; owner: string; amount: bigint; delegate: string | null;
  state: 'uninitialized' | 'initialized' | 'frozen'; isNative: bigint | null; delegatedAmount: bigint; closeAuthority: string | null;
}

export function decodeMultisig(data: Uint8Array): MultisigState {
  if (data.length !== MULTISIG_LEN) throw new Error(`a multisig account is ${MULTISIG_LEN} bytes, this one ${data.length}.`);
  const n = data[1];
  if (data[2] > 1) throw new Error('multisig is_initialized is not a bool.');
  const signers: string[] = [];
  for (let i = 0; i < Math.min(n, MAX_SIGNERS); i++) signers.push(base58Encode(data.slice(3 + 32 * i, 35 + 32 * i)));
  return { m: data[0], n, isInitialized: data[2] === 1, signers };
}

const coptionKey = (d: Uint8Array, o: number): string | null => {
  const tag = u32le(d, o);
  if (tag === 0) return null;
  if (tag !== 1) throw new Error('COption tag is neither 0 nor 1.');
  return base58Encode(d.slice(o + 4, o + 36));
};

export function decodeTokenAccount(data: Uint8Array): TokenAccountState {
  if (data.length !== TOKEN_ACCOUNT_LEN) throw new Error(`a token account is ${TOKEN_ACCOUNT_LEN} bytes, this one ${data.length}.`);
  const st = data[108];
  if (st > 2) throw new Error('token account state is out of range.');
  const nativeTag = u32le(data, 109);
  if (nativeTag > 1) throw new Error('COption tag is neither 0 nor 1.');
  return {
    mint: base58Encode(data.slice(0, 32)), owner: base58Encode(data.slice(32, 64)), amount: u64le(data, 64),
    delegate: coptionKey(data, 72), state: (['uninitialized', 'initialized', 'frozen'] as const)[st],
    isNative: nativeTag === 1 ? u64le(data, 113) : null, delegatedAmount: u64le(data, 121), closeAuthority: coptionKey(data, 129),
  };
}

// ── Weighted multisig layout ─────────────────────────────────────────────────

export interface SplMultisigLayout { m: number; signers: string[] }

/** How many times each key counts. */
export const weightsOf = (signers: readonly string[]): Map<string, number> => {
  const w = new Map<string, number>();
  for (const s of signers) w.set(s, (w.get(s) ?? 0) + 1);
  return w;
};

/** The invariants that make the guard load-bearing; a list of what fails (empty = sound). */
export function multisigInvariantProblems(l: SplMultisigLayout, guard: string, operators: readonly string[], perSpend: number, recovery: readonly string[] = []): string[] {
  const w = weightsOf(l.signers);
  const g = w.get(guard) ?? 0;
  const ops = operators.map((o) => w.get(o) ?? 0);
  const opsSum = ops.reduce((a, b) => a + b, 0);
  const minK = [...ops].sort((a, b) => a - b).slice(0, perSpend).reduce((a, b) => a + b, 0);
  const p: string[] = [];
  if (l.signers.length < 1 || l.signers.length > MAX_SIGNERS) p.push(`the multisig has ${l.signers.length} positions; the Token program allows 1 to ${MAX_SIGNERS}.`);
  if (l.m < 1 || l.m > l.signers.length) p.push(`m = ${l.m} must be between 1 and the number of positions.`);
  if (opsSum >= l.m) p.push(`the operators together reach the quorum (${opsSum} of ${l.m}) without the guard.`);
  if (g >= l.m) p.push(`the guard alone reaches the quorum (${g} of ${l.m}).`);
  if (g + minK < l.m) p.push(`the guard with ${perSpend} operator(s) does not reach the quorum (${g + minK} of ${l.m}), so spends would stall.`);
  if (recovery.length) {
    const rw = recovery.map((r) => w.get(r) ?? 0);
    if (rw[0] + rw[1] < l.m) p.push(`the two recovery keys together do not reach the quorum (${rw[0] + rw[1]} of ${l.m}).`);
    if (Math.max(...rw) + opsSum >= l.m) p.push(`one recovery key with every operator reaches the quorum (${Math.max(...rw) + opsSum} of ${l.m}) without the guard.`);
  }
  const known = new Set([guard, ...operators, ...recovery]);
  for (const k of w.keys()) if (!known.has(k)) p.push(`${k} holds a position but is neither the guard, an operator nor a recovery key.`);
  return p;
}

/**
 * The m and signer positions for the guard, n operators (each counts once), k operators per spend, and optionally
 * exactly two recovery keys. Throws with a plain reason when the set cannot be expressed in 11 positions.
 */
export function splMultisigLayout(guard: string, operators: readonly string[], perSpend: number, recovery?: readonly string[]): SplMultisigLayout {
  const all = [guard, ...operators, ...(recovery ?? [])];
  for (const k of all) if (!isPubkey(k)) throw new Error(`${String(k)} is not a base58 32-byte Solana key.`);
  if (new Set(all).size !== all.length) throw new Error('The guard, operators and recovery keys must all be different keys (a shared key would merge weights).');
  const n = operators.length;
  if (n < 1) throw new Error('At least one operator key is needed.');
  if (!Number.isInteger(perSpend) || perSpend < 1 || perSpend > n) throw new Error(`perSpend must be 1 to ${n} (operators that co-sign with the guard).`);
  if (recovery !== undefined && recovery.length !== 2) throw new Error('recovery: exactly 2 keys, or none (a single recovery key would be a single point of failure or of compromise).');
  const rec = recovery ?? [];
  const m = rec.length ? 2 * n + 2 : n + 1;
  const guardW = m - perSpend;
  const recW = n + 1;
  const positions = guardW + n + rec.length * recW;
  if (positions > MAX_SIGNERS) {
    throw new Error(rec.length
      ? `With recovery keys the multisig needs 5n+4−k = ${positions} positions; the Token program allows ${MAX_SIGNERS}, so only one operator fits (n = 1). Use fewer operators, or no recovery keys.`
      : `The multisig needs 2n+1−k = ${positions} positions; the Token program allows ${MAX_SIGNERS}. Use fewer operators or a larger perSpend.`);
  }
  const signers = [...new Array(guardW).fill(guard), ...operators, ...rec.flatMap((r) => new Array(recW).fill(r))];
  const layout = { m, signers };
  const problems = multisigInvariantProblems(layout, guard, operators, perSpend, rec);
  if (problems.length) throw new Error(`The layout breaks an invariant: ${problems.join(' ')}`);
  return layout;
}

/** Same m and the same multiset of positions (order does not matter to the Token program). */
export function sameLayout(a: SplMultisigLayout, b: SplMultisigLayout): boolean {
  if (a.m !== b.m || a.signers.length !== b.signers.length) return false;
  const wa = weightsOf(a.signers); const wb = weightsOf(b.signers);
  if (wa.size !== wb.size) return false;
  for (const [k, v] of wa) if (wb.get(k) !== v) return false;
  return true;
}
