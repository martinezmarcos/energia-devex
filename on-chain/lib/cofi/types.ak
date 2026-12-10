use cardano/address.{Address}
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{OutputReference}

pub const max_parties = 5

pub type Currency {
  policy: PolicyId,
  name: AssetName,
}

pub type Party {
  wallet_policy: PolicyId,
  wallet_nft: AssetName,
  amount: Int,
  fee: Int,
  refund_to: Address,
  deposited: Bool,
}

pub type AgreementDatum {
  agreement_id: AssetName,
  invoice_hash: ByteArray,
  supplier: Address,
  currency: Currency,
  parties: List<Party>,
  deadline: Int,
  fee_bps: Int,
  fee_min: Int,
  fee_address: Address,
  opener_refund: Address,
}

pub type MintRedeemer {
  Open { seed: OutputReference }
  Close
}

pub type SpendRedeemer {
  Deposit { party_ix: Int }
  Settle
  Refund
}
