use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{OutputReference, Transaction}
use cofi/types.{AgreementDatum, MintRedeemer, SpendRedeemer}

// Publish the datum and redeemer schemas while the transaction rules are built.
validator cofi(_settings_policy: PolicyId, _settings_token_name: AssetName) {
  mint(_redeemer: MintRedeemer, _policy: PolicyId, _tx: Transaction) {
    fail
  }

  spend(
    _datum: Option<AgreementDatum>,
    _redeemer: SpendRedeemer,
    _input: OutputReference,
    _tx: Transaction,
  ) {
    fail
  }

  else(_) {
    fail
  }
}
