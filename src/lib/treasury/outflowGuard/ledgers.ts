/**
 * COPE node crystallized.
 * Node ID: v16-10-00-outflow-guard-ledgers
 * Provenance: m/44'/144'/100'/principles/cope/v1#marketplace
 * governingPrinciple: m/44'/144'/100'/principles/cope/v1
 *
 * Ledgers the multi-chain outflow guard knows, as MDM accounts at cappz/config/ledgers/<family>/<network>.
 * A family is how transactions are built and signed (xrpl, evm, bitcoin, solana, cardano); a network is one
 * member, an HD child of its family. Old or common names resolve through aliases; addresses never name a vendor.
 *
 * `test` networks carry no value. A guard instance paid on the XRPL testnet only guards test networks, and a
 * mainnet instance only value networks, so a free test record can never pass for a paid one.
 */

export type LedgerFamily = 'xrpl' | 'evm' | 'bitcoin' | 'solana' | 'cardano';
export const LEDGER_FAMILIES: readonly LedgerFamily[] = ['xrpl', 'evm', 'bitcoin', 'solana', 'cardano'];

export interface LedgerDef {
  /** `<family>/<network>`, e.g. `evm/1`, `cardano/preprod`. */
  id: string;
  family: LedgerFamily;
  /** `value` = real money; `test` = no value (testnets, devnets). */
  tier: 'value' | 'test';
  label: string;
  /** The native coin: its symbol and how many base units make one (drops, wei, sats, lamports, lovelace). */
  native: { symbol: string; decimals: number };
  /** EVM chain id; XRPL NetworkID where one is required. */
  chainId?: number;
  /** Bitcoin address prefix (bech32 hrp); Cardano network id (0 test, 1 main). */
  hrp?: string;
  networkId?: number;
  aliases: readonly string[];
  /** MDM account. */
  mdmAddress: string;
}

export const LEDGER_ROOT = 'cappz/config/ledgers';
export const ledgerAddress = (id: string): string => `${LEDGER_ROOT}/${id}`;

const L = (id: string, family: LedgerFamily, tier: 'value' | 'test', label: string, symbol: string, decimals: number, aliases: string[], extra: Partial<LedgerDef> = {}): LedgerDef =>
  ({ id, family, tier, label, native: { symbol, decimals }, aliases, mdmAddress: ledgerAddress(id), ...extra });

export const LEDGERS: readonly LedgerDef[] = [
  L('xrpl/mainnet', 'xrpl', 'value', 'XRP Ledger', 'XRP', 6, ['xrpl', 'xrpl-mainnet']),
  L('xrpl/testnet', 'xrpl', 'test', 'XRP Ledger testnet', 'XRP', 6, ['xrpl-testnet']),
  L('xrpl/devnet', 'xrpl', 'test', 'XRP Ledger devnet', 'XRP', 6, ['xrpl-devnet']),
  L('evm/1', 'evm', 'value', 'Ethereum', 'ETH', 18, ['ethereum', 'eth'], { chainId: 1 }),
  L('evm/10', 'evm', 'value', 'OP Mainnet', 'ETH', 18, ['optimism'], { chainId: 10 }),
  L('evm/56', 'evm', 'value', 'BNB Smart Chain', 'BNB', 18, ['bsc'], { chainId: 56 }),
  L('evm/137', 'evm', 'value', 'Polygon PoS', 'POL', 18, ['polygon'], { chainId: 137 }),
  L('evm/8453', 'evm', 'value', 'Base', 'ETH', 18, ['base'], { chainId: 8453 }),
  L('evm/42161', 'evm', 'value', 'Arbitrum One', 'ETH', 18, ['arbitrum'], { chainId: 42161 }),
  L('evm/11155111', 'evm', 'test', 'Sepolia', 'ETH', 18, ['sepolia'], { chainId: 11155111 }),
  L('evm/84532', 'evm', 'test', 'Base Sepolia', 'ETH', 18, ['base-sepolia'], { chainId: 84532 }),
  L('evm/421614', 'evm', 'test', 'Arbitrum Sepolia', 'ETH', 18, ['arbitrum-sepolia'], { chainId: 421614 }),
  L('evm/31337', 'evm', 'test', 'Local EVM (development)', 'ETH', 18, ['anvil', 'hardhat'], { chainId: 31337 }),
  L('bitcoin/mainnet', 'bitcoin', 'value', 'Bitcoin', 'BTC', 8, ['bitcoin', 'btc'], { hrp: 'bc' }),
  L('bitcoin/testnet4', 'bitcoin', 'test', 'Bitcoin testnet4', 'BTC', 8, ['bitcoin-testnet', 'testnet4'], { hrp: 'tb' }),
  L('bitcoin/signet', 'bitcoin', 'test', 'Bitcoin signet', 'BTC', 8, ['signet'], { hrp: 'tb' }),
  L('bitcoin/regtest', 'bitcoin', 'test', 'Bitcoin regtest (development)', 'BTC', 8, ['regtest'], { hrp: 'bcrt' }),
  L('solana/mainnet', 'solana', 'value', 'Solana', 'SOL', 9, ['solana', 'sol']),
  L('solana/devnet', 'solana', 'test', 'Solana devnet', 'SOL', 9, ['solana-devnet']),
  L('solana/testnet', 'solana', 'test', 'Solana testnet', 'SOL', 9, ['solana-testnet']),
  L('cardano/mainnet', 'cardano', 'value', 'Cardano', 'ADA', 6, ['cardano', 'ada'], { networkId: 1 }),
  L('cardano/preprod', 'cardano', 'test', 'Cardano preprod', 'ADA', 6, ['cardano-preprod'], { networkId: 0 }),
  L('cardano/preview', 'cardano', 'test', 'Cardano preview', 'ADA', 6, ['cardano-preview'], { networkId: 0 }),
];

/** A ledger by id, alias or MDM address; null when unknown. */
export function ledgerById(idOrAlias: string): LedgerDef | null {
  const raw = idOrAlias.trim().toLowerCase();
  const k = raw.startsWith(`${LEDGER_ROOT}/`) ? raw.slice(LEDGER_ROOT.length + 1) : raw;
  return LEDGERS.find((l) => l.id === k || l.aliases.includes(k)) ?? null;
}

/** Whether an XRPL payment network (where the guard is paid) may guard this ledger: test pays for test, mainnet for value. */
export const tierMatches = (paymentNetwork: 'mainnet' | 'testnet' | 'devnet', ledger: LedgerDef): boolean =>
  (paymentNetwork === 'mainnet') === (ledger.tier === 'value');
