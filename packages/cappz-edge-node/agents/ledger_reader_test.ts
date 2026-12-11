/**
 * The paid agents' payment reader over JSON-RPC (16.10.1): falls back to the next server when one times out or fails,
 * returns validated Payments to the account only, and reports a missing transaction like the WebSocket reader did.
 * Run: deno test --config deno.json --allow-env packages/cappz-edge-node/agents/ledger_reader_test.ts
 */
import { rpcLedgerReader, XRPL_RPC } from './ledgerKeyz.ts';

const eq = (a: unknown, b: unknown, what: string) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${what}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); };
const ME = 'rhszv2Ghe8NbqPDmmdJvJ4Cq2E3hjfYnYh';
const HASH = 'AB'.repeat(32);

Deno.test('rpcLedgerReader: falls back, filters payments to the account, reports missing transactions', async () => {
  const real = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = (async (u: string | URL | Request, init?: RequestInit) => {
    const url = String(u); calls.push(url);
    if (url === XRPL_RPC.testnet[0]) throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    const { method, params } = JSON.parse(String(init?.body));
    if (method === 'account_tx') return Response.json({ result: { status: 'success', transactions: [
      { hash: 'P1', validated: true, ledger_index: 10, tx_json: { TransactionType: 'Payment', Account: 'rPayer', Destination: ME, DestinationTag: 7 }, meta: { TransactionResult: 'tesSUCCESS', delivered_amount: '1000000' } },
      { hash: 'P2', validated: true, ledger_index: 9, tx_json: { TransactionType: 'Payment', Account: ME, Destination: 'rElse' }, meta: { TransactionResult: 'tesSUCCESS', delivered_amount: '5' } },
      { hash: 'O1', validated: true, ledger_index: 8, tx_json: { TransactionType: 'OfferCreate', Account: ME }, meta: { TransactionResult: 'tesSUCCESS' } },
    ] } });
    if (method === 'tx' && params[0].transaction === HASH) return Response.json({ result: { status: 'error', error: 'txnNotFound', error_message: 'Transaction not found.' } });
    throw new Error(`unexpected ${method}`);
  }) as typeof fetch;
  try {
    eq(XRPL_RPC.testnet.length >= 2, true, 'testnet has a fallback server');
    const got = await rpcLedgerReader.incoming('testnet', ME);
    eq(got.map((t) => [t.hash, t.deliveredDrops, t.destinationTag]), [['P1', '1000000', 7]], 'only payments to the account');
    eq(calls.slice(0, 2), [XRPL_RPC.testnet[0], XRPL_RPC.testnet[1]], 'the first server timed out, the second answered');
    let msg = '';
    try { await rpcLedgerReader.tx('testnet', HASH); } catch (e) { msg = (e as Error).message; }
    eq(msg, 'Transaction not found on this network.', 'a missing transaction is reported as before');
    let bad = '';
    try { await rpcLedgerReader.tx('testnet', 'nothex'); } catch (e) { bad = (e as Error).message; }
    eq(/64 hex/.test(bad), true, 'a malformed hash is refused before any call');
  } finally { globalThis.fetch = real; }
});
