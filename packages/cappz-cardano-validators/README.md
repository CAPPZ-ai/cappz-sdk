# cappz-cardano-validators: outflow guard, Level B

Plutus V3 validators, written in Aiken, for the CAPPZ outflow guard on Cardano.

At Level B the ledger itself limits the loss. Someone who steals the guard key
and every operator key still cannot move more than the per-transaction and
per-window caps. This validator enforces those caps, and every node checks it.
Only the recovery keys can lift the caps, and only after a public delay.

- Compiler: Aiken v1.1.24, `plutus = "v3"`
- Standard library: aiken-lang/stdlib v4.0.0
- Built blueprint: `plutus.json` (unapplied, with no parameters filled in)

> **Trust boundary.** These validators have not been audited. Use them on
> testnets only (preview, preprod) until an independent party has audited them.
> No funds on mainnet before that audit.

## Layout

| Path | What it is |
|---|---|
| `validators/outflow_vault.ak` | The spend validator `outflow_vault`, with its unit tests |
| `validators/state_token.ak` | The one-shot minting policy `state_token` for the thread token, with its tests |
| `lib/cappz/outflow_guard.ak` | On-chain types (`Limit`, `Spent`, `StateDatum`, `VaultAction`) and pure helpers |
| `plutus.json` | CIP-57 blueprint produced by `aiken build` |

```sh
aiken check   # run the 37 unit tests
aiken build   # regenerate plutus.json
```

## Schema (fixed, shared with the TypeScript off-chain side)

The spend validator `outflow_vault` takes these parameters, in this order:

1. `guard: VerificationKeyHash`
2. `operators: List<VerificationKeyHash>`
3. `per_spend: Int`
4. `recovery: List<VerificationKeyHash>`
5. `recovery_threshold: Int`
6. `recovery_delay_ms: Int`
7. `destinations: List<PaymentCredential>`. This is the stdlib credential type: `VerificationKey(hash)` = `Constr 0 [B]`, `Script(hash)` = `Constr 1 [B]`.
8. `limits: List<Limit>`, where `Limit = Constr 0 [policy_id: ByteArray, asset_name: ByteArray, per_tx: Int, per_window: Int]`. Lovelace is the empty policy with the empty name.
9. `window_ms: Int`
10. `max_validity_ms: Int`
11. `state_policy: ByteArray`
12. `state_name: ByteArray`

**State UTxO.** It sits at the script address and holds exactly 1 of
`state_policy.state_name`. Its inline datum is
`StateDatum = Constr 0 [window_start: Int, spent: List<Constr 0 [policy: ByteArray, name: ByteArray, amount: Int]>, recovery_requested_at: Option<Int>]`.
An `Option` is encoded as Some = `Constr 0 [x]` and None = `Constr 1 []`.

**Redeemers.** Spend = `Constr 0 []`, RequestRecovery = `Constr 1 []`,
Recover = `Constr 2 []`.

**Other vault UTxOs.** They may have no datum, or any inline datum. The
validator ignores it. Their redeemer must still decode as one of the three
constructors. Use Spend (`d87980`) unless the state input is being recovered.

**Minting policy `state_token`.** It takes these parameters, in this order:

1. `seed: OutputReference`, encoded as `Constr 0 [transaction_id: B, output_index: I]`
2. `token_name: ByteArray`

It mints exactly +1 of `token_name`, and only in the transaction that consumes
`seed`. Burning -1 is always allowed. Any other mint fails. The redeemer is
ignored; use `Constr 0 []`. The resulting policy id is the vault's
`state_policy`, and `token_name` is its `state_name`.

## Canonical `spent` order

`StateDatum.spent` has **exactly one entry for each element of the `limits`
parameter, in the same order as `limits`**:

```
spent[i] = Constr 0 [limits[i].policy_id, limits[i].asset_name, amount_i]
```

The list is never sorted, deduplicated or filtered. An entry stays even when
its amount is 0. When `limits` is empty, `spent` is `[]`. The validator builds
the expected datum and compares it with the output datum as Plutus Data.
Off-chain code has to produce the same list, in the same order, with the same
field values.

Set up the first state UTxO with `window_start` equal to the time the vault is
created, every amount at 0, and `recovery_requested_at = None`. The minting
policy cannot check this datum, because the vault's hash depends on the policy
id. Verify the first state before you fund the vault.

## What the validator enforces

### Several vault inputs in one transaction

The ledger runs `outflow_vault` once for every vault input. Only the **state
input** (the vault input that holds the thread token) checks the whole
transaction. Every other vault input checks only that a state input is spent in
the same transaction: an input whose payment credential is this script and
which holds the thread token.

This is sound for the following reasons:

