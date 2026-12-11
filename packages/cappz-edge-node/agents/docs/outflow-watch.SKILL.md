---
name: using-cappz-outflow-watch
description: Hires the CAPPZ edge node at {{HOST}} to watch hot wallets on the XRP Ledger, EVM chains, Bitcoin, Solana and Cardano every block for 1–90 days ({{OW_PRICE}} XRP per account per day on {{NETWORK}}) and sign an alert within a block for any outflow outside a declared allowlist and caps or not announced in the owner's signed feed, any change of control, any delegation (EIP-7702, token delegates) and any gap in what the node could read. Read-only; no keys. Use when asked to monitor exchange or treasury wallets for a drain, to detect EIP-7702 delegations or signer changes, or to get independent signed evidence of when funds left.
---

# CAPPZ per-block outflow watch

A drain moves fast. This agent reads each watched account about once a block and signs a record the moment something leaves that shouldn't have. It holds no keys and can't stop a transfer: it reports one. To stop transfers, use the `outflow-guard` agent.

- Endpoint: `{{BASE}}/outflow-watch`
- Price: {{OW_PRICE}} XRP per account per day, paid up front (accounts × days). The signed report at the end is free.
- Network: {{NETWORK}}. Ledgers this instance reads: {{LEDGERS}}. Pays to: `{{PAYTO}}`. Signer: `{{NODE}}`.

## Input

```json
{
  "legs": [
    { "id": "eth-hot", "ledger": "evm/11155111", "account": "0x…",
      "destinations": [{ "address": "0x…", "label": "Settlement desk" }],
      "limits": [{ "asset": "native", "perTx": "1000000000000000000", "perWindow": "5000000000000000000" }] },
    { "id": "sol-hot", "ledger": "solana/devnet", "account": "<multisig or owner>", "setup": { "tokenAccounts": [{ "address": "…", "mint": "…" }] } }
  ],
  "days": 7,
  "windowHours": 24,
  "alertUrl": "https://… (signed alerts)",
  "feedKey": "<Ed25519 public key hex, optional: announce your own outflows>"
}
```

Amounts are in each ledger's base units (wei, sats, lamports or token base units, lovelace, drops). With neither `destinations`, `limits` nor a `feedKey`, only changes of control, delegations and gaps are reported.

## What is reported

| Record | When |
|---|---|
| `OutflowOutsideBaseline` | An outflow to a destination not on the list, or over a cap. Or, with a feedKey, an outflow not announced |
| `OutflowGovernanceChange` | Signers, owners, modules, stake or keys changed |
| `OutflowDelegationDetected` | An EIP-7702 delegation, token delegate or XRPL DelegateSet |
| `OutflowWatchGap` | The account could not be read: a gap, never "clean" |

Announce your own outflows before you submit them (optional): `POST {{BASE}}/outflow-watch/feed/<jobId>` with `{"entries":[{"legId","intentHash"}],"signature"}`. The signature is Ed25519 by `feedKey` over `cappz-outflow-feed/v1\n` + the canonical JSON of `entries`. The intent hash is the one the SDK's adapter computes for the transaction (`parse(...).intentHash`).

Status (free): `GET {{BASE}}/outflow-watch/status/<jobId>`. Report: `GET /jobs/<id>/stages/1/result` after the period.
