/**
 * COPE node crystallized.
 * Node ID: v16-10-00-outflow-guard-types
 * Provenance: m/44'/144'/100'/principles/cope/v1#marketplace
 * governingPrinciple: m/44'/144'/100'/principles/cope/v1
 *
 * Shared types of the multi-chain outflow guard: a vault group's policy (v2), what each ledger adapter must
 * provide, approvals, reconciliation and control records. The chain-neutral rules live in core.ts; everything a
 * ledger does differently (parsing, signing, setup, replay protection) lives behind OutflowAdapter.
 */
import type { LedgerDef, LedgerFamily } from './ledgers.ts';

export interface GuardReason { code: string; message: string }

// ── Policy ───────────────────────────────────────────────────────────────────

/**
 * One guarded account on one ledger. Amounts are written in the leg's own units: integer base units (wei, sats,
 * lamports or token base units, lovelace, drops), except XRPL issued tokens, which are exact decimals as in v1.
 * Assets: 'native' for the ledger's coin; otherwise the adapter's asset key (XRPL `USD/r…`, an EVM token contract
 * `0x…`, a Solana mint, a Cardano `<policyId>.<assetNameHex>`).
 */
export interface OutflowLeg {
  /** Stable id, unique in the group (a-z, 0-9, '-'); the guard key is derived from it, so it never changes. */
  id: string;
  /** Ledger id (`evm/1`, `cardano/mainnet` …). */
  ledger: string;
  /** The guarded account: an XRPL account, a Safe, a Taproot or script address, an SPL token multisig. */
  account: string;
  /** Where money may go. An entry with a tag requires exactly that tag (XRPL destination tag). */
  destinations: Array<{ address: string; tag?: string; label: string }>;
  /** Per asset: the largest single transaction and the most in any rolling window (summed over outputs). */
  limits: Array<{ asset: string; perTx: string; perWindow: string }>;
  /** The most fee one transaction may pay, in native base units. */
  maxFee: string;
  /** How far ahead a transaction may expire, in the ledger's own measure (ledgers, slots, blocks or seconds). */
  maxValidityAhead: number;
  /** Ledger-specific setup facts the adapter checks (operators, recovery keys, multisig, script parameters…). */
  setup: Record<string, unknown>;
}

/** The shared budget across every leg, in one reference unit at rates the owners declare. */
export interface CombinedBudget {
  /** Reference unit (a payment-asset id, e.g. 'usd'). Display only. */
  unit: string;
  /** Most value in any rolling window, across every leg, as an exact decimal of the reference unit. */
  perWindow: string;
  /**
   * Per `<ledger id>:<asset>`: the reference value of one whole asset, and how many of the leg's units make one
   * (XRP 6, XRPL tokens 15, ETH 18, USDC 6, BTC 8, SOL 9, ADA 6). Owners declare conservative (high) rates.
   */
  rates: Array<{ asset: string; price: string; decimals: number }>;
  /** After this the guard co-signs nothing but self-spends (`rates-expired`): no stale rate can widen the cap. */
  ratesExpireAt: string;
}

export type ContainmentTrigger = 'unapproved' | 'delegation' | 'governance-change' | 'gap';

/** What the guard does by itself when something it did not approve happens. It never moves funds elsewhere. */
export interface ContainmentPlan {
  /** Findings that pause the guard (default: unapproved, delegation, governance-change). */
  triggers: ContainmentTrigger[];
  /** The owner's HTTPS endpoint, POSTed the signed alert (for example to suspend withdrawals). */
  webhook?: string;
  /** Self-spends (back to the vault only: consolidation, nonce burns, input rotation) per window. Default 20. */
  selfSpendsPerWindow?: number;
}

/** Owner keys: offline Ed25519 keys (hex) that sign the policy, its amendments and resumes. */
export interface OwnerSet { keys: string[]; quorum: number }

export interface OutflowGroupPolicy {
  kind: 'cappz-outflow-policy/v2';
  /** sha256(canonical {kind:'cappz-outflow-group/v1', owners: genesis owners, salt}). */
  groupId: string;
  genesis: { owners: OwnerSet; salt: string };
  /** 1 for the first policy; each amendment adds one. */
  version: number;
  /** policyHash of the policy this one replaces (absent in version 1). */
  amends?: string;
  owners: OwnerSet;
  windowHours: number;
  legs: OutflowLeg[];
  combined?: CombinedBudget;
  containment: ContainmentPlan;
  label?: string;
}

export interface OwnerSignature { key: string; signature: string }
export interface SignedGroupPolicy { policy: OutflowGroupPolicy; signatures: OwnerSignature[] }

// ── What adapters produce ────────────────────────────────────────────────────

export interface OutflowOutput { destination: string; tag?: string; asset: string; amount: string }

/** What makes a signed transaction single-use and when it stops being valid. */
export interface ReplayRef { kind: 'sequence' | 'nonce' | 'inputs' | 'blockhash'; value: string }
export interface Expiry { kind: 'ledger' | 'slot' | 'block' | 'time' | 'never'; value: number | null }

export interface ParsedOutflow {
  /** Identifies exactly what is signed; recomputable from the validated transaction (reconciliation meets here). */
  intentHash: string;
  account: string;
  /** 'self' = every output goes back to the vault (consolidation, nonce burn, rotation). */
  kind: 'outflow' | 'self';
  /** Outputs leaving the vault (change back to the vault excluded). */
  outputs: OutflowOutput[];
  /** Native base units. */
  fee: string;
  replay: ReplayRef;
  expires: Expiry;
  /** Structural refusals found while parsing (governance changes, unknown fields, replay or expiry problems). */
  reasons: GuardReason[];
  /** Adapter facts worth recording with the decision (type, nonce, inputs…). */
  facts?: Record<string, unknown>;
}