- The thread token is unique, because `state_token` is one-shot. So a
  transaction contains at most one state input.
- The state input's check adds up **every** input locked by this script and
  **every** output to the vault. The caps therefore apply to the whole
  transaction, however many vault UTxOs it spends.
- A non-state vault input can never be spent unless the state input's check
  runs in the same transaction. That check uses the state input's own
  redeemer: Spend checks the caps, RequestRecovery checks that nothing leaves
  the vault, and Recover is the break-glass path.

The cost per non-state input is a single scan of the inputs.

### "To the vault" and "from the vault"

- An input is **from the vault** when its payment credential is
  `Script(own_hash)`, whatever its stake credential.
- An output is **to the vault** only when its address is exactly the state
  input's address, stake credential included. An output to `Script(own_hash)`
  under a different stake credential counts as an outside output. It then fails
  the destination check, so nobody can redirect the vault's staking rights.
- Vault outputs must not carry a datum hash. If they could, a compromised key
  could lock funds behind a preimage that nobody knows.
- Exactly one vault output holds the thread token. It holds quantity 1 and has
  an inline datum.

### Spend (routine)

1. The transaction has no mint, no certificates, no withdrawals, no votes, no
   proposals and no treasury donation.
2. `extra_signatories` includes `guard`. It also includes at least `per_spend`
   distinct keys from `operators`. The guard never counts as an operator, even
   if it is listed in `operators`.
3. The validity range has a finite lower bound and a finite upper bound, with
   `upper - lower <= max_validity_ms`.
4. Window: if `lower >= window_start + window_ms`, the new `window_start` is
   `lower` and every amount starts again from 0. Otherwise `window_start` stays
   the same.
5. For each asset, net outflow = (sum of vault inputs) − (sum of vault outputs),
   taken over the whole transaction. The thread token nets to 0 because it must
   return to the vault. Any asset with a positive outflow and no `Limit` fails
   the transaction.
6. For each `Limit` in order:
   - outflow must be ≤ `per_tx`;
   - `amount = base + max(outflow, 0)` must be ≤ `per_window`, where `base` is
     0 after a reset and otherwise the old entry at the same position (which
     must name the same asset).
7. Every output that does not go to the vault pays a payment credential listed
   in `destinations`.
8. The new state datum equals
   `StateDatum { window_start, spent, recovery_requested_at: old value }`
   exactly. Operators therefore cannot cancel a pending recovery request.

### RequestRecovery

1. `recovery_threshold >= 1`. A threshold of 0 would let anyone recover, so
   the validator refuses it on-chain.
2. At least `recovery_threshold` distinct `recovery` keys sign.
3. The validity range is bounded in the same way as for Spend. This stops a
   back-dated request from skipping the delay.
4. The state output's datum is the old datum unchanged, except that
   `recovery_requested_at = Some(lower)`.
5. Net outflow is zero for every asset: vault inputs equal vault outputs.
   Outputs outside the vault, such as fee change, are allowed because their
   value does not come from the vault.

### Recover

1. `recovery_threshold >= 1`.
2. At least `recovery_threshold` distinct `recovery` keys sign.
3. `recovery_requested_at = Some(t)`, and the finite lower bound of the
   validity range is at least `t + recovery_delay_ms`.

After that, anything may be spent: this is the break-glass path, and it opens
only after a public delay. A Recover transaction should either spend every
vault UTxO or recreate a state UTxO. Plain vault UTxOs left behind without a
state UTxO cannot be spent.

### Limits of what it bounds

- **Fixed windows.** The windows are fixed, and the lower bound may lag real
  time by up to `max_validity_ms`. Within any span of `window_ms` real time,
  at most about `2 × per_window` can leave the vault, at a window boundary.
  Keep `max_validity_ms` much smaller than `window_ms`; minutes against a day
  is typical.
- **Fees.** A fee paid from vault lovelace counts as lovelace outflow. Fee
  change from a non-vault fee input is an outside output, so it must pay a
  credential in `destinations`. List a dedicated fee wallet there, or pay the
  fee from vault lovelace and add no outside inputs.
- **Recovery keys.** The recovery keys are the root of trust for break-glass
  recovery. The delay gives the owner time to see a request on-chain and react.

## Applying the parameters

Use `aiken blueprint apply` once per parameter, in the order listed above. Each
argument is one parameter, given as hex-encoded CBOR Plutus Data.

**The encoding changes the script hash.** Aiken embeds the CBOR exactly as you
give it. A definite-length list (`83…`) and an indefinite-length list (`9f…ff`)
with the same items produce **different** script hashes. Use the encoding that
Haskell `plutus-core` produces, which most off-chain libraries also use:

