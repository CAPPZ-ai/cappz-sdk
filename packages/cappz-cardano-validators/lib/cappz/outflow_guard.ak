//// CAPPZ outflow guard (Level B): shared types and pure helpers for the
//// `outflow_vault` spend validator.
////
//// The on-chain encoding of every type below is fixed by the off-chain schema
//// (TypeScript side). Do not reorder fields or constructors.

use aiken/collection/list
use aiken/crypto.{VerificationKeyHash}
use aiken/interval.{Finite, Interval}
use cardano/address.{Address, Script}
use cardano/assets.{Assets}
use cardano/transaction.{DatumHash, InlineDatum, Input, Output}

/// Per-asset cap. Lovelace is `policy_id = #""`, `asset_name = #""`.
/// Encoding: Constr 0 [policy_id, asset_name, per_tx, per_window].
pub type Limit {
  policy_id: ByteArray,
  asset_name: ByteArray,
  per_tx: Int,
  per_window: Int,
}

/// Amount of one limited asset already spent in the current window.
/// Encoding: Constr 0 [policy, name, amount].
pub type Spent {
  policy: ByteArray,
  name: ByteArray,
  amount: Int,
}

/// Inline datum of the state UTxO.
/// Encoding: Constr 0 [window_start, spent, recovery_requested_at].
///
/// `spent` lists exactly the assets of the `limits` parameter, in the same
/// order as `limits` (one entry per Limit, same policy/name, no sorting).
pub type StateDatum {
  window_start: Int,
  spent: List<Spent>,
  recovery_requested_at: Option<Int>,
}

/// Spend redeemer. Encoding: Spend = Constr 0 [], RequestRecovery = Constr 1 [],
/// Recover = Constr 2 [].
pub type VaultAction {
  Spend
  RequestRecovery
  Recover
}

/// Finite lower and upper validity bounds, with `upper - lower <= max_ms`.
/// Fails when either bound is infinite or the range is wider than allowed.
pub fn bounded_validity(range: Interval, max_ms: Int) -> (Int, Int) {
  expect Finite(lower) = range.lower_bound.bound_type
  expect Finite(upper) = range.upper_bound.bound_type
  expect upper - lower <= max_ms
  (lower, upper)
}

/// Finite lower bound of the validity range (the latest time the ledger
/// guarantees has already passed).
pub fn finite_lower(range: Interval) -> Int {
  expect Finite(lower) = range.lower_bound.bound_type
  lower
}

/// Number of distinct `signers` (the ledger delivers extra_signatories as a
/// set: sorted, no duplicates) that appear in `keys` and are not `excluded`.
pub fn count_signers(
  signers: List<VerificationKeyHash>,
  keys: List<VerificationKeyHash>,
  excluded: Option<VerificationKeyHash>,
) -> Int {
  list.count(
    signers,
    fn(s) {
      when excluded is {
        Some(x) -> s != x && list.has(keys, s)
        None -> list.has(keys, s)
      }
    },
  )
}

/// Sum of the values of every input locked by the script `own_hash`
/// (payment credential match, whatever the stake credential).
pub fn vault_inputs_value(inputs: List<Input>, own_hash: ByteArray) -> Assets {
  list.foldl(
    inputs,
    assets.zero,
    fn(input, acc) {
      when input.output.address.payment_credential is {
        Script(h) ->
          if h == own_hash {
            assets.merge(acc, input.output.value)
          } else {
            acc
          }
        _ -> acc
      }
    },
  )
}

/// Single pass over the outputs.
///
/// - An output is "to the vault" only when its full address equals
///   `vault_address` (the state UTxO's address). Such outputs must not carry a
///   datum hash (it could make them unspendable); their values are summed.
/// - Exactly one vault output must hold the thread token, with quantity 1 and
///   an inline datum; that datum is returned.
/// - When `check_destinations` is set, every other output must pay a payment
///   credential listed in `destinations`.
pub fn scan_outputs(
  outputs: List<Output>,
  vault_address: Address,
  state_policy: ByteArray,
  state_name: ByteArray,
  destinations: List<address.PaymentCredential>,
  check_destinations: Bool,
) -> (Assets, Data) {
  let (value, state) = list.foldl(
    outputs,
    (assets.zero, None),
    fn(output, acc) {
      let (sum, found) = acc
      if output.address == vault_address {
        expect
          when output.datum is {
            DatumHash(_) -> False
            _ -> True
          }
        let token = assets.quantity_of(output.value, state_policy, state_name)
        if token == 0 {
          (assets.merge(sum, output.value), found)
        } else {
          expect None = found
          expect token == 1
          expect InlineDatum(d) = output.datum
          (assets.merge(sum, output.value), Some(d))
        }
      } else {
        expect
          !check_destinations || list.has(
            destinations,
            output.address.payment_credential,
          )
        acc
      }
    },
  )
  expect Some(datum) = state
  (value, datum)
}

/// Every asset with a positive net outflow must have a Limit.
pub fn all_outflows_limited(net: Assets, limits: List<Limit>) -> Bool {
  list.all(
    assets.flatten(net),
    fn(entry) {
      let (p, n, q) = entry
      q <= 0 || list.any(
        limits,
        fn(l) { l.policy_id == p && l.asset_name == n },
      )
    },
  )
}

/// The `spent` list of the next state, in `limits` order.
///
/// For each Limit: outflow = net quantity (vault inputs minus vault outputs),
/// outflow <= per_tx, amount = base + max(outflow, 0) <= per_window, where
/// base = 0 after a window reset, otherwise the matching entry of `old`
/// (which must list the same asset at the same position).
pub fn next_spent(
  limits: List<Limit>,
  old: List<Spent>,
  reset: Bool,
  net: Assets,
) -> List<Spent> {
  when limits is {
    [] -> {
      expect reset || old == []
      []
    }
    [l, ..rest] -> {
      let outflow = assets.quantity_of(net, l.policy_id, l.asset_name)
      expect outflow <= l.per_tx
      let (base, old_rest) = if reset {
        (0, old)
      } else {
        expect [o, ..os] = old
        expect o.policy == l.policy_id && o.name == l.asset_name
        (o.amount, os)
      }
      let amount = if outflow > 0 {
        base + outflow
      } else {
        base
      }
      expect amount <= l.per_window
      [
        Spent { policy: l.policy_id, name: l.asset_name, amount },
        ..next_spent(rest, old_rest, reset, net)
      ]
    }
  }
}
