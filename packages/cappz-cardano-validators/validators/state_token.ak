//// One-shot minting policy for the outflow guard's thread token.
////
//// Parameters, in order: 1 seed: OutputReference, 2 token_name: ByteArray.
//// Minting is allowed only as exactly +1 of `token_name` under this policy, in
//// the transaction that consumes `seed` (an output can be spent only once, so
//// at most one token ever exists). Burning exactly -1 is always allowed.
//// The redeemer is ignored (use Constr 0 []).

use aiken/collection/dict
use aiken/collection/list
use cardano/address
use cardano/assets.{PolicyId}
use cardano/transaction.{Input, NoDatum, Output, OutputReference, Transaction}

validator state_token(seed: OutputReference, token_name: ByteArray) {
  mint(_redeemer: Data, policy_id: PolicyId, self: Transaction) {
    when dict.to_pairs(assets.tokens(self.mint, policy_id)) is {
      [Pair(name, quantity)] ->
        name == token_name && if quantity == 1 {
          list.any(self.inputs, fn(i) { i.output_reference == seed })
        } else {
          quantity == -1
        }
      _ -> False
    }
  }

  else(_) {
    fail
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

const t_policy = #"55555555555555555555555555555555555555555555555555555555"

const t_name = "cappz-outflow-state"

fn t_seed() -> OutputReference {
  OutputReference {
    transaction_id: #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    output_index: 3,
  }
}

fn t_input(ref: OutputReference) -> Input {
  Input {
    output_reference: ref,
    output: Output {
      address: address.from_verification_key(
        #"11111111111111111111111111111111111111111111111111111111",
      ),
      value: assets.from_lovelace(5000000),
      datum: NoDatum,
      reference_script: None,
    },
  }
}

fn t_mint_tx(
  ref: OutputReference,
  name: ByteArray,
  quantity: Int,
) -> Transaction {
  Transaction {
    ..transaction.placeholder,
    inputs: [t_input(ref)],
    mint: assets.from_asset(t_policy, name, quantity),
  }
}

test mint_one_consuming_seed_passes() {
  state_token.mint(
    t_seed(),
    t_name,
    Void,
    t_policy,
    t_mint_tx(t_seed(), t_name, 1),
  )
}

test mint_without_seed_fails() fail {
  let other = OutputReference { ..t_seed(), output_index: 4 }
  state_token.mint(
    t_seed(),
    t_name,
    Void,
    t_policy,
    t_mint_tx(other, t_name, 1),
  )
}

test mint_two_fails() fail {
  state_token.mint(
    t_seed(),
    t_name,
    Void,
    t_policy,
    t_mint_tx(t_seed(), t_name, 2),
  )
}

test mint_wrong_name_fails() fail {
  state_token.mint(
    t_seed(),
    t_name,
    Void,
    t_policy,
    t_mint_tx(t_seed(), "other", 1),
  )
}

test burn_passes() {
  let other = OutputReference { ..t_seed(), output_index: 4 }
  state_token.mint(
    t_seed(),
    t_name,
    Void,
    t_policy,
    t_mint_tx(other, t_name, -1),
  )
}
