/**
 * COPE node crystallized.
 * Node ID: v16-10-00-outflow-guard
 * Provenance: m/44'/144'/100'/principles/cope/v1#marketplace
 * governingPrinciple: m/44'/144'/100'/principles/cope/v1
 *
 * The multi-chain outflow guard (16.10.0): one policy and one rolling-window budget over guarded accounts on the
 * XRP Ledger, EVM chains (nested Safes), Bitcoin (Taproot), Solana (SPL token multisig) and Cardano (native
 * script, or a Plutus validator that enforces the caps itself). docs/OUTFLOW_GUARD.md is the guide.
 */
import type { LedgerFamily } from './ledgers.ts';
import type { OutflowAdapter } from './types.ts';
import { xrplAdapter } from './adapters/xrpl.ts';
import { evmAdapter } from './adapters/evm.ts';
import { bitcoinAdapter } from './adapters/bitcoin.ts';
import { solanaAdapter } from './adapters/solana.ts';
import { cardanoAdapter } from './adapters/cardano.ts';

export * from './types.ts';
export * from './ledgers.ts';
export * from './policy.ts';
export * from './core.ts';
export * from './service.ts';
export * from './adapters/xrpl.ts';
export * from './adapters/evm.ts';
export * from './adapters/bitcoin.ts';
export * from './adapters/solana.ts';
export * from './adapters/cardano.ts';
export * from './signingFilter.ts';
export * from './delegationExposure.ts';

/** Every ledger family's adapter. */
export const OUTFLOW_ADAPTERS: Record<LedgerFamily, OutflowAdapter> = {
  xrpl: xrplAdapter, evm: evmAdapter, bitcoin: bitcoinAdapter, solana: solanaAdapter, cardano: cardanoAdapter,
};
