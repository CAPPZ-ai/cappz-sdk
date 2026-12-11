# Outflow Guard (multi-chain)

Bound what a signing-key or signing-infrastructure compromise can take from hot wallets on several chains, and know within a block when something leaves that shouldn't.

`src/lib/treasury/outflowGuard/`, exported as `@cappz/sdk/outflow` (16.10.0). Edge-node agents: `outflow-guard`, `outflow-watch`, `delegation-exposure` (`packages/cappz-edge-node/agents/outflow.ts`). It extends the XRPL-only [Vault Guard](VAULT_GUARD.md), which keeps working unchanged.

## The problem

A custodian's hot wallets sign whatever its signing system signs. Compromise that system and every chain empties at once. In the incident that prompted this, about USD 6.36 billion left ten chains, most of it in about 20 minutes. On Ethereum, a hot wallet was turned into a sweeper by an EIP-7702 delegation backed by 50 pre-signed authorizations; the other chains sent ordinary signed transfers. Freezes recovered part of it, and the rest was swapped and borrowed against before the freezes could reach it.

Detection doesn't help in time. A limit has to be enforced at the moment of signing, by someone the compromise can't reach.

## What it does

1. **One policy for a group of vaults.** A *group* has offline owner keys (Ed25519) and a quorum. Its policy lists *legs*, one guarded account per chain, each with allowed destinations and, per asset, a per-transaction and a rolling-window cap. An optional **combined budget** caps the value leaving across every leg in the window, at rates the owners declare. Rates expire, and after that only self-spends are co-signed.
2. **A guard on every leg.** On each ledger the vault is set up so the guard's signature is required (table below). The guard's key for a leg is derived from the node's secret, the group, the ledger and the leg id, so it's known before the vault address exists. The guard co-signs only what fits the policy, one decision at a time per group, so two chains can't both use the same room in the budget.
3. **A watch on every leg, every block.** Every transaction from a guarded account must match an approval by its intent hash. Anything else is a signed alert: `unapproved`, a `governance-change` (signers, owners, modules, stake), a `delegation`, or a `gap` (a leg that couldn't be read is never reported as clean).
4. **Containment the owners set in advance.** On the triggers they chose, the guard pauses itself and calls their webhook. Resuming needs a quorum of owners and must name the pause it ends. The guard never moves funds anywhere except back into a vault. Self-spends (consolidating, burning a nonce, rotating inputs to cancel a signature already handed out) are always allowed, capped per window.

| Ledger | The vault | What makes the guard required | Replay and expiry the guard enforces |
|---|---|---|---|
| XRP Ledger | Account with a signer list | Master key off; weights guard 2n+2−k, operators 1, recovery n+1, quorum 2n+2 | Next `Sequence` only; short `LastLedgerSequence` |
| EVM chains | Safe owned by exactly {guard, operators Safe, recovery Safe}, threshold 2, no modules | Standard Safe contracts, no custom contract | The Safe's next nonce only (pre-signed future nonces refused); no delegatecall, refunds or token approvals |
| Bitcoin | Taproot, unspendable internal key | Leaf A: guard + k of n operators. Leaf B: t recovery keys after a relative delay | Only vault inputs via leaf A, SIGHASH_ALL; each input set signed once |
| Solana | SPL Token multisig owning the vault's token accounts | The guard's key repeated as weight (the token program counts a key once per position) | A recent blockhash the guard has seen; durable nonces refused |
| Cardano (A) | Native script address, no stake part | `any[all[guard, atLeast k ops], atLeast t recovery]` | Short TTL; only vault inputs; no certificates, withdrawals, votes or mint |
| Cardano (B) | `outflow_vault` Plutus V3 validator | The validator itself enforces destinations and caps, and requires the guard | As A, plus the state datum update; recovery after a public delay |

On Cardano level B, even the guard key plus every operator key can't exceed the window cap, because the ledger refuses it. Level B must be externally audited before mainnet use; until then the guard refuses Level B legs on mainnet (16.10.3) (see `packages/cappz-cardano-validators/README.md`).

## Quick start (SDK)

```ts
import { ed25519 } from '@noble/curves/ed25519.js';
import { groupIdFor, signPolicy, type OutflowGroupPolicy } from '@cappz/sdk/outflow';

const owners = { keys: ownerPublicKeysHex, quorum: 2 };          // offline keys, not the operators'
const genesis = { owners, salt: crypto.randomUUID() };
const policy: OutflowGroupPolicy = {
  kind: 'cappz-outflow-policy/v2', groupId: await groupIdFor(owners, genesis.salt), genesis, version: 1, owners, windowHours: 24,
  legs: [
    { id: 'xrpl-hot', ledger: 'xrpl/mainnet', account: 'r…', destinations: [{ address: 'r…', label: 'Settlement' }],
      limits: [{ asset: 'native', perTx: '50000000000', perWindow: '200000000000' }], maxFee: '1000', maxValidityAhead: 20,
      setup: { operators: ['r…', 'r…'], recovery: ['r…', 'r…'], perSpend: 1 } },
    { id: 'eth-hot', ledger: 'evm/1', account: '0x… Safe', destinations: [{ address: '0x…', label: 'Settlement' }],
      limits: [{ asset: 'native', perTx: '50000000000000000000', perWindow: '200000000000000000000' }], maxFee: '0', maxValidityAhead: 1,
      setup: { operatorsSafe: '0x…', recoverySafe: '0x…' } },
  ],
  combined: { unit: 'usd', perWindow: '2000000', ratesExpireAt: '2027-01-31T00:00:00Z',
    rates: [{ asset: 'xrpl/mainnet:native', price: '3', decimals: 6 }, { asset: 'evm/1:native', price: '5000', decimals: 18 }] },
  containment: { triggers: ['unapproved', 'delegation', 'governance-change'], webhook: 'https://ops.example/suspend-withdrawals' },
};
const signed = { policy, signatures: [signPolicy(policy, ownerSecret1), signPolicy(policy, ownerSecret2)] };
```

Then, against a node that offers the guard:

1. `POST /agents/outflow-guard/setup {"policy": …}` returns each leg's guard identity and the exact setup for its ledger.
2. Set each vault up, and check `GET /agents/outflow-guard/status/<groupId>` until every leg shows `guard-load-bearing`.
3. `cappz-market hire <node>/agents/outflow-guard --input '{"policy": <signed>, "alertUrl": "https://…"}'`, priced per leg.
4. For each transaction: `POST /agents/outflow-guard/cosign/<groupId> {"leg": "<legId>", "unsigned": …}` returns the guard's signature. Add the operators' signatures and submit.

## Policy changes and owners

- **Version 1** is signed by a quorum of the genesis owners.
- **An amendment** is `version + 1`, names the hash of the policy it replaces in `amends`, and is signed by a quorum of the **current** owners. A stolen online key can't loosen a policy or add an owner.
- **Re-sending the current policy** renews it.
- **Pause and resume.** One owner signature pauses (`signControl`); resuming needs the quorum and names the pause. The state is replayed from these records, never kept as a flag.

## Refusal reasons (core)

| Code | Meaning |
|---|---|
| `destination-not-allowed`, `destination-tag` | Not on the leg's list, or the wrong tag |
| `asset-not-allowed` | No limit for this asset, so it is never paid out |
| `over-tx-cap`, `over-window-cap` | Over the leg's per-transaction or rolling-window cap |
| `over-combined-cap` | Across every leg, the window would exceed the combined budget |
| `rates-expired`, `no-rate` | Declared rates expired, or an asset has no rate |
| `fee-over-cap` | Fee over the leg's cap |
| `self-spend-cap`, `self-with-outputs` | Too many self-spends this window, or a "self-spend" that pays out |
| `guard-paused` | A trigger fired or an owner paused. A quorum must resume |
| `wrong-account` | Not the guarded account |

Each ledger adds its own structural reasons: XRPL `sequence-gap`, `no-expiry`; EVM `nonce-gap`, `delegatecall`, `refund-fields`, `token-approval`; Bitcoin `foreign-input`, `wrong-leaf`, `sighash`, `inputs-already-approved`; Solana `durable-nonce`, `blockhash-unknown`, `address-lookup-table`; Cardano `no-expiry`, `mint`, `stake-or-governance`, `state-datum`.

## EIP-7702 and the signing system

- **`evaluateSigningRequest` (SDK).** A filter a custodian puts in front of its own HSM or MPC signer. It refuses set-code transactions and authorizations (a governance change, never a withdrawal), `chainId = 0` authorizations, transaction or authorization nonces other than the account's current one (pre-signing ahead is the attack pattern), raw 32-byte hashes (an authorization digest or a SafeTx hash can't be told apart from anything else), Permit and Permit2 typed data, token approvals, and disguised authorization digests. It only helps if it runs outside the host that might be compromised, in HSM firmware or as a co-signer. On the same host it is advisory.
- **`delegation-exposure` agent / `delegationExposure` (SDK).** Per EVM address: an installed delegation (`0xef0100‖address`, known or unknown target), funds in an EOA (which no co-signer can protect), and ERC-20 or Permit2 allowances to spenders not on the list. Incomplete reads are `unknown`.
- **What no tool can see.** An authorization signed but never used is invisible until it's used. The defence is to keep funds out of EOAs.

