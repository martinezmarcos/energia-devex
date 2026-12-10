use aiken/collection/dict
use aiken/collection/list
use aiken/interval.{Finite, Interval}
use cardano/address.{Address, Script}
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{InlineDatum, Output, Transaction, find_script_outputs}
use cofi/types.{Currency}
use contracts_library/smart_wallet/checks.{sum_at_credential}

pub fn strictly_before(validity: Interval, deadline: Int) -> Bool {
  let upper = validity.upper_bound
  when upper.bound_type is {
    Finite(time) -> time < deadline || time == deadline && !upper.is_inclusive
    _ -> False
  }
}

pub fn at_or_after(validity: Interval, deadline: Int) -> Bool {
  when validity.lower_bound.bound_type is {
    Finite(time) -> time >= deadline
    _ -> False
  }
}

pub fn wallet_outflow(
  tx: Transaction,
  policy: PolicyId,
  nft: AssetName,
  currency: Currency,
) -> Int {
  let credential = Script(policy)
  expect [input] = list.filter(
    tx.inputs,
    fn(input) {
      let output = input.output
      output.address.payment_credential == credential && assets.has_nft(
        output.value,
        policy,
        nft,
      )
    },
  )
  let retained = sum_at_credential(tx.outputs, credential, nft)
  assets.quantity_of(input.output.value, currency.policy, currency.name) - assets.quantity_of(
    retained,
    currency.policy,
    currency.name,
  )
}

pub fn single_script_input(tx: Transaction, cofi_hash: PolicyId) -> Bool {
  list.count(
    tx.inputs,
    fn(input) { input.output.address.payment_credential == Script(cofi_hash) },
  ) == 1
}

pub fn continuation(
  tx: Transaction,
  cofi_hash: PolicyId,
  agreement_id: AssetName,
) -> Output {
  expect [output] = find_script_outputs(tx.outputs, cofi_hash)
  expect [Pair(name, 1)] = output.value
    |> assets.tokens(cofi_hash)
    |> dict.to_pairs
  expect name == agreement_id
  output
}

pub fn closes(
  tx: Transaction,
  cofi_hash: PolicyId,
  agreement_id: AssetName,
) -> Bool {
  when dict.to_pairs(assets.tokens(tx.mint, cofi_hash)) is {
    [Pair(name, -1)] ->
      name == agreement_id && find_script_outputs(tx.outputs, cofi_hash) == []
    _ -> False
  }
}

pub fn requirements_met(
  outputs: List<Output>,
  agreement_id: AssetName,
  requirements: List<(Address, Currency, Int)>,
) -> Bool {
  when requirements is {
    [] -> True
    [(address, currency, quantity), ..rest] -> {
      let (matching, remaining) = list.partition(
        rest,
        fn(requirement) {
          let (recipient, asset, _) = requirement
          recipient == address && asset == currency
        },
      )
      let required = list.foldl(
        matching,
        quantity,
        fn(requirement, total) {
          let (_, _, amount) = requirement
          total + amount
        },
      )
      let paid = list.foldl(
        outputs,
        0,
        fn(output, total) {
          if output.address == address && output.datum == InlineDatum(
            agreement_id,
          ) {
            total + assets.quantity_of(
              output.value,
              currency.policy,
              currency.name,
            )
          } else {
            total
          }
        },
      )
      paid >= required && requirements_met(outputs, agreement_id, remaining)
    }
  }
}
