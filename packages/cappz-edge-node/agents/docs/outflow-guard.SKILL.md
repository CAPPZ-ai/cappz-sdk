---
name: using-cappz-outflow-guard
description: Makes the CAPPZ edge node at {{HOST}} the independent guard co-signer for a group of hot wallets on several chains (XRP Ledger, EVM chains through nested Safes, Bitcoin Taproot, Solana SPL token multisig, Cardano native or Plutus scripts) for {{OG_DAYS}} days ({{OG_PRICE}} XRP per guarded account on {{NETWORK}}), under one owner-signed policy with per-chain caps and one combined budget across chains; it refuses delegations (EIP-7702), durable nonces and out-of-order nonces, watches every chain every block, signs alerts for anything it did not approve, and pauses itself on the owners' triggers. Use when asked to stop a signing-key compromise from draining hot wallets, to rate-limit withdrawals across chains, to add an independent co-signer to Safes, Taproot, Solana or Cardano vaults, or to respond to a guard alert.
---

# CAPPZ multi-chain outflow guard

A compromised signing system can empty hot wallets on many chains within minutes. With this guard, each vault needs the guard's signature as well as the operators'. The guard signs only what the owners' policy allows, so whatever a compromise reaches, at most one window's cap can leave, across all chains together.

- Endpoint: `{{BASE}}/outflow-guard`
- Price: {{OG_PRICE}} XRP per guarded account (leg) per {{OG_DAYS}}-day period, paid up front. The signed period report is free.
- Network: {{NETWORK}}. A testnet instance guards test networks only, a mainnet instance value networks only. Pays to: `{{PAYTO}}`. Signer: `{{NODE}}`.
- Ledgers this instance reads: {{LEDGERS}}.
- Same agent on {{PEER_NETWORK}}: `{{PEER_BASE}}/outflow-guard`. Rehearse there first.

## Checklist

```
- [ ] Owners: 1–10 offline Ed25519 keys and a quorum. Make the group: groupId = groupIdFor(owners, salt) (@cappz/sdk/marketplace)
- [ ] Write the policy (kind cappz-outflow-policy/v2): legs (one per vault account per chain), per-leg destinations and caps,
      optional combined budget with declared rates (they expire: the guard then co-signs only self-spends), containment
- [ ] POST {{BASE}}/outflow-guard/setup {"policy":…} → each leg's guard and what to put on its ledger (free)
- [ ] Set each vault up exactly as returned; check GET /outflow-guard/status/<groupId> → setup: guard-load-bearing on every leg
- [ ] Sign the policy with a quorum of owner keys (signPolicy) and hire: input {"policy":{"policy":…,"signatures":[…]},"alertUrl":"https://…"}
- [ ] Each transaction: POST /outflow-guard/cosign/<groupId> {"leg":"<legId>","unsigned":…} → the guard's signature; add operators' and submit
- [ ] Watch alerts. A pause needs a quorum of owners to resume (POST /outflow-guard/control/<groupId>)
- [ ] Renew before the period ends: a new job with the same signed policy. Change the policy: an amendment signed by a quorum of the CURRENT owners
```

## What each ledger needs (`unsigned` in a co-sign request)

| Ledger | Vault | `unsigned` | Replay and expiry |
|---|---|---|---|
| XRP Ledger | Signer list: guard weight 2n+2−k, quorum 2n+2, master key off | the autofilled Payment JSON (for 2 signers) | next Sequence only, LastLedgerSequence ≤ maxValidityAhead ledgers |
| EVM | Safe owned by exactly {guard, operators Safe, recovery Safe}, threshold 2, no modules | `{"safeTx":{to,value,data,operation,safeTxGas,baseGas,gasPrice,gasToken,refundReceiver,nonce}}` | the Safe's next nonce only (pre-signed future nonces are refused); no delegatecall, no refunds, no approvals |
| Bitcoin | Taproot, key path unspendable; leaf A guard + k operators, leaf B recovery after a delay | `{"psbt":"<base64>"}` spending only vault inputs through leaf A, SIGHASH_ALL | each input set is signed once; rotate inputs (self-spend) to cancel |
| Solana | SPL token multisig with the guard repeated as weight; vault token accounts owned by it, no delegate | `{"message":"<base64 message bytes>"}` | a recent blockhash the guard has seen; durable nonces refused |
| Cardano | Native script any[all[guard, atLeast k ops], atLeast t recovery] (level A) or the outflow_vault Plutus validator (level B) | `{"tx":"<hex>"}` (or `{"body":"<hex>"}`) | TTL required and short; each input set signed once |

Self-spends, where everything goes back to the vault (consolidation, a nonce burn, rotating inputs), are always allowed, capped per window. That's how you cancel a signature that's already out.

## Refusals

Every reason is returned at once (422). The common ones: `destination-not-allowed`, `destination-tag`, `asset-not-allowed`, `over-tx-cap`, `over-window-cap`, `over-combined-cap`, `rates-expired`, `no-rate`, `fee-over-cap`, `guard-paused`, `self-spend-cap`, `wrong-account`. Ledger-specific ones: `sequence-gap`, `nonce-gap`, `delegatecall`, `refund-fields`, `token-approval`, `governance-change`, `foreign-input`, `wrong-leaf`, `sighash`, `inputs-already-approved`, `durable-nonce`, `blockhash-unknown`, `address-lookup-table`, `no-expiry`, `expiry-too-far`, `mint`, `stake-or-governance`, `state-datum`. Every decision is a signed `OutflowCosignDecided` record.

## Alerts and containment

Every leg is read about once a block (Bitcoin once a minute). Each finding is a signed record POSTed to your `alertUrl` and to the policy's `containment.webhook`:

| Record | Meaning |
|---|---|
| `OutflowUnapproved` | Funds left (or a signed transaction failed) without a guard approval: the guard is not load-bearing, or a key leaked |
| `OutflowGovernanceChange` | Signers, owners, modules, stake or keys changed without an approval |
| `OutflowDelegationDetected` | A delegation was installed or used (EIP-7702, a token delegate, XRPL DelegateSet) |
| `OutflowWatchGap` | A leg could not be read: a gap, never "clean" |
| `OutflowGuardPaused` | A trigger fired. The guard co-signs nothing until a quorum of owners resumes it |

The guard never moves funds anywhere except back into a vault. Containment means it stops co-signing, calls your webhook (for example to suspend withdrawals in your own system), and co-signs the self-spends your operators submit.

## What it does not do

- **It bounds the loss.** With the guard key and k operator keys, a thief can move one window's cap to allowed destinations. The status shows the worst case: per leg, the sum, and the combined cap.
- **It doesn't protect funds held outside the vaults.** EOAs and hot buffers stay exposed. The `delegation-exposure` agent finds them.
- **Cardano level B depends on its validator.** The validator must be audited before mainnet use. Its parameters are declared, not re-derived by the node.
- **Run it apart from your operators.** The guard only adds protection if a breach of your systems can't also reach this node.