## Running it on an edge node

Set in `node.env` / `agents.env`:

| Variable | Meaning |
|---|---|
| `CAPPZ_OUTFLOW_GUARD_SECRET` | 32 random bytes (hex). Guard keys derive from it. **Back it up**: losing it freezes routine outflows until the owners' recovery path replaces the guard |
| `CAPPZ_LEDGER_RPC_<LEDGER>` | Endpoint per ledger, e.g. `CAPPZ_LEDGER_RPC_EVM_1` (JSON-RPC), `CAPPZ_LEDGER_RPC_BITCOIN_MAINNET` (Esplora REST), `CAPPZ_LEDGER_RPC_SOLANA_MAINNET` (JSON-RPC), `CAPPZ_LEDGER_RPC_CARDANO_MAINNET` (Koios REST). XRPL uses the node's usual servers. Use your own nodes where you can |
| `CAPPZ_LEDGER_AUTH_<LEDGER>` | Optional bearer token for that endpoint |
| `CAPPZ_OUTFLOW_GUARD_PRICE_XRP_PER_LEG`, `CAPPZ_OUTFLOW_GUARD_DAYS` | Default 10 XRP per leg per 30 days |
| `CAPPZ_OUTFLOW_WATCH_PRICE_XRP_PER_LEG_DAY` | Default 0.1 XRP |
| `CAPPZ_DELEGATION_EXPOSURE_PRICE_XRP` | Default 1 XRP |

A testnet instance guards test networks only, and a mainnet instance value networks only. Run the guard on infrastructure and under people separate from the operators it checks. If one breach reaches both, the guard adds nothing.

## Trust boundaries

- **The worst case is the window cap.** A thief with the guard key and k operator keys can move one window's caps to allowed destinations. `worstCaseLossV2` reports the caps per leg, their sum, and the combined cap.
- **The combined budget is enforced by the guard, not by the ledgers.** Each leg's cap is enforced on its own ledger (Cardano level B) or by the guard (the others).
- **Funds outside the vaults stay exposed.** That includes EOAs, exchange hot buffers and stake keys outside the policy.
- **Cardano level B depends on its validator.** It must be audited before mainnet use. The node checks the script hash and that the guard key is embedded, but it does not re-derive the declared parameters.
