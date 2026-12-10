use aiken/collection/list
use aiken/fuzz
use aiken/interval
use cardano/address
use cardano/assets
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, Transaction, placeholder,
}
use cofi/checks.{
  at_or_after, closes, continuation, requirements_met, single_script_input,
  strictly_before, wallet_outflow,
}
use cofi/fee.{fee, split_fee}
use cofi/types.{Currency, Party, max_parties}
use helpers.{mock_input, mock_output_reference, test_policy_id, test_token_name}

const ada = Currency { policy: "", name: "" }

const token = Currency { policy: test_policy_id, name: "asset" }

test deposit_cutoff_uses_the_upper_bound() {
  and {
    strictly_before(interval.before(99), 100),
    strictly_before(interval.entirely_before(100), 100),
    !strictly_before(interval.before(100), 100),
    !strictly_before(interval.entirely_before(101), 100),
    !strictly_before(interval.everything, 100),
  }
}

test refund_cutoff_uses_the_lower_bound() {
  and {
    at_or_after(interval.after(100), 100),
    at_or_after(interval.entirely_after(100), 100),
    !at_or_after(interval.entirely_after(99), 100),
    !at_or_after(interval.everything, 100),
  }
}

fn script_output(lovelace: Int, nft_count: Int) -> Output {
  Output {
    address: address.from_script(test_policy_id),
    value: assets.from_lovelace(lovelace)
      |> assets.add(test_policy_id, test_token_name, nft_count),
    datum: NoDatum,
    reference_script: None,
  }
}

test wallet_outflow_measures_only_the_nft_wallet() {
  let spent = script_output(90, 1)
  let retained = script_output(60, 1)
  let input = Input {
    output_reference: mock_output_reference(0),
    output: Output {
      ..spent,
      value: assets.add(spent.value, token.policy, token.name, 50),
    },
  }
  let tx = Transaction {
    ..placeholder,
    inputs: [input],
    outputs: [
      Output {
        ..retained,
        value: assets.add(retained.value, token.policy, token.name, 30),
      },
      script_output(10, 0),
    ],
  }
  and {
    wallet_outflow(tx, test_policy_id, test_token_name, ada) == 30,
    wallet_outflow(tx, test_policy_id, test_token_name, token) == 20,
    wallet_outflow(
      Transaction { ..tx, outputs: [] },
      test_policy_id,
      test_token_name,
      token,
    ) == 50,
  }
}

test wallet_reference_does_not_count_as_a_spend() fail {
  let reference = Input {
    output_reference: mock_output_reference(0),
    output: script_output(90, 1),
  }
  let tx = Transaction { ..placeholder, reference_inputs: [reference] }
  expect _ = wallet_outflow(tx, test_policy_id, test_token_name, ada)
  True
}

test counts_only_cofi_payment_credentials() {
  let key_input = mock_input(mock_output_reference(0))
  let script_input = Input {
    output_reference: mock_output_reference(1),
    output: script_output(90, 1),
  }
  let other_script_input = Input {
    ..script_input,
    output_reference: mock_output_reference(2),
  }
  and {
    !single_script_input(placeholder, test_policy_id),
    single_script_input(
      Transaction { ..placeholder, inputs: [key_input, script_input] },
      test_policy_id,
    ),
    !single_script_input(
      Transaction { ..placeholder, inputs: [script_input, other_script_input] },
      test_policy_id,
    ),
  }
}

test continuation_returns_the_matching_output() {
  let output = script_output(90, 1)
  let tx = Transaction { ..placeholder, outputs: [output] }
  continuation(tx, test_policy_id, test_token_name) == output
}

test continuation_requires_one_cofi_output() fail {
  let tx = Transaction {
    ..placeholder,
    outputs: [script_output(90, 1), script_output(90, 0)],
  }
  expect _ = continuation(tx, test_policy_id, test_token_name)
  True
}

