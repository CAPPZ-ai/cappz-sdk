//// CAPPZ outflow guard, Level B: a Plutus V3 spend validator that bounds how
//// much can leave the vault per transaction and per time window, even when
//// the guard key and every operator key are compromised.
////
//// Multi-input strategy: every vault input runs this validator. Only the
//// input holding the thread token (the state input) checks the whole
//// transaction; every other vault input only checks that the state input is
//// spent in the same transaction. The state input's check sums every vault
//// input and every vault output, so the caps hold for the transaction as a
//// whole, and a non-state input can never be spent without that check.

use aiken/collection/list
use aiken/crypto.{VerificationKeyHash}
use aiken/interval
use cappz/outflow_guard.{
  Limit, Recover, RequestRecovery, Spend, Spent, StateDatum, VaultAction,
  all_outflows_limited, bounded_validity, count_signers, finite_lower,
  next_spent, scan_outputs, vault_inputs_value,
}
use cardano/address.{Address, PaymentCredential, Script, VerificationKey}
use cardano/assets.{Assets}
use cardano/certificate.{RegisterCredential}
use cardano/transaction.{
  DatumHash, InlineDatum, Input, NoDatum, Output, OutputReference, Transaction,
}

validator outflow_vault(
  guard: VerificationKeyHash,
  operators: List<VerificationKeyHash>,
  per_spend: Int,
  recovery: List<VerificationKeyHash>,
  recovery_threshold: Int,
  recovery_delay_ms: Int,
  destinations: List<PaymentCredential>,
  limits: List<Limit>,
  window_ms: Int,
  max_validity_ms: Int,
  state_policy: ByteArray,
  state_name: ByteArray,
) {
  spend(
    datum: Option<Data>,
    redeemer: VaultAction,
    own_ref: OutputReference,
    self: Transaction,
  ) {
    // The input being validated, and this script's hash.
    expect Some(own_input) = list.find(
      self.inputs,
      fn(i) { i.output_reference == own_ref },
    )
    let own_output = own_input.output
    expect Script(own_hash) = own_output.address.payment_credential
    let is_state = assets.quantity_of(
      own_output.value,
      state_policy,
      state_name,
    ) == 1

    if !is_state {
      // Non-state vault input: the state input must be spent in this tx; its
      // own validation covers the whole transaction.
      list.any(
        self.inputs,
        fn(i) {
          i.output.address.payment_credential == Script(own_hash) && assets.quantity_of(
            i.output.value,
            state_policy,
            state_name,
          ) == 1
        },
      )
    } else {
      expect Some(raw) = datum
      expect state: StateDatum = raw
      let vault_address = own_output.address
      when redeemer is {
        Spend -> {
          // No side effects beyond moving value.
          expect assets.is_zero(self.mint)
          expect [] = self.certificates
          expect [] = self.withdrawals
          expect [] = self.votes
          expect [] = self.proposal_procedures
          expect None = self.treasury_donation

          // Signatures: guard plus per_spend distinct operators (the guard
          // never counts as one of its own operators).
          expect list.has(self.extra_signatories, guard)
          expect
            count_signers(self.extra_signatories, operators, Some(guard)) >= per_spend

          // Time.
          let (lower, _upper) = bounded_validity(
            self.validity_range,
            max_validity_ms,
          )
          let reset = lower >= state.window_start + window_ms
          let window_start = if reset {
            lower
          } else {
            state.window_start
          }

          // Net outflow of the vault for the whole transaction.
          let (out_value, new_datum) = scan_outputs(
            self.outputs,
            vault_address,
            state_policy,
            state_name,
            destinations,
            True,
          )
          let in_value = vault_inputs_value(self.inputs, own_hash)
          let net = assets.difference(in_value, out_value)

          expect all_outflows_limited(net, limits)
          let spent = next_spent(limits, state.spent, reset, net)
          let expected: Data = StateDatum {
            window_start,
            spent,
            recovery_requested_at: state.recovery_requested_at,
          }
          new_datum == expected
        }

        RequestRecovery -> {
          expect recovery_threshold >= 1
          expect
            count_signers(self.extra_signatories, recovery, None) >= recovery_threshold
          // Bounded range: the lower bound cannot be back-dated by more than
          // max_validity_ms, so the public delay really starts now.
          let (lower, _upper) = bounded_validity(
            self.validity_range,
            max_validity_ms,
          )
          let (out_value, new_datum) = scan_outputs(
            self.outputs,
            vault_address,
            state_policy,
            state_name,
            destinations,
            False,
          )
          let in_value = vault_inputs_value(self.inputs, own_hash)
          expect assets.is_zero(assets.difference(in_value, out_value))
          let expected: Data = StateDatum {
            ..state,
            recovery_requested_at: Some(lower),
          }
          new_datum == expected
        }

        Recover -> {
          expect recovery_threshold >= 1
          expect
            count_signers(self.extra_signatories, recovery, None) >= recovery_threshold
          expect Some(requested_at) = state.recovery_requested_at
          finite_lower(self.validity_range) >= requested_at + recovery_delay_ms
        }
      }
    }
  }

  else(_) {
    fail
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

const t_script = #"00000000000000000000000000000000000000000000000000000001"

const t_guard = #"11111111111111111111111111111111111111111111111111111111"

const t_op1 = #"22222222222222222222222222222222222222222222222222222201"

const t_op2 = #"22222222222222222222222222222222222222222222222222222202"

const t_op3 = #"22222222222222222222222222222222222222222222222222222203"

const t_rec1 = #"33333333333333333333333333333333333333333333333333333301"

const t_rec2 = #"33333333333333333333333333333333333333333333333333333302"

const t_rec3 = #"33333333333333333333333333333333333333333333333333333303"

const t_dest = #"44444444444444444444444444444444444444444444444444444444"

const t_thief = #"66666666666666666666666666666666666666666666666666666666"

const t_state_policy =
  #"55555555555555555555555555555555555555555555555555555555"

const t_state_name = "cappz-outflow-state"

const t_usd_policy = #"77777777777777777777777777777777777777777777777777777777"

const t_usd_name = "USD"

const t_junk_policy =
  #"88888888888888888888888888888888888888888888888888888888"

const t_window = 86400000

const t_max_validity = 600000

const t_delay = 172800000

const t_now = 1800000000000

fn t_limits() -> List<Limit> {
  [
    // lovelace: 100 ADA per tx, 250 ADA per window
    Limit {
      policy_id: #"",
      asset_name: #"",
      per_tx: 100000000,
      per_window: 250000000,
    },
    // USD token: 1000 per tx, 1500 per window
    Limit {
      policy_id: t_usd_policy,
      asset_name: t_usd_name,
      per_tx: 1000,
      per_window: 1500,
    },
  ]
}

fn t_vault_address() -> Address {
  address.from_script(t_script)
}

fn t_ref(i: Int) -> OutputReference {
  OutputReference {
    transaction_id: #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    output_index: i,
  }
}

fn t_state(
  window_start: Int,
  ada_spent: Int,
  usd_spent: Int,
  requested: Option<Int>,
) -> StateDatum {
  StateDatum {
    window_start,
    spent: [
      Spent { policy: #"", name: #"", amount: ada_spent },
      Spent { policy: t_usd_policy, name: t_usd_name, amount: usd_spent },
    ],
    recovery_requested_at: requested,
  }
}

fn with_token(v: Assets) -> Assets {
  assets.add(v, t_state_policy, t_state_name, 1)
}

fn state_input(state: StateDatum, v: Assets) -> Input {
  Input {
    output_reference: t_ref(0),
    output: Output {
      address: t_vault_address(),
      value: with_token(v),
      datum: InlineDatum(state),
      reference_script: None,
    },
  }
}

fn funds_input(i: Int, v: Assets) -> Input {
  Input {
    output_reference: t_ref(i),
    output: Output {
      address: t_vault_address(),
      value: v,
      datum: NoDatum,
      reference_script: None,
    },
  }
}

fn state_output(state: StateDatum, v: Assets) -> Output {
  Output {
    address: t_vault_address(),
    value: with_token(v),
    datum: InlineDatum(state),
    reference_script: None,
  }
}

fn vault_output(v: Assets) -> Output {
  Output {
    address: t_vault_address(),
    value: v,
    datum: NoDatum,
    reference_script: None,
  }
}

fn pay(to: ByteArray, v: Assets) -> Output {
  Output {
    address: address.from_verification_key(to),
    value: v,
    datum: NoDatum,
    reference_script: None,
  }
}

fn ada(n: Int) -> Assets {
  assets.from_lovelace(n * 1000000)
}

fn usd(n: Int) -> Assets {
  assets.from_asset(t_usd_policy, t_usd_name, n)
}

fn base_tx(
  inputs: List<Input>,
  outputs: List<Output>,
  signers: List<VerificationKeyHash>,
  lower: Int,
) -> Transaction {
  Transaction {
    ..transaction.placeholder,
    inputs,
    outputs,
    extra_signatories: signers,
    validity_range: interval.between(lower, lower + 300000),
  }
}

fn run(
  datum: Option<Data>,
  redeemer: VaultAction,
  own: OutputReference,
  tx: Transaction,
) -> Bool {
  outflow_vault.spend(
    t_guard,
    [t_op1, t_op2, t_op3],
    2,
    [t_rec1, t_rec2, t_rec3],
    2,
    t_delay,
    [VerificationKey(t_dest)],
    t_limits(),
    t_window,
    t_max_validity,
    t_state_policy,
    t_state_name,
    datum,
    redeemer,
    own,
    tx,
  )
}

const ws = 1799990000000

fn sd(state: StateDatum) -> Option<Data> {
  let d: Data = state
  Some(d)
}

// Routine: state UTxO (2 ADA) + funds UTxO (500 ADA, 2000 USD); pay 60 ADA and
// 400 USD to the allowed destination; rest returns to the vault.
fn routine_tx(
  pay_ada: Int,
  pay_usd: Int,
  old: StateDatum,
  new: StateDatum,
  signers: List<VerificationKeyHash>,
) -> Transaction {
  base_tx(
    [
      state_input(old, ada(2)),
      funds_input(1, assets.merge(ada(500), usd(2000))),
    ],
    [
      state_output(new, ada(2)),
      vault_output(assets.merge(ada(500 - pay_ada), usd(2000 - pay_usd))),
      pay(t_dest, assets.merge(ada(pay_ada), usd(pay_usd))),
    ],
    signers,
    t_now,
  )
}

test spend_within_caps_passes() {
  let old = t_state(ws, 10000000, 100, None)
  let new = t_state(ws, 70000000, 500, None)
  run(
    sd(old),
    Spend,
    t_ref(0),
    routine_tx(60, 400, old, new, [t_guard, t_op1, t_op2]),
  )
}

test spend_non_state_input_with_state_input_passes() {
  let old = t_state(ws, 10000000, 100, None)
  let new = t_state(ws, 70000000, 500, None)
  run(
    None,
    Spend,
    t_ref(1),
    routine_tx(60, 400, old, new, [t_guard, t_op1, t_op2]),
  )
}

test spend_over_per_tx_fails() fail {
  // 120 ADA > 100 ADA per tx (window still has room: 10 + 120 < 250)
  let old = t_state(ws, 10000000, 0, None)
  let new = t_state(ws, 130000000, 0, None)
  run(
    sd(old),
    Spend,
    t_ref(0),
    routine_tx(120, 0, old, new, [t_guard, t_op1, t_op2]),
  )
}

test spend_over_per_window_fails() fail {
  // 90 ADA <= per tx, but 200 + 90 > 250 ADA per window
  let old = t_state(ws, 200000000, 0, None)
  let new = t_state(ws, 290000000, 0, None)
  run(
    sd(old),
    Spend,
    t_ref(0),
    routine_tx(90, 0, old, new, [t_guard, t_op1, t_op2]),
  )
}

test spend_window_reset_passes() {
  // Window started more than window_ms ago: spent resets, window_start = lower.
  let old = t_state(t_now - t_window, 240000000, 1400, None)
  let new = t_state(t_now, 90000000, 900, None)
  run(
    sd(old),
    Spend,
    t_ref(0),
    routine_tx(90, 900, old, new, [t_guard, t_op1, t_op2]),
  )
}

test spend_no_reset_inside_window_fails() fail {
  // Claiming a reset one millisecond too early.
  let old = t_state(t_now - t_window + 1, 240000000, 0, None)
  let new = t_state(t_now, 90000000, 0, None)
  run(
    sd(old),
    Spend,
    t_ref(0),
    routine_tx(90, 0, old, new, [t_guard, t_op1, t_op2]),
  )
}

test spend_destination_not_allowed_fails() fail {
  let old = t_state(ws, 0, 0, None)
  let new = t_state(ws, 10000000, 0, None)
  let tx = base_tx(
    [state_input(old, ada(2)), funds_input(1, ada(500))],
    [state_output(new, ada(2)), vault_output(ada(490)), pay(t_thief, ada(10))],
    [t_guard, t_op1, t_op2],
    t_now,
  )
  run(sd(old), Spend, t_ref(0), tx)
}

test spend_vault_address_other_stake_fails() fail {
  // Script payment credential but a foreign stake credential is not "the vault".
  let old = t_state(ws, 0, 0, None)
  let new = t_state(ws, 0, 0, None)
  let foreign = Output {
    address: address.from_script(t_script)
      |> address.with_delegation_key(t_thief),
    value: ada(10),
    datum: NoDatum,
    reference_script: None,
  }
  let tx = base_tx(
    [state_input(old, ada(2)), funds_input(1, ada(500))],
    [state_output(new, ada(2)), vault_output(ada(490)), foreign],
    [t_guard, t_op1, t_op2],
    t_now,
  )
  run(sd(old), Spend, t_ref(0), tx)
}

test spend_missing_guard_fails() fail {
  let old = t_state(ws, 10000000, 100, None)
  let new = t_state(ws, 70000000, 500, None)
  run(
    sd(old),
    Spend,
    t_ref(0),
    routine_tx(60, 400, old, new, [t_op1, t_op2, t_op3]),
  )
}

test spend_too_few_operators_fails() fail {
  let old = t_state(ws, 10000000, 100, None)
  let new = t_state(ws, 70000000, 500, None)
  run(sd(old), Spend, t_ref(0), routine_tx(60, 400, old, new, [t_guard, t_op1]))
}

test spend_wrong_datum_update_fails() fail {
  // Under-reports spent lovelace (10 instead of 70 ADA).
  let old = t_state(ws, 10000000, 100, None)
  let new = t_state(ws, 10000000, 500, None)
  run(
    sd(old),
    Spend,
    t_ref(0),
    routine_tx(60, 400, old, new, [t_guard, t_op1, t_op2]),
  )
}

test spend_clearing_recovery_request_fails() fail {
  // Operators cannot cancel a pending recovery request.
  let old = t_state(ws, 10000000, 100, Some(t_now - 1000))
  let new = t_state(ws, 70000000, 500, None)
  run(
    sd(old),
    Spend,
    t_ref(0),
    routine_tx(60, 400, old, new, [t_guard, t_op1, t_op2]),
  )
}

test spend_missing_state_input_fails() fail {
  // Only plain vault UTxOs: the non-state input finds no state input.
  let tx = base_tx(
    [funds_input(1, ada(500))],
    [vault_output(ada(450)), pay(t_dest, ada(50))],
    [t_guard, t_op1, t_op2],
    t_now,
  )
  run(None, Spend, t_ref(1), tx)
}

test spend_non_state_without_state_input_fails() fail {
  // Two plain vault inputs, a datum on one, everything to an allowed destination.
  let tx = base_tx(
    [funds_input(1, ada(500)), funds_input(2, ada(500))],
    [pay(t_dest, ada(1000))],
    [t_guard, t_op1, t_op2, t_op3],
    t_now,
  )
  run(sd(t_state(ws, 0, 0, None)), Spend, t_ref(2), tx)
}

test spend_mint_present_fails() fail {
  let old = t_state(ws, 10000000, 100, None)
  let new = t_state(ws, 70000000, 500, None)
  let tx = Transaction {
    ..routine_tx(60, 400, old, new, [t_guard, t_op1, t_op2]),
    mint: assets.from_asset(t_junk_policy, "x", 1),
  }
  run(sd(old), Spend, t_ref(0), tx)
}

test spend_certificate_present_fails() fail {
  let old = t_state(ws, 10000000, 100, None)
  let new = t_state(ws, 70000000, 500, None)
  let tx = Transaction {
    ..routine_tx(60, 400, old, new, [t_guard, t_op1, t_op2]),
    certificates: [
      RegisterCredential { credential: Script(t_script), deposit: Never },
    ],
  }
  run(sd(old), Spend, t_ref(0), tx)
}

test spend_unlimited_asset_outflow_fails() fail {
  let old = t_state(ws, 0, 0, None)
  let new = t_state(ws, 0, 0, None)
  let junk = assets.from_asset(t_junk_policy, "JUNK", 5)
  let tx = base_tx(
    [state_input(old, ada(2)), funds_input(1, assets.merge(ada(500), junk))],
    [state_output(new, ada(2)), vault_output(ada(500)), pay(t_dest, junk)],
    [t_guard, t_op1, t_op2],
    t_now,
  )
  run(sd(old), Spend, t_ref(0), tx)
}

test spend_unbounded_validity_fails() fail {
  let old = t_state(ws, 10000000, 100, None)
  let new = t_state(ws, 70000000, 500, None)
  let tx = Transaction {
    ..routine_tx(60, 400, old, new, [t_guard, t_op1, t_op2]),
    validity_range: interval.after(t_now),
  }
  run(sd(old), Spend, t_ref(0), tx)
}

test spend_validity_too_wide_fails() fail {
  let old = t_state(ws, 10000000, 100, None)
  let new = t_state(ws, 70000000, 500, None)
  let tx = Transaction {
    ..routine_tx(60, 400, old, new, [t_guard, t_op1, t_op2]),
    validity_range: interval.between(t_now, t_now + t_max_validity + 1),
  }
  run(sd(old), Spend, t_ref(0), tx)
}

// Recovery ---------------------------------------------------------------

fn request_tx(old: StateDatum, new: StateDatum, lower: Int) -> Transaction {
  base_tx(
    [state_input(old, ada(2)), funds_input(1, ada(500))],
    [state_output(new, ada(2)), vault_output(ada(500))],
    [t_rec1, t_rec3],
    lower,
  )
}

test request_recovery_passes() {
  let old = t_state(ws, 10000000, 100, None)
  let new = t_state(ws, 10000000, 100, Some(t_now))
  run(sd(old), RequestRecovery, t_ref(0), request_tx(old, new, t_now))
}

test request_recovery_backdated_fails() fail {
  // Back-dating the request needs an unbounded range: refused.
  let old = t_state(ws, 10000000, 100, None)
  let new = t_state(ws, 10000000, 100, Some(0))
  let tx = Transaction {
    ..request_tx(old, new, 0),
    validity_range: interval.between(0, t_now),
  }
  run(sd(old), RequestRecovery, t_ref(0), tx)
}

test request_recovery_with_outflow_fails() fail {
  let old = t_state(ws, 10000000, 100, None)
  let new = t_state(ws, 10000000, 100, Some(t_now))
  let tx = base_tx(
    [state_input(old, ada(2)), funds_input(1, ada(500))],
    [state_output(new, ada(2)), vault_output(ada(499)), pay(t_rec1, ada(1))],
    [t_rec1, t_rec3],
    t_now,
  )
  run(sd(old), RequestRecovery, t_ref(0), tx)
}

test request_recovery_one_key_fails() fail {
  let old = t_state(ws, 10000000, 100, None)
  let new = t_state(ws, 10000000, 100, Some(t_now))
  let tx = Transaction {
    ..request_tx(old, new, t_now),
    extra_signatories: [t_rec1],
  }
  run(sd(old), RequestRecovery, t_ref(0), tx)
}

fn recover_tx(requested: Int, lower: Int) -> (StateDatum, Transaction) {
  let old = t_state(ws, 10000000, 100, Some(requested))
  let tx = Transaction {
    ..transaction.placeholder,
    inputs: [
      state_input(old, ada(2)),
      funds_input(1, assets.merge(ada(500), usd(2000))),
    ],
    outputs: [pay(t_rec2, with_token(assets.merge(ada(502), usd(2000))))],
    extra_signatories: [t_rec1, t_rec2],
    validity_range: interval.after(lower),
  }
  (old, tx)
}

test recover_before_delay_fails() fail {
  let (old, tx) = recover_tx(t_now, t_now + t_delay - 1)
  run(sd(old), Recover, t_ref(0), tx)
}

test recover_after_delay_passes() {
  let (old, tx) = recover_tx(t_now, t_now + t_delay)
  run(sd(old), Recover, t_ref(0), tx)
}

test recover_after_delay_non_state_input_passes() {
  let (_old, tx) = recover_tx(t_now, t_now + t_delay)
  run(None, Recover, t_ref(1), tx)
}

test recover_without_request_fails() fail {
  let (_old, tx) = recover_tx(t_now, t_now + t_delay)
  run(sd(t_state(ws, 0, 0, None)), Recover, t_ref(0), tx)
}

test request_then_recover_flow() {
  // Request at t_now, then recover once the public delay has passed.
  let old = t_state(ws, 10000000, 100, None)
  let requested = t_state(ws, 10000000, 100, Some(t_now))
  let step1 = run(
    sd(old),
    RequestRecovery,
    t_ref(0),
    request_tx(old, requested, t_now),
  )
  let (_, late) = recover_tx(t_now, t_now + t_delay)
  step1 && run(sd(requested), Recover, t_ref(0), late)
}

test spend_state_token_leaves_vault_fails() fail {
  // The thread token must come back to the vault in exactly one state output.
  let old = t_state(ws, 0, 0, None)
  let tx = base_tx(
    [state_input(old, ada(2)), funds_input(1, ada(500))],
    [vault_output(ada(500)), pay(t_dest, with_token(ada(2)))],
    [t_guard, t_op1, t_op2],
    t_now,
  )
  run(sd(old), Spend, t_ref(0), tx)
}

test spend_vault_output_with_datum_hash_fails() fail {
  // A datum-hash output could be made unspendable: refused.
  let old = t_state(ws, 10000000, 100, None)
  let new = t_state(ws, 10000000, 100, None)
  let hashed = Output {
    address: t_vault_address(),
    value: ada(500),
    datum: DatumHash(
      #"0000000000000000000000000000000000000000000000000000000000000000",
    ),
    reference_script: None,
  }
  let tx = base_tx(
    [state_input(old, ada(2)), funds_input(1, ada(500))],
    [state_output(new, ada(2)), hashed],
    [t_guard, t_op1, t_op2],
    t_now,
  )
  run(sd(old), Spend, t_ref(0), tx)
}

test spend_guard_counted_as_operator_fails() fail {
  // Guard listed among operators still does not count toward per_spend.
  let old = t_state(ws, 10000000, 100, None)
  let new = t_state(ws, 70000000, 500, None)
  outflow_vault.spend(
    t_guard,
    [t_guard, t_op1, t_op2],
    2,
    [t_rec1, t_rec2, t_rec3],
    2,
    t_delay,
    [VerificationKey(t_dest)],
    t_limits(),
    t_window,
    t_max_validity,
    t_state_policy,
    t_state_name,
    sd(old),
    Spend,
    t_ref(0),
    routine_tx(60, 400, old, new, [t_guard, t_op1]),
  )
}

test spend_several_funds_inputs_within_caps_passes() {
  // Three vault inputs, one state input; caps apply to the transaction total.
  let old = t_state(ws, 0, 0, None)
  let new = t_state(ws, 100000000, 0, None)
  let tx = base_tx(
    [state_input(old, ada(2)), funds_input(1, ada(60)), funds_input(2, ada(60))],
    [state_output(new, ada(2)), vault_output(ada(20)), pay(t_dest, ada(100))],
    [t_guard, t_op1, t_op2],
    t_now,
  )
  run(sd(old), Spend, t_ref(0), tx) && run(None, Spend, t_ref(2), tx)
}