- non-empty lists and constructor field arrays are indefinite-length (`9f … ff`);
- empty lists are `80`;
- `Constr i` for i < 7 is tag `121 + i` (`d879` … `d87f`);
- byte strings longer than 64 bytes are chunked.

Off-chain code must always compare the hash it computes with
`aiken blueprint hash` for the same parameters.

### Worked example

This example uses dummy testnet values. Write the results to a copy of
`plutus.json` so that the committed blueprint stays unapplied.

```sh
cp plutus.json applied.json
A="aiken blueprint apply -i applied.json -o applied.json"

# 1. Thread-token policy: seed UTxO bbbb…bb#3, token name "cappz-outflow-state"
$A -m state_token -v state_token d8799f5820bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb03ff
$A -m state_token -v state_token 53636170707a2d6f7574666c6f772d7374617465
aiken blueprint policy -i applied.json -m state_token -v state_token
# -> 03766c0d20228962b3d5d1fd8302ab5d4bcd1df21377018aafdb722d

V="-m outflow_vault -v outflow_vault"
# 1 guard
$A $V 581c11111111111111111111111111111111111111111111111111111111
# 2 operators (3 keys)
$A $V 9f581c22222222222222222222222222222222222222222222222222222201581c22222222222222222222222222222222222222222222222222222202581c22222222222222222222222222222222222222222222222222222203ff
# 3 per_spend = 2
$A $V 02
# 4 recovery (3 keys)
$A $V 9f581c33333333333333333333333333333333333333333333333333333301581c33333333333333333333333333333333333333333333333333333302581c33333333333333333333333333333333333333333333333333333303ff
# 5 recovery_threshold = 2
$A $V 02
# 6 recovery_delay_ms = 172800000 (48 h)
$A $V 1a0a4cb800
# 7 destinations = [VerificationKey(4444…44)]
$A $V 9fd8799f581c44444444444444444444444444444444444444444444444444444444ffff
# 8 limits = [lovelace 100 ADA/tx, 250 ADA/window; 7777…77."USD" 1000/tx, 1500/window]
$A $V 9fd8799f40401a05f5e1001a0ee6b280ffd8799f581c77777777777777777777777777777777777777777777777777777777435553441903e81905dcffff
# 9 window_ms = 86400000 (24 h)
$A $V 1a05265c00
# 10 max_validity_ms = 600000 (10 min)
$A $V 1a000927c0
# 11 state_policy (the policy id from step 1, as a 28-byte bytestring)
$A $V 581c03766c0d20228962b3d5d1fd8302ab5d4bcd1df21377018aafdb722d
# 12 state_name
$A $V 53636170707a2d6f7574666c6f772d7374617465

aiken blueprint hash    -i applied.json $V
# -> 5d45ea6fb870a2ddeba81385ba57c6f216f497c2dfc408d7af242375
aiken blueprint address -i applied.json $V
# -> addr_test1wpw5t6n0hpc29h0t4qfctwjhcmepdayhct0ugzxh4ujzxag8za64e
#    (add --delegated-to <stake address> for a staked vault address;
#     --mainnet only after the audit)
```

The vault address used in practice is the state UTxO's address. Every vault
output must go to that exact address, including its stake part.

## Execution cost

These units come from `aiken check` (Aiken v1.1.24). Each test's total
includes building the fixture, so the table also gives the validator-only
cost: the test total minus a test that builds the same transaction and does
nothing else.

| Scenario | Test total mem / cpu | Validator only (approx.) mem / cpu |
|---|---|---|
| Routine spend, state input (2 vault inputs, 3 outputs, 2 limits) | 827,007 / 262,907,220 | ~649,000 / ~215,000,000 |
| Routine spend, non-state input | 244,441 / 70,804,823 | ~66,000 / ~23,000,000 |
| Spend with window reset | 805,574 / 254,132,535 | ~627,000 / ~207,000,000 |
| Three vault inputs: state check + one non-state check | 826,163 / 270,394,221 | ~698,000 / ~235,000,000 |
| RequestRecovery | 506,565 / 159,929,997 | ~402,000 / ~131,000,000 |
| Recover (state input) | 272,014 / 79,188,033 | ~139,000 / ~43,000,000 |
| `state_token` mint | 44,174 / 14,159,903 | — |

The tests pass already-typed values to the validator. On chain, the script
also has to decode the script context from Data, so real costs are somewhat
higher. They scale with the number of inputs, outputs, limits and
destinations. Check a real transaction with a testnet evaluation before you
choose limits. Each additional non-state vault input costs about one scan of
the inputs. The compiled scripts are 3,876 bytes (`outflow_vault`) and 301 bytes
(`state_token`).