test continuation_requires_the_exact_policy_value() fail {
  let output = script_output(90, 1)
  let tx = Transaction {
    ..placeholder,
    outputs: [
      Output {
        ..output,
        value: assets.add(output.value, test_policy_id, "other", 1),
      },
    ],
  }
  expect _ = continuation(tx, test_policy_id, test_token_name)
  True
}

test requirements_sum_by_full_address_currency_and_agreement() {
  let base = script_output(6, 0)
  let payout = Output {
    ..base,
    value: assets.add(base.value, token.policy, token.name, 2),
    datum: InlineDatum(test_token_name),
  }
  let other_address = address.with_delegation_key(base.address, test_policy_id)
  let requirements = [
    (base.address, ada, 7),
    (base.address, token, 2),
    (base.address, ada, 5),
  ]
  and {
    requirements_met([payout, payout], test_token_name, requirements),
    !requirements_met(
      [payout, Output { ..payout, address: other_address }, base],
      test_token_name,
      requirements,
    ),
  }
}

test fee_rounds_down_and_honors_the_minimum() {
  and {
    fee(1_999, 35, 0) == 6,
    fee(1_999, 35, 8) == 8,
    fee(1_999, 0, 0) == 0,
  }
}

test first_party_receives_the_rounding_remainder() {
  let party = Party {
    wallet_policy: test_policy_id,
    wallet_nft: test_token_name,
    amount: 1,
    fee: 0,
    refund_to: address.from_verification_key(test_policy_id),
    deposited: False,
  }
  let parties = [
    party,
    Party { ..party, amount: 3 },
    Party { ..party, amount: 2 },
  ]
  and {
    split_fee(5, parties) == [2, 2, 1],
    split_fee(0, parties) == [0, 0, 0],
  }
}

test fee_shares_preserve_the_total_and_round_down(
  sample via fuzz.tuple(
    fuzz.int_between(0, 1_000_000),
    fuzz.list_between(fuzz.int_between(1, 1_000_000), 2, max_parties),
  ),
) {
  let (commission, amounts) = sample
  let parties = list.map(
    amounts,
    fn(amount) {
      Party {
        amount,
        wallet_policy: test_policy_id,
        wallet_nft: test_token_name,
        fee: 0,
        refund_to: address.from_verification_key(test_policy_id),
        deposited: False,
      }
    },
  )
  let shares = split_fee(commission, parties)
  let total = list.foldl(amounts, 0, fn(amount, sum) { sum + amount })
  expect [_, ..remaining] = list.zip(amounts, shares)
  and {
    list.length(shares) == list.length(amounts),
    list.foldl(shares, 0, fn(share, sum) { sum + share }) == commission,
    list.all(shares, fn(share) { share >= 0 }),
    list.all(
      remaining,
      fn(pair) {
        let (amount, share) = pair
        let remainder = commission * amount - share * total
        remainder >= 0 && remainder < total
      },
    ),
  }
}

test closes_requires_a_single_burn_of_the_agreement_token() {
  let burn = Transaction {
    ..placeholder,
    mint: assets.from_asset(test_policy_id, test_token_name, -1),
  }
  let kept = script_output(2_000_000, 0)
  and {
    closes(burn, test_policy_id, test_token_name),
    !closes(burn, test_policy_id, "other"),
    !closes(
      Transaction { ..burn, outputs: [kept] },
      test_policy_id,
      test_token_name,
    ),
    !closes(
      Transaction {
        ..burn,
        mint: assets.from_asset(test_policy_id, test_token_name, -2),
      },
      test_policy_id,
      test_token_name,
    ),
    !closes(
      Transaction { ..burn, mint: assets.zero },
      test_policy_id,
      test_token_name,
    ),
    !closes(
      Transaction {
        ..burn,
        mint: assets.add(burn.mint, test_policy_id, "other", -1),
      },
      test_policy_id,
      test_token_name,
    ),
  }
}
