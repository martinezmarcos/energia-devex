use cardano/address.{Address}
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{Transaction}
use cofi/types.{Currency}
use contracts_library/settings/utils.{get_settings_datum}

pub type AcceptedCurrency {
  currency: Currency,
  fee_min: Int,
}

pub type CofiParams {
  fee_bps: Int,
  fee_address: Address,
  max_duration: Int,
  currencies: List<AcceptedCurrency>,
}

/// The single field yields `Constr(0, [_])` as required by `settings_typed`.
pub type ProtocolSettings {
  params: CofiParams,
}

/// Read the active terms from the reference input authenticated by the Settings NFT.
/// Its policy and token name must come from trusted validator parameters.
pub fn read_protocol_settings(
  tx: Transaction,
  settings_policy: PolicyId,
  settings_token_name: AssetName,
) -> ProtocolSettings {
  let datum = get_settings_datum(tx, settings_policy, settings_token_name)
  expect settings: ProtocolSettings = datum.current
  settings
}