/** The ledger's state when a decision is made: height plus whatever the adapter needs (next sequence, nonce, unspent inputs, blockhash). */
export interface LedgerContext {
  height: number;
  time: string;
  /** Set by the service before parse(): this leg's approvals that can still reach the ledger. */
  liveApprovals?: OutflowApprovalV2[];
  [k: string]: unknown;
}

export type SetupState = 'guard-load-bearing' | 'guard-bypassable' | 'not-set-up' | 'unknown';
export interface SetupFinding { code: string; blocking: boolean; message: string }
export interface SetupCheck { state: SetupState; findings: SetupFinding[]; facts?: Record<string, unknown> }

/** A transaction the reader found, sent from (or spending) the guarded account. */
export interface ValidatedOutflow {
  legId: string;
  txid: string;
  height: number;
  at: string;
  /** null when the transaction is not one the adapter can hash as an intent (it then never matches an approval). */
  intentHash: string | null;
  success: boolean;
  outputs: OutflowOutput[];
  fee: string;
  /** Every output went back to the vault. */
  self?: boolean;
  /** Set when the transaction changed who controls the account (signers, owners, modules, keys, stake). */
  governance?: string;
  /** Set when the transaction installed or used a delegation (EIP-7702) on the account. */
  delegation?: string;
}

export interface GuardKeyInfo { id: string; publicKey: string }

/**
 * Everything ledger-specific. Pure apart from crypto: readers (separate) bring the ledger's state in.
 */
export interface OutflowAdapter {
  family: LedgerFamily;
  /** Amount in leg units → integer; throws on a malformed amount. */
  units(asset: string, value: string): bigint;
  /** Why this leg cannot be guarded (addresses, assets, setup shape), or null. */
  legProblem(leg: OutflowLeg, ledger: LedgerDef): string | null;
  /** The guard's identity on this ledger from its 32-byte seed (address / key hash / x-only key as the ledger names it). */
  guardIdentity(seed: Uint8Array, ledger: LedgerDef): Promise<GuardKeyInfo>;
  /** Decode exactly what would be signed. Anything ambiguous is a reason, never a guess. */
  parse(leg: OutflowLeg, ledger: LedgerDef, unsigned: unknown, ctx: LedgerContext): Promise<ParsedOutflow>;
  /** The guard's signature over what parse() approved (adapter-shaped: a tx blob, a signature, a PSBT, a witness). */
  cosign(leg: OutflowLeg, ledger: LedgerDef, unsigned: unknown, parsed: ParsedOutflow, seed: Uint8Array): Promise<Record<string, unknown>>;
  /** Is the guard load-bearing on the account, given facts the reader read? */
  checkSetup(leg: OutflowLeg, ledger: LedgerDef, guard: GuardKeyInfo, facts: unknown): SetupCheck;
  /** Whether an approval may still reach the ledger (it then still counts against the window). */
  approvalLive(approval: OutflowApprovalV2, ctx: LedgerContext): boolean;
}

/** Reads one ledger family from an endpoint the node operator configures. */
export interface LedgerReader {
  context(leg: OutflowLeg): Promise<LedgerContext>;
  setupFacts(leg: OutflowLeg): Promise<unknown>;
  /** Transactions from the account since a height (exclusive). complete = nothing was cut off. */
  outflows(leg: OutflowLeg, sinceHeight: number): Promise<{ txs: ValidatedOutflow[]; head: number; complete: boolean }>;
}

// ── Decisions, approvals, reconciliation ─────────────────────────────────────

export interface OutflowApprovalV2 {
  kind: 'cappz-outflow-approval/v2';
  groupId: string;
  policyHash: string;
  legId: string;
  ledger: string;
  intentHash: string;
  account: string;
  self: boolean;
  outputs: OutflowOutput[];
  fee: string;
  replay: ReplayRef;
  expires: Expiry;
  issuedAt: string;
}
export type GroupDecision = { approved: true; approval: OutflowApprovalV2 } | { approved: false; reasons: GuardReason[] };

/** Counted against the window: validated outflows and live approvals. */
export interface SpentV2 { at: string; legId: string; ledger: string; asset: string; amount: string; self?: boolean }

export type ReconStateV2 = 'matched' | 'unapproved' | 'governance-change' | 'delegation' | 'failed' | 'over-baseline';
export interface ReconFindingV2 { legId: string; txid: string; intentHash: string | null; state: ReconStateV2; at: string; height: number; outputs: OutflowOutput[]; message: string }
export interface GroupReconReport {
  kind: 'cappz-outflow-reconciliation/v2';
  groupId: string;
  policyHash: string;
  checked: number;
  findings: ReconFindingV2[];
  spent: SpentV2[];
  /** Legs whose read was incomplete or failed: a gap, never clean. */
  gaps: Array<{ legId: string; message: string }>;
  clean: boolean;
  reportHash: string;
}

// ── Control records (pause / resume), replayed into the guard's state ────────

export interface ControlRecord {
  kind: 'cappz-outflow-control/v1';
  groupId: string;
  action: 'pause' | 'resume';
  reason: string;
  at: string;
  /** For a resume: the hash of the pause it answers. */
  resumes?: string;
  /** 'guard' = the node paused on a trigger (signed by the node key elsewhere); 'owners' = owner-signed. */
  by: 'guard' | 'owners';
  signatures?: OwnerSignature[];
}
