use cardano/address
use cardano/assets.{add, from_lovelace}
use cardano/transaction.{InlineDatum, Input, Output, Transaction, placeholder}
use cofi/types.{Currency}
use contracts_library/settings/types.{SettingsDatum} as settings_types
use helpers.{
  mock_settings_input, test_policy_id, test_settings_policy,
  test_settings_token_name, test_token_name,
}
use protocol_settings.{
  AcceptedCurrency, CofiParams, ProtocolSettings, read_protocol_settings,
}

fn settings() -> ProtocolSettings {
  ProtocolSettings {
    params: CofiParams {
      fee_bps: 125,
      fee_address: address.from_verification_key(test_policy_id),
      max_duration: 86_400_000,
      currencies: [
        AcceptedCurrency {
          currency: Currency { policy: "", name: "" },
          fee_min: 200_000,
        },
        AcceptedCurrency {
          currency: Currency { policy: test_policy_id, name: test_token_name },
          fee_min: 10,
        },
      ],
    },
  }
}

fn read_from(tx: Transaction) -> ProtocolSettings {
  read_protocol_settings(tx, test_settings_policy, test_settings_token_name)
}

test reads_current_settings_with_pending_proposal() {
  let current = settings()
  let params = current.params
  let proposed: Data = ProtocolSettings {
    params: CofiParams { ..params, fee_bps: 250 },
  }
  let input = mock_settings_input(current)
  let output = input.output
  let datum = InlineDatum(
    SettingsDatum { current, next: Some(proposed), next_apply: Some(100) },
  )
  let reference = Input { ..input, output: Output { ..output, datum } }
  read_from(Transaction { ..placeholder, reference_inputs: [reference] }) == current
}

test fails_without_settings_reference() fail {
  expect _ = read_from(
    Transaction { ..placeholder, inputs: [mock_settings_input(settings())] },
  )
  True
}

fn read_with_nft(policy: ByteArray, name: ByteArray) -> ProtocolSettings {
  let input = mock_settings_input(settings())
  let output = input.output
  let value = from_lovelace(2_000_000) |> add(policy, name, 1)
  let reference = Input { ..input, output: Output { ..output, value } }
  read_from(Transaction { ..placeholder, reference_inputs: [reference] })
}

test fails_with_wrong_settings_policy() fail {
  expect _ = read_with_nft(test_policy_id, test_settings_token_name)
  True
}

test fails_with_wrong_settings_token_name() fail {
  expect _ = read_with_nft(test_settings_policy, test_token_name)
  True
}

test fails_with_malformed_current_settings() fail {
  let reference = mock_settings_input(0)
  expect _ = read_from(
    Transaction { ..placeholder, reference_inputs: [reference] },
  )
  True
}
