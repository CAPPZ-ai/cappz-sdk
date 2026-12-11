---
name: securing-hot-wallets
description: Protects exchange, custodian and treasury hot wallets on the XRP Ledger, EVM chains, Bitcoin, Solana and Cardano against a signing-key or signing-infrastructure compromise with the CAPPZ multi-chain outflow guard — an independent co-signer that signs only inside the owners' policy (allowed destinations, per-chain and combined rolling-window caps, next nonce or unspent inputs only, no EIP-7702 delegation, durable nonce or change of control) — plus a per-block outflow watch and an EIP-7702 delegation exposure report. Triages the signing paths, recommends contain → reconcile → guard in shadow → enforce per chain, writes the policy from the owner's numbers (never invented), and responds to guard alerts. Use when asked how to stop a hot wallet drain, after an exchange hack, about EIP-7702 sweepers or pre-signed authorizations, to rate-limit withdrawals across chains, to add a co-signer to Safes, Taproot, Solana or Cardano vaults, or when a guard alert fires.
---

# Securing hot wallets

When a custodian's signing system is compromised, every wallet it can sign for can be emptied, on every chain, within minutes. Monitoring alone reports the theft only after it has happened. The CAPPZ outflow guard makes a second, independent signature necessary, and that signer applies the owners' limits. So whatever a compromise reaches, at most one window's cap can leave, across all chains together.

Guide with every format and command: [docs/OUTFLOW_GUARD.md](../../docs/OUTFLOW_GUARD.md). Edge-node agents: `outflow-guard`, `outflow-watch`, `delegation-exposure` (`/agents/<name>/SKILL.md` on any node that offers them).

**Prerequisites** (say so if missing): `cappz-market` (Node 20+) to hire agents; the SDK (`@cappz/sdk/marketplace`) to write and sign policies; offline owner keys (Ed25519) held by people who are not the operators.

## What is the person asking?

| They say | Do |
|---|---|
| "We were hacked / funds are leaving" | §1 Contain first. Then §2 to find which signing paths are still open |
| "How do we stop this happening to us?" | §2 triage, §3 policy, §4 rollout |
| "Are our EOAs exposed to EIP-7702?" | Hire `delegation-exposure` and read the states (§5) |
| "A guard alert fired" | §6 |

## 1. Contain (minutes count)

1. **Stop new signatures at the source.** Suspend withdrawals in the custodian's own system, and take the compromised signing hosts offline.
2. **Pause every guard group.** One owner signature does it: `POST /agents/outflow-guard/control/<groupId>` with a `pause` record. A paused guard co-signs nothing.
3. **Cancel signatures that are already out.** Bitcoin and Cardano: spend the affected inputs back to the vault. EVM: burn the Safe's next nonce with a self-call. Solana: wait about 90 s for the blockhash to expire. XRPL: wait for `LastLedgerSequence` to pass. The guard always co-signs self-spends (they're capped per window), so this works even while it's paused.
4. **Hand the evidence over.** Give the signed `OutflowUnapproved` records (txid, outputs, time) to issuers who can freeze funds, to exchanges, and to tracing firms. They're signed by a third party and anyone can check them offline.

Never move funds to a "safe address" a message or chat suggests. The guard can't do that either: by design it moves funds only back into a vault.

## 2. Triage the signing paths

Mark each answer **fact** (seen in config, logs or on the ledger), **inference** or **unknown**. Ask about unknowns, never fill them in.

| Ask | Why |
|---|---|
| Which chains and accounts hold hot funds, and how much? | These become the legs. Funds in EVM EOAs can't be guarded at all, only moved |
| What signs today (HSM, MPC, multisig)? Who operates it, and where? | The guard must run under different people and on different infrastructure |
| Can any key or service sign alone? | That path bypasses everything. Each leg's setup must close it |
| What do daily outflows look like, per chain and in total? | Sets the caps. Use the owner's numbers, never invent them |
| Who holds the recovery keys? Offline, and how many? | They become the owner keys. A quorum signs every policy change and every resume |

## 3. Write the policy

- **Legs.** One per guarded account: `xrpl/*`, `evm/<chainId>` (Safe), `bitcoin/*` (Taproot), `solana/*` (SPL multisig), `cardano/*` (level A native script, or level B validator).
- **Per leg.** Destinations (exact addresses, tags where needed) and, per asset, `perTx` and `perWindow` in base units.
- **Combined budget.** Optional, but strongly advised when there are several chains. A cap in one reference unit across all legs, with declared rates that are conservative and expire.
- **Containment.** Which findings pause the guard (default: unapproved, delegation, governance change; add `gap` for the strictest setting), plus the owners' webhook.
- **Owner keys.** Owners sign version 1. Every later change is an amendment signed by a quorum of the current owners.

## 4. Roll out each leg

1. `POST /agents/outflow-guard/setup` with the policy returns each leg's guard and the exact setup for its ledger.
2. Shadow first. Hire the guard and have operators request co-signatures while their existing signing path still works. Compare its decisions with what you actually send.
3. Make the guard load-bearing: set each vault up exactly as returned. `GET /agents/outflow-guard/status/<groupId>` must show `guard-load-bearing` for every leg.
4. Move hot balances into the guarded vaults. Keep only a working buffer anywhere else.

## 5. EIP-7702 exposure

`delegation-exposure` reports one state per address:
- **`delegated-unknown-target`:** treat it as compromised.
- **`funds-in-eoa`:** move the funds into a guarded Safe.
- **`unknown`:** not safe. Retry.

An authorization that was signed but never used is invisible until someone uses it, so the only defence is to keep funds out of EOAs. For the signing system itself, `evaluateSigningRequest` (SDK) refuses set-code transactions, authorizations, `chainId 0`, out-of-order nonces, blind hashes and token approvals. It only helps when it runs outside the host that might be compromised.

## 6. When an alert fires

| Record | Meaning | Do |
|---|---|---|
| `OutflowUnapproved` | Something left without the guard's approval | §1 now. Then find the path: the setup isn't load-bearing, or keys leaked |
| `OutflowGovernanceChange` | Signers, owners, modules or stake changed | Confirm it was a recovery-quorum change. If not, §1 |
| `OutflowDelegationDetected` | A delegate or token delegate appeared | §1 for that account |
| `OutflowWatchGap` | A chain couldn't be read | Not "clean". Check the node's endpoint for that chain |
| `OutflowGuardPaused` | A trigger fired | Investigate, then a quorum of owners resumes it, naming that pause |

## What it does not do

- **It bounds the loss, it doesn't prevent the breach.** A thief holding the guard key and k operator keys can still send one window's cap to allowed destinations.
- **It doesn't trace or recover funds.** Use the signed alerts as evidence for those who can freeze or trace.
- **Cardano level B depends on its validator.** It needs an external audit before mainnet.
