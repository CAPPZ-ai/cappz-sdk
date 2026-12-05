/**
 * COPE node crystallized. Node ID: v16-07-00-allow-token-escrow.
 * Provenance: m/44'/144'/100'/principles/cope/v1#marketplace
 *
 * Print the unsigned AccountSet that lets an issued token be escrowed on the
 * XRPL (asfAllowTrustLineLocking, 17) — for the issuer to sign in its own
 * wallet (Xaman or any XRPL wallet). This tool holds no seed, signs nothing and
 * submits nothing; it only reads the issuer's account (public) to show the
 * current state. It prints first whether the change is reversible.
 *
 *   npx vite-node tools/allow-token-escrow.ts -- --issuer rXXXX [--network testnet|devnet|mainnet] [--clear]
 *   npx vite-node tools/allow-token-escrow.ts -- --asset CAPPZ --network mainnet
 *
 * After the issuer signs and submits it, deals formed in the token escrow each
 * stage on the ledger (marketplace rail `ledger-escrow`); deals formed earlier
 * keep the rail they formed on.
 */
import { isValidClassicAddress } from 'xrpl';
import { xrplRpc } from '../src/lib/xrpl/xrplRpc';
import type { XrplNetwork } from '../src/lib/xrpl/ledgerCheck';
import { LSF_ALLOW_TRUST_LINE_LOCKING, PARITY_TRANSFER_RATE, TOKEN_ESCROW_FLAG_REVERSIBILITY, prepareAllowTrustLineLocking } from '../src/lib/marketplace/tokenEscrow';
import { issuedTokenFor, resolvePaymentAsset } from '../src/lib/marketplace/paymentAssets';

const arg = (k: string): string | undefined => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : undefined; };
const network = (arg('network') ?? 'testnet') as XrplNetwork;
const clear = process.argv.includes('--clear');

async function main() {
  if (!['testnet', 'devnet', 'mainnet'].includes(network)) throw new Error('--network is testnet, devnet or mainnet.');
  const assetKey = arg('asset');
  const asset = assetKey ? resolvePaymentAsset(assetKey) : null;
  if (assetKey && (!asset || asset.kind !== 'issued')) throw new Error(`--asset ${assetKey} is not an issued token in the payment-asset registry.`);
  const issuer = arg('issuer') ?? (asset ? issuedTokenFor(asset.code, network).issuer : undefined);
  if (!issuer || !isValidClassicAddress(issuer)) throw new Error('Give --issuer <classic address> (or --asset CAPPZ).');

  console.log('Is this change reversible?');
  console.log(`  ${TOKEN_ESCROW_FLAG_REVERSIBILITY}\n`);

  let current = 'unknown (the account could not be read)';
  try {
    const r = await xrplRpc<{ account_data: Record<string, unknown>; ledger_index?: number }>(network, 'account_info', { account: issuer, ledger_index: 'validated' });
    const flags = Number(r.account_data.Flags ?? 0); const rate = Number(r.account_data.TransferRate ?? 0);
    current = `${flags & LSF_ALLOW_TRUST_LINE_LOCKING ? 'ON' : 'OFF'} (validated ledger ${r.ledger_index ?? '?'}); transfer fee: ${rate === 0 || rate === PARITY_TRANSFER_RATE ? 'none' : `${((rate / PARITY_TRANSFER_RATE - 1) * 100).toFixed(4)}% — marketplace deals stay stage-by-stage while a transfer fee is set`}`;
  } catch (e) { current = `unknown (${(e as Error).message})`; }
  console.log(`Issuer ${issuer} on ${network}: trust-line locking is ${current}.\n`);

  const tx = prepareAllowTrustLineLocking(issuer, clear);
  console.log(`Unsigned AccountSet to ${clear ? 'STOP' : 'ALLOW'} trust-line locking (sign it in the issuer's own wallet; the wallet fills Fee and Sequence):`);
  console.log(JSON.stringify(tx, null, 2));
  console.log(`\nNothing was signed or submitted. ${network === 'mainnet' ? 'This is MAINNET: check the Account is the issuer before signing.' : ''}`.trimEnd());
  console.log(clear
    ? 'Effect: no NEW escrows of this token; escrows already open still finish or cancel. Deals formed later are paid stage by stage.'
    : 'Effect: anyone holding the token (never the issuer itself) can escrow it; marketplace deals formed after this escrow each stage on the ledger.');
}

main().catch((e) => { console.error((e as Error).message); process.exit(1); });
