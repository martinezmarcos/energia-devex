use aiken/cbor
use aiken/collection/dict
use aiken/collection/list
use aiken/crypto.{blake2b_224, blake2b_256}
use aiken/fuzz
use aiken/interval.{Finite}
use aiken/primitive/bytearray
use cardano/address.{Script}
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, find_input,
  placeholder,
}
use cofi/checks.{at_or_after, closes, continuation, strictly_before}
use cofi/fee.{fee, split_fee}
use cofi/types.{
  AgreementDatum, Close, Currency, Deposit, MintRedeemer, Open, Party, Refund,
  Settle, SpendRedeemer, max_parties,
}
use helpers.{
  mock_input, mock_output_reference, mock_settings_input, test_policy_id,
  test_settings_policy, test_settings_token_name,
}
use protocol_settings.{
  AcceptedCurrency, CofiParams, ProtocolSettings, read_protocol_settings,
}

const ada = Currency { policy: "", name: "" }

validator cofi(settings_policy: PolicyId, settings_token_name: AssetName) {
  mint(redeemer: MintRedeemer, policy: PolicyId, tx: Transaction) {
    expect [Pair(name, amount)] = tx.mint
      |> assets.tokens(policy)
      |> dict.to_pairs
    when redeemer is {
      Open { seed } -> and {
          amount == 1,
          name == blake2b_224(cbor.serialise(seed)),
          validate_open(
            tx,
            policy,
            name,
            seed,
            settings_policy,
            settings_token_name,
          ),
        }
      Close -> amount == -1
    }
  }

  spend(
    datum: Option<AgreementDatum>,
    redeemer: SpendRedeemer,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(d) = datum
    expect Some(input) = find_input(tx.inputs, own_ref)
    let own = input.output
    expect Script(policy) = own.address.payment_credential
    expect checks.single_script_input(tx, policy)
    expect assets.has_nft(own.value, policy, d.agreement_id)
    when redeemer is {
      Deposit { party_ix } -> {
        expect party_ix >= 0
        expect Some(party) = list.at(d.parties, party_ix)
        let amount = party.amount + party.fee
        let currency = d.currency
        expect and {
            !party.deposited,
            strictly_before(tx.validity_range, d.deadline),
            dict.is_empty(assets.tokens(tx.mint, policy)),
            checks.wallet_outflow(
              tx,
              party.wallet_policy,
              party.wallet_nft,
              currency,
            ) == amount,
          }
        let parties = list.indexed_map(
          d.parties,
          fn(i, p) {
            if i == party_ix {
              Party { ..p, deposited: True }
            } else {
              p
            }
          },
        )
        let updated = AgreementDatum { ..d, parties }
        continuation(tx, policy, d.agreement_id) == Output {
          address: own.address,
          value: assets.add(own.value, currency.policy, currency.name, amount),
          datum: InlineDatum(updated),
          reference_script: None,
        }
      }
      Settle -> {
        expect and {
            list.all(d.parties, fn(p) { p.deposited }),
            strictly_before(tx.validity_range, d.deadline),
            closes(tx, policy, d.agreement_id),
          }
        let total = list.foldl(d.parties, 0, fn(p, sum) { sum + p.amount })
        let commission = fee(total, d.fee_bps, d.fee_min)
        let lovelace = assets.lovelace_of(own.value)
        let base = if d.currency == ada {
          lovelace - total - commission
        } else {
          lovelace
        }
        let payments = [
          (d.supplier, d.currency, total),
          (d.opener_refund, ada, base),
        ]
        let required = if commission > 0 {
          [(d.fee_address, d.currency, commission), ..payments]
        } else {
          payments
        }
        checks.requirements_met(tx.outputs, d.agreement_id, required)
      }
      Refund -> {
        expect and {
            at_or_after(tx.validity_range, d.deadline),
            closes(tx, policy, d.agreement_id),
          }
        // Each deposited party gets back its share and its fee (§5.9.4).
        let (refunds, reserved) = list.foldr(
          d.parties,
          ([], 0),
          fn(p, acc) {
            let (required, sum) = acc
            if p.deposited {
              let share = p.amount + p.fee
              ([(p.refund_to, d.currency, share), ..required], sum + share)
            } else {
              acc
            }
          },
        )
        let lovelace = assets.lovelace_of(own.value)
        let base = if d.currency == ada {
          lovelace - reserved
        } else {
          lovelace
        }
        checks.requirements_met(
          tx.outputs,
          d.agreement_id,
          [(d.opener_refund, ada, base), ..refunds],
        )
      }
    }
  }

  else(_) {
    fail
  }
}

fn validate_open(
  tx: Transaction,
  policy: PolicyId,
  agreement_id: AssetName,
  seed: OutputReference,
  settings_policy: PolicyId,
  settings_token_name: AssetName,
) -> Bool {
  expect Some(_) = find_input(tx.inputs, seed)
  expect
    !list.any(
      tx.inputs,
      fn(input) { input.output.address.payment_credential == Script(policy) },
    )
  let output = continuation(tx, policy, agreement_id)
  expect and {
      output.address == address.from_script(policy),
      output.reference_script == None,
      assets.has_nft_strict(output.value, policy, agreement_id),
    }
  expect InlineDatum(data) = output.datum
  expect datum: AgreementDatum = data
  let party_count = list.length(datum.parties)
  expect and {
      datum.agreement_id == agreement_id,
      bytearray.length(datum.invoice_hash) == 32,
      party_count >= 2,
      party_count <= max_parties,
      list.all(
        datum.parties,
        fn(party) { party.amount > 0 && !party.deposited },
      ),
      datum.currency.policy != policy,
      datum.currency.policy != assets.ada_policy_id || datum.currency.name == assets.ada_asset_name,
    }
  let wallets = list.map(
    datum.parties,
    fn(party) { (party.wallet_policy, party.wallet_nft) },
  )
  expect list.length(list.unique(wallets)) == party_count

  let settings = read_protocol_settings(
    tx,
    settings_policy,
    settings_token_name,
  )
  let params = settings.params
  let accepted = list.expect_find(
    params.currencies,
    fn(entry) { entry.currency == datum.currency },
  )
  expect and {
      params.fee_bps >= 0,
      params.fee_bps <= 10_000,
      accepted.fee_min >= 0,
      params.max_duration > 0,
      datum.fee_bps == params.fee_bps,
      datum.fee_address == params.fee_address,
      datum.fee_min == accepted.fee_min,
    }
  expect Finite(lower) = tx.validity_range.lower_bound.bound_type
  expect and {
      strictly_before(tx.validity_range, datum.deadline),
      datum.deadline <= lower + params.max_duration,
    }

  let total = list.foldl(
    datum.parties,
    0,
    fn(party, sum) { sum + party.amount },
  )
  let shares = split_fee(
    fee(total, params.fee_bps, accepted.fee_min),
    datum.parties,
  )
  list.map(datum.parties, fn(party) { party.fee }) == shares
}

// Mint handler tests

const token = Currency { policy: test_settings_policy, name: "currency" }

const recipient = address.from_verification_key(test_policy_id)

// BLAKE2b-224 of Constr 0 [B <32 zero bytes>, I 0] in Plutus Data CBOR.
const agreement_id = #"c8e6190438a19f746cd5f54280afe11004c93806d2b87792201eb680"

fn settings() -> ProtocolSettings {
  ProtocolSettings {
    params: CofiParams {
      fee_bps: 125,
      fee_address: recipient,
      max_duration: 100,
      currencies: [
        AcceptedCurrency { currency: ada, fee_min: 7 },
        AcceptedCurrency { currency: token, fee_min: 7 },
      ],
    },
  }
}

fn agreement() -> AgreementDatum {
  let party = Party {
    wallet_policy: test_settings_policy,
    wallet_nft: "wallet 1",
    amount: 125,
    fee: 5,
    refund_to: recipient,
    deposited: False,
  }
  AgreementDatum {
    agreement_id,
    invoice_hash: #"0000000000000000000000000000000000000000000000000000000000000000",
    supplier: recipient,
    currency: ada,
    parties: [
      party,
      Party { ..party, wallet_nft: "wallet 2", amount: 75, fee: 2 },
    ],
    deadline: 200,
    fee_bps: 125,
    fee_min: 7,
    fee_address: recipient,
    opener_refund: recipient,
  }
}

fn opening_tx(datum: AgreementDatum) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [mock_input(mock_output_reference(0))],
    reference_inputs: [mock_settings_input(settings())],
    mint: assets.from_asset(test_policy_id, agreement_id, 1),
    validity_range: interval.between(100, 199),
    outputs: [
      Output {
        address: address.from_script(test_policy_id),
        value: assets.from_lovelace(3_000_000)
          |> assets.add(test_policy_id, agreement_id, 1),
        datum: InlineDatum(datum),
        reference_script: None,
      },
    ],
  }
}

fn open(tx: Transaction) -> Bool {
  cofi.mint(
    test_settings_policy,
    test_settings_token_name,
    Open { seed: mock_output_reference(0) },
    test_policy_id,
    tx,
  )
}

test opens_with_the_ada_terms_and_exact_max_duration() {
  open(opening_tx(agreement()))
}

test opens_with_five_parties_in_an_allowed_token() {
  let datum = agreement()
  expect [first, second] = datum.parties
  let added = Party { ..second, amount: 100, fee: 1 }
  let parties = [
    Party { ..first, fee: 3 },
    Party { ..second, fee: 1 },
    Party { ..added, wallet_nft: "wallet 3" },
    Party { ..added, wallet_nft: "wallet 4" },
    Party { ..added, wallet_nft: "wallet 5" },
  ]
  open(opening_tx(AgreementDatum { ..datum, parties, currency: token }))
}

test opening_requires_one_agreement_token() fail {
  let tx = opening_tx(agreement())
  open(
    Transaction {
      ..tx,
      mint: assets.from_asset(test_policy_id, agreement_id, 2),
    },
  )
}

test opening_requires_the_seed_among_spent_inputs() fail {
  let tx = opening_tx(agreement())
  open(Transaction { ..tx, inputs: [mock_input(mock_output_reference(1))] })
}

test opening_requires_the_fee_rate_from_settings() fail {
  let datum = agreement()
  open(opening_tx(AgreementDatum { ..datum, fee_bps: 126 }))
}

test opening_requires_the_currency_minimum_from_settings() fail {
  let datum = agreement()
  open(opening_tx(AgreementDatum { ..datum, fee_min: 8 }))
}

test opening_requires_the_exact_fee_split() fail {
  let datum = agreement()
  expect [first, second] = datum.parties
  let parties = [Party { ..first, fee: 4 }, Party { ..second, fee: 3 }]
  open(opening_tx(AgreementDatum { ..datum, parties }))
}

test opening_requires_at_least_two_parties() fail {
  let datum = agreement()
  expect [first, ..] = datum.parties
  open(
    opening_tx(AgreementDatum { ..datum, parties: [Party { ..first, fee: 7 }] }),
  )
}

test opening_accepts_at_most_five_parties() fail {
  let datum = agreement()
  expect [first, second] = datum.parties
  let parties = [
    Party { ..first, fee: 2 },
    Party { ..second, fee: 1 },
    Party { ..second, fee: 1, wallet_nft: "wallet 3" },
    Party { ..second, fee: 1, wallet_nft: "wallet 4" },
    Party { ..second, fee: 1, wallet_nft: "wallet 5" },
    Party { ..second, fee: 1, wallet_nft: "wallet 6" },
  ]
  open(opening_tx(AgreementDatum { ..datum, parties }))
}

test opening_requires_distinct_wallets() fail {
  let datum = agreement()
  expect [first, second] = datum.parties
  let parties = [first, Party { ..second, wallet_nft: first.wallet_nft }]
  open(opening_tx(AgreementDatum { ..datum, parties }))
}

test opening_requires_an_allowed_currency() fail {
  let datum = agreement()
  let currency = Currency { ..token, name: "unlisted" }
  open(opening_tx(AgreementDatum { ..datum, currency }))
}

test opening_excludes_currencies_from_the_agreement_policy() fail {
  let datum = agreement()
  let currency = Currency { policy: test_policy_id, name: agreement_id }
  let current = settings()
  let params = CofiParams {
    ..current.params,
    currencies: [AcceptedCurrency { currency, fee_min: 7 }],
  }
  let tx = opening_tx(AgreementDatum { ..datum, currency })
  open(
    Transaction {
      ..tx,
      reference_inputs: [mock_settings_input(ProtocolSettings { params })],
    },
  )
}

test opening_deadline_must_be_within_the_max_duration() fail {
  let tx = opening_tx(agreement())
  open(Transaction { ..tx, validity_range: interval.between(99, 199) })
}

test opening_output_contains_only_lovelace_and_the_agreement_token() fail {
  let tx = opening_tx(agreement())
  expect [output] = tx.outputs
  let value = assets.add(output.value, token.policy, token.name, 1)
  open(Transaction { ..tx, outputs: [Output { ..output, value }] })
}

test opening_uses_the_script_address_without_stake_credentials() fail {
  let tx = opening_tx(agreement())
  expect [output] = tx.outputs
  let address = address.with_delegation_key(output.address, test_policy_id)
  open(Transaction { ..tx, outputs: [Output { ..output, address }] })
}

fn close(quantity: Int) -> Bool {
  cofi.mint(
    test_settings_policy,
    test_settings_token_name,
    Close,
    test_policy_id,
    Transaction {
      ..placeholder,
      mint: assets.from_asset(test_policy_id, agreement_id, quantity),
    },
  )
}

test close_accepts_a_single_burn() {
  close(-1)
}

test close_rejects_any_other_quantity() {
  !close(-2) && !close(1)
}

// Deposit handler tests use the second party to exercise indexed updates.
fn deposit_tx(d: AgreementDatum) -> Transaction {
  expect [own] = opening_tx(d).outputs
  deposit_from(
    Input { output_reference: mock_output_reference(0), output: own },
    1,
  )
}

fn fixture_datum(output: Output) -> AgreementDatum {
  expect InlineDatum(data) = output.datum
  expect datum: AgreementDatum = data
  datum
}

fn deposit_from(input: Input, party_ix: Int) -> Transaction {
  let own = input.output
  let d = fixture_datum(own)
  expect Some(party) = list.at(d.parties, party_ix)
  let wallet = Output {
    ..own,
    address: address.from_script(party.wallet_policy),
    value: assets.from_lovelace(2_000_000)
      |> assets.add(party.wallet_policy, party.wallet_nft, 1),
    datum: transaction.NoDatum,
  }
  let amount = party.amount + party.fee
  let funded = Output {
    ..wallet,
    value: assets.add(wallet.value, d.currency.policy, d.currency.name, amount),
  }
  let updated = AgreementDatum {
    ..d,
    parties: list.indexed_map(
      d.parties,
      fn(index, current) {
        if index == party_ix {
          Party { ..current, deposited: True }
        } else {
          current
        }
      },
    ),
  }
  Transaction {
    ..placeholder,
    validity_range: interval.between(100, 199),
    inputs: [
      input,
      Input { output_reference: mock_output_reference(1), output: funded },
    ],
    outputs: [
      Output {
        ..own,
        value: assets.add(own.value, d.currency.policy, d.currency.name, amount),
        datum: InlineDatum(updated),
      },
      wallet,
    ],
  }
}

fn deposit(d: AgreementDatum, index: Int, tx: Transaction) -> Bool {
  cofi.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(d),
    Deposit { party_ix: index },
    mock_output_reference(0),
    tx,
  )
}

test deposit_ada() {
  let d = agreement()
  let tx = deposit_tx(d)
  deposit(d, 1, tx)
}

test deposit_native_token() {
  let d = AgreementDatum { ..agreement(), currency: token }
  let tx = deposit_tx(d)
  deposit(d, 1, tx)
}

fn deposit_amounts() -> Fuzzer<(Int, Bool)> {
  fuzz.tuple(fuzz.int_between(1, 1_000_000), fuzz.bool())
}

fn deposit_with_continuation_delta(sample: (Int, Bool), delta: Int) -> Bool {
  let (amount, in_ada) = sample
  let base = agreement()
  expect [first, second] = base.parties
  let total = first.amount + amount
  let commission = fee(total, base.fee_bps, base.fee_min)
  let second_fee = commission * amount / total
  let currency = if in_ada {
    ada
  } else {
    token
  }
  let datum = AgreementDatum {
    ..base,
    currency,
    parties: [
      Party { ..first, fee: commission - second_fee },
      Party { ..second, amount, fee: second_fee },
    ],
  }
  let tx = deposit_tx(datum)
  expect [out, wallet] = tx.outputs
  let continuation_value = assets.add(
    out.value,
    currency.policy,
    currency.name,
    delta,
  )
  deposit(
    datum,
    1,
    Transaction {
      ..tx,
      outputs: [Output { ..out, value: continuation_value }, wallet],
    },
  )
}

test deposit_accepts_the_exact_continuation_amount(sample via deposit_amounts()) {
  deposit_with_continuation_delta(sample, 0)
}

test deposit_rejects_one_unit_less_in_continuation(
  sample via deposit_amounts(),
) fail {
  deposit_with_continuation_delta(sample, -1)
}

test deposit_rejects_one_unit_more_in_continuation(
  sample via deposit_amounts(),
) fail {
  deposit_with_continuation_delta(sample, 1)
}

test deposit_requires_the_agreement_token_in_the_continuation() fail {
  let datum = agreement()
  let tx = deposit_tx(datum)
  expect [out, wallet] = tx.outputs
  let value = assets.add(out.value, test_policy_id, agreement_id, -1)
  deposit(
    datum,
    1,
    Transaction { ..tx, outputs: [Output { ..out, value }, wallet] },
  )
}

test deposit_rejects_an_extra_agreement_token_in_the_continuation() fail {
  let datum = agreement()
  let tx = deposit_tx(datum)
  expect [out, wallet] = tx.outputs
  let value = assets.add(out.value, test_policy_id, "other agreement", 1)
  deposit(
    datum,
    1,
    Transaction { ..tx, outputs: [Output { ..out, value }, wallet] },
  )
}

fn deposit_with_wallet_outflow_delta(delta: Int) -> Bool {
  let datum = agreement()
  let tx = deposit_tx(datum)
  expect [own, wallet] = tx.inputs
  let value = assets.add(wallet.output.value, ada.policy, ada.name, delta)
  let funded = Input { ..wallet, output: Output { ..wallet.output, value } }
  deposit(datum, 1, Transaction { ..tx, inputs: [own, funded] })
}

test deposit_rejects_wallet_outflow_below_the_agreed_amount() fail {
  deposit_with_wallet_outflow_delta(-1)
}

test deposit_rejects_wallet_outflow_above_the_agreed_amount() fail {
  deposit_with_wallet_outflow_delta(1)
}

test deposit_negative_index() fail {
  let d = agreement()
  let tx = deposit_tx(d)
  deposit(d, -1, tx)
}

test deposit_past_last_index() fail {
  let d = agreement()
  let tx = deposit_tx(d)
  deposit(d, 2, tx)
}

test deposit_other_wallet() fail {
  let d = agreement()
  let tx = deposit_tx(d)
  expect [first, second] = d.parties
  expect [own, funded] = tx.inputs
  expect [out, wallet] = tx.outputs
  let change_nft = fn(value) {
    value
      |> assets.add(second.wallet_policy, second.wallet_nft, -1)
      |> assets.add(first.wallet_policy, first.wallet_nft, 1)
  }
  deposit(
    d,
    1,
    Transaction {
      ..tx,
      inputs: [
        own,
        Input {
          ..funded,
          output: Output {
            ..funded.output,
            value: change_nft(funded.output.value),
          },
        },
      ],
      outputs: [out, Output { ..wallet, value: change_nft(wallet.value) }],
    },
  )
}

test deposit_expired() fail {
  let d = agreement()
  let tx = deposit_tx(d)
  deposit(d, 1, Transaction { ..tx, validity_range: interval.after(200) })
}

test deposit_unbounded() fail {
  let d = agreement()
  let tx = deposit_tx(d)
  deposit(d, 1, Transaction { ..tx, validity_range: interval.everything })
}

test deposit_mint() fail {
  let d = agreement()
  let tx = deposit_tx(d)
  deposit(
    d,
    1,
    Transaction { ..tx, mint: assets.from_asset(test_policy_id, "extra", 1) },
  )
}

test deposit_extra_lovelace() fail {
  let d = AgreementDatum { ..agreement(), currency: token }
  let tx = deposit_tx(d)
  expect [out, wallet] = tx.outputs
  deposit(
    d,
    1,
    Transaction {
      ..tx,
      outputs: [
        Output { ..out, value: assets.add(out.value, "", "", 1) },
        wallet,
      ],
    },
  )
}

test deposit_missing_fee() fail {
  let d = AgreementDatum { ..agreement(), currency: token }
  let tx = deposit_tx(d)
  expect [out, wallet] = tx.outputs
  deposit(
    d,
    1,
    Transaction {
      ..tx,
      outputs: [
        Output {
          ..out,
          value: assets.add(out.value, token.policy, token.name, -2),
        },
        wallet,
      ],
    },
  )
}

test deposit_other_asset() fail {
  let d = AgreementDatum { ..agreement(), currency: token }
  let tx = deposit_tx(d)
  expect [out, wallet] = tx.outputs
  deposit(
    d,
    1,
    Transaction {
      ..tx,
      outputs: [
        Output {
          ..out,
          value: assets.add(out.value, token.policy, "other", 77)
            |> assets.add(token.policy, token.name, -77),
        },
        wallet,
      ],
    },
  )
}

test deposit_changed_terms() fail {
  let d = AgreementDatum { ..agreement(), currency: token }
  let tx = deposit_tx(d)
  expect [out, wallet] = tx.outputs
  expect InlineDatum(data) = out.datum
  expect updated: AgreementDatum = data
  deposit(
    d,
    1,
    Transaction {
      ..tx,
      outputs: [
        Output {
          ..out,
          datum: InlineDatum(AgreementDatum { ..updated, deadline: 201 }),
        },
        wallet,
      ],
    },
  )
}

test deposit_personal_wallet() fail {
  let d = agreement()
  let tx = deposit_tx(d)
  expect [_, party] = d.parties
  expect [own, funded] = tx.inputs
  expect [out, wallet] = tx.outputs
  let personal = fn(output: Output) {
    Output {
      ..output,
      address: recipient,
      value: assets.add(output.value, party.wallet_policy, party.wallet_nft, -1),
    }
  }
  deposit(
    d,
    1,
    Transaction {
      ..tx,
      inputs: [own, Input { ..funded, output: personal(funded.output) }],
      outputs: [out, personal(wallet)],
    },
  )
}

test deposit_rejects_a_wallet_token_at_a_personal_address() fail {
  let d = agreement()
  let tx = deposit_tx(d)
  expect [own, funded] = tx.inputs
  expect [out, wallet] = tx.outputs
  let personal = Input {
    ..funded,
    output: Output { ..funded.output, address: recipient },
  }
  deposit(
    d,
    1,
    Transaction {
      ..tx,
      inputs: [own, personal],
      outputs: [out, Output { ..wallet, address: recipient }],
    },
  )
}

test deposit_two_agreements() fail {
  let d = agreement()
  let tx = deposit_tx(d)
  expect [own, wallet] = tx.inputs
  deposit(
    d,
    1,
    Transaction {
      ..tx,
      inputs: [
        own,
        wallet,
        Input { ..own, output_reference: mock_output_reference(2) },
      ],
    },
  )
}

test deposit_already_deposited() fail {
  let d = {
    let base = agreement()
    expect [a, b] = base.parties
    AgreementDatum { ..base, parties: [a, Party { ..b, deposited: True }] }
  }
  let tx = deposit_tx(d)
  deposit(d, 1, tx)
}

fn fully_deposited(currency: Currency) -> AgreementDatum {
  let d = agreement()
  AgreementDatum {
    ..d,
    currency,
    parties: list.map(d.parties, fn(p) { Party { ..p, deposited: True } }),
  }
}

fn settlement(d: AgreementDatum) -> Transaction {
  expect [own] = opening_tx(d).outputs
  let value = assets.add(own.value, d.currency.policy, d.currency.name, 207)
  let payout = Output {
    ..own,
    address: d.supplier,
    datum: InlineDatum(d.agreement_id),
    value: assets.from_lovelace(3_000_000)
      |> assets.add(d.currency.policy, d.currency.name, 207),
  }
  Transaction {
    ..placeholder,
    inputs: [
      Input {
        output_reference: mock_output_reference(0),
        output: Output { ..own, value },
      },
    ],
    outputs: [payout],
    mint: assets.from_asset(test_policy_id, agreement_id, -1),
    validity_range: interval.between(100, 199),
  }
}

fn settle(d: AgreementDatum, tx: Transaction) -> Bool {
  cofi.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(d),
    Settle,
    mock_output_reference(0),
    tx,
  )
}

test settle_ada() {
  let d = fully_deposited(ada)
  settle(d, settlement(d))
}

test settle_token() {
  let d = fully_deposited(token)
  settle(d, settlement(d))
}

test settle_rejects_missing_share() fail {
  let d = agreement()
  let tx = settlement(d)
  settle(d, tx)
}

test settle_rejects_deadline() fail {
  let d = fully_deposited(token)
  let tx = settlement(d)
  settle(d, Transaction { ..tx, validity_range: interval.between(190, 200) })
}

test settle_rejects_missing_burn() fail {
  let d = fully_deposited(token)
  let tx = settlement(d)
  settle(d, Transaction { ..tx, mint: assets.zero })
}

test settle_rejects_wrong_burn() fail {
  let d = fully_deposited(token)
  let tx = settlement(d)
  settle(
    d,
    Transaction { ..tx, mint: assets.from_asset(test_policy_id, "other", -1) },
  )
}

test settle_rejects_cofi_output() fail {
  let d = fully_deposited(token)
  let tx = settlement(d)
  expect [out] = tx.outputs
  settle(
    d,
    Transaction {
      ..tx,
      outputs: [
        out,
        Output { ..out, address: address.from_script(test_policy_id) },
      ],
    },
  )
}

test settle_rejects_wrong_address() fail {
  let d = fully_deposited(token)
  let tx = settlement(d)
  expect [out] = tx.outputs
  settle(
    d,
    Transaction {
      ..tx,
      outputs: [
        Output {
          ..out,
          address: address.from_verification_key(test_settings_policy),
        },
      ],
    },
  )
}

test settle_rejects_wrong_asset() fail {
  let d = fully_deposited(token)
  let tx = settlement(d)
  expect [out] = tx.outputs
  settle(
    d,
    Transaction {
      ..tx,
      outputs: [Output { ..out, value: assets.from_lovelace(3_000_207) }],
    },
  )
}

test settle_rejects_missing_tag() fail {
  let d = fully_deposited(token)
  let tx = settlement(d)
  expect [out] = tx.outputs
  settle(
    d,
    Transaction {
      ..tx,
      outputs: [Output { ..out, datum: transaction.NoDatum }],
    },
  )
}

test settle_rejects_unpaid_fee_at_shared_address() fail {
  let d = fully_deposited(token)
  let tx = settlement(d)
  expect [out] = tx.outputs
  settle(
    d,
    Transaction {
      ..tx,
      outputs: [
        Output {
          ..out,
          value: assets.add(out.value, token.policy, token.name, -7),
        },
      ],
    },
  )
}

test settle_rejects_missing_base() fail {
  let d = fully_deposited(token)
  let tx = settlement(d)
  expect [out] = tx.outputs
  settle(
    d,
    Transaction {
      ..tx,
      outputs: [Output { ..out, value: assets.add(out.value, "", "", -1) }],
    },
  )
}

test settle_pays_each_distinct_recipient() {
  let d = AgreementDatum {
    ..fully_deposited(token),
    fee_address: address.from_verification_key(test_settings_policy),
    opener_refund: address.from_script(test_settings_policy),
  }
  let tx = settlement(d)
  expect [out] = tx.outputs
  let outputs = [
    Output { ..out, value: assets.from_asset(token.policy, token.name, 200) },
    Output {
      ..out,
      address: d.fee_address,
      value: assets.from_asset(token.policy, token.name, 7),
    },
    Output {
      ..out,
      address: d.opener_refund,
      value: assets.from_lovelace(3_000_000),
    },
  ]
  settle(d, Transaction { ..tx, outputs })
}

fn next_deposit(input: Input, party_ix: Int) -> Input {
  let tx = deposit_from(input, party_ix)
  expect
    cofi.spend(
      test_settings_policy,
      test_settings_token_name,
      Some(fixture_datum(input.output)),
      Deposit { party_ix },
      input.output_reference,
      tx,
    )
  expect [output, _] = tx.outputs
  Input {
    output_reference: OutputReference {
      transaction_id: blake2b_256(cbor.serialise(input.output_reference)),
      output_index: 0,
    },
    output,
  }
}

test opens_funds_and_settles_a_three_party_token_agreement() {
  let template = agreement()
  expect [first, second] = template.parties
  let datum = AgreementDatum {
    ..template,
    currency: token,
    supplier: address.from_verification_key(test_settings_policy),
    opener_refund: address.from_script(test_settings_policy),
    parties: [
      Party { ..first, amount: 400, fee: 6 },
      Party { ..second, amount: 300, fee: 3 },
      Party { ..second, wallet_nft: "wallet 3", amount: 300, fee: 3 },
    ],
  }
  let opening = opening_tx(datum)
  expect open(opening)
  expect [output] = opening.outputs
  let funded = Input { output_reference: mock_output_reference(2), output }
    |> next_deposit(2)
    |> next_deposit(0)
    |> next_deposit(1)
  let ready = fixture_datum(funded.output)
  expect
    list.map(ready.parties, fn(party) { party.deposited }) == [True, True, True]
  expect
    assets.quantity_of(funded.output.value, token.policy, token.name) == 1_012

  let tx = Transaction {
    ..placeholder,
    inputs: [funded],
    validity_range: opening.validity_range,
    mint: assets.from_asset(test_policy_id, agreement_id, -1),
    outputs: [
      Output {
        ..output,
        address: ready.supplier,
        value: assets.from_lovelace(2_000_000)
          |> assets.add(token.policy, token.name, 1_000),
        datum: InlineDatum(agreement_id),
      },
      Output {
        ..output,
        address: ready.fee_address,
        value: assets.from_lovelace(2_000_000)
          |> assets.add(token.policy, token.name, 12),
        datum: InlineDatum(agreement_id),
      },
      Output {
        ..output,
        address: ready.opener_refund,
        value: assets.from_lovelace(3_000_000),
        datum: InlineDatum(agreement_id),
      },
    ],
  }
  and {
    cofi.spend(
      test_settings_policy,
      test_settings_token_name,
      Some(ready),
      Settle,
      funded.output_reference,
      tx,
    ),
    cofi.mint(
      test_settings_policy,
      test_settings_token_name,
      Close,
      test_policy_id,
      tx,
    ),
  }
}

// Refund handler tests. The first party has deposited and the second has not,
// and every payout goes to its own address.
fn refundable(currency: Currency) -> AgreementDatum {
  let d = agreement()
  expect [first, second] = d.parties
  AgreementDatum {
    ..d,
    currency,
    opener_refund: address.from_script(test_settings_policy),
    parties: [
      Party { ..first, refund_to: refund_address(first), deposited: True },
      Party { ..second, refund_to: refund_address(second) },
    ],
  }
}

fn refund_address(party: Party) -> address.Address {
  address.from_verification_key(party.wallet_nft)
}

fn refund_tx(d: AgreementDatum) -> Transaction {
  expect [own] = opening_tx(d).outputs
  let deposited = list.filter(d.parties, fn(p) { p.deposited })
  let value = list.foldl(
    deposited,
    own.value,
    fn(p, v) {
      assets.add(v, d.currency.policy, d.currency.name, p.amount + p.fee)
    },
  )
  let tagged = Output { ..own, datum: InlineDatum(d.agreement_id) }
  let shares = list.map(
    deposited,
    fn(p) {
      Output {
        ..tagged,
        address: p.refund_to,
        value: assets.from_asset(
          d.currency.policy,
          d.currency.name,
          p.amount + p.fee,
        ),
      }
    },
  )
  Transaction {
    ..placeholder,
    inputs: [
      Input {
        output_reference: mock_output_reference(0),
        output: Output { ..own, value },
      },
    ],
    outputs: [
      Output {
        ..tagged,
        address: d.opener_refund,
        value: assets.from_lovelace(3_000_000),
      },
      ..shares
    ],
    mint: assets.from_asset(test_policy_id, agreement_id, -1),
    validity_range: interval.after(200),
  }
}

fn refund(d: AgreementDatum, tx: Transaction) -> Bool {
  cofi.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(d),
    Refund,
    mock_output_reference(0),
    tx,
  )
}

test refund_ada() {
  let d = refundable(ada)
  refund(d, refund_tx(d))
}

test refund_token() {
  let d = refundable(token)
  refund(d, refund_tx(d))
}

test refund_without_deposits_returns_only_base() {
  let d = agreement()
  let tx = refund_tx(d)
  expect [_] = tx.outputs
  refund(d, tx)
}

test refund_five_parties_three_deposited() {
  let d = refundable(token)
  expect [first, second] = d.parties
  let party = fn(nft, deposited) {
    let p = Party { ..second, wallet_nft: nft, deposited }
    Party { ..p, refund_to: refund_address(p) }
  }
  let parties = [
    first,
    second,
    party("wallet 3", True),
    party("wallet 4", False),
    party("wallet 5", True),
  ]
  let d = AgreementDatum { ..d, parties }
  let tx = refund_tx(d)
  expect [_, _, _, _] = tx.outputs
  refund(d, tx)
}

test refund_at_the_deadline_with_finite_upper_bound() {
  let d = refundable(token)
  let tx = refund_tx(d)
  refund(d, Transaction { ..tx, validity_range: interval.between(200, 260) })
}

test refund_rejects_before_deadline() fail {
  let d = refundable(token)
  let tx = refund_tx(d)
  refund(d, Transaction { ..tx, validity_range: interval.between(199, 260) })
}

test refund_rejects_unbounded_lower_bound() fail {
  let d = refundable(token)
  let tx = refund_tx(d)
  refund(d, Transaction { ..tx, validity_range: interval.before(260) })
}

test refund_rejects_missing_share() fail {
  let d = refundable(token)
  let tx = refund_tx(d)
  expect [base, _] = tx.outputs
  refund(d, Transaction { ..tx, outputs: [base] })
}

test refund_rejects_share_without_fee() fail {
  let d = refundable(token)
  let tx = refund_tx(d)
  expect [base, share] = tx.outputs
  let value = assets.add(share.value, token.policy, token.name, -5)
  refund(d, Transaction { ..tx, outputs: [base, Output { ..share, value }] })
}

test refund_rejects_share_to_another_address() fail {
  let d = refundable(token)
  let tx = refund_tx(d)
  expect [base, share] = tx.outputs
  let address = address.from_verification_key(test_settings_policy)
  refund(d, Transaction { ..tx, outputs: [base, Output { ..share, address }] })
}

test refund_rejects_share_in_another_asset() fail {
  let d = refundable(token)
  let tx = refund_tx(d)
  expect [base, share] = tx.outputs
  let value = assets.from_lovelace(130)
  refund(d, Transaction { ..tx, outputs: [base, Output { ..share, value }] })
}

test refund_rejects_missing_base() fail {
  let d = refundable(ada)
  let tx = refund_tx(d)
  expect [base, share] = tx.outputs
  let value = assets.add(base.value, "", "", -1)
  refund(d, Transaction { ..tx, outputs: [Output { ..base, value }, share] })
}

test refund_rejects_missing_tag() fail {
  let d = refundable(token)
  let tx = refund_tx(d)
  expect [base, share] = tx.outputs
  refund(
    d,
    Transaction {
      ..tx,
      outputs: [base, Output { ..share, datum: transaction.NoDatum }],
    },
  )
}

test refund_rejects_missing_burn() fail {
  let d = refundable(token)
  let tx = refund_tx(d)
  refund(d, Transaction { ..tx, mint: assets.zero })
}

test refund_rejects_wrong_burn() fail {
  let d = refundable(token)
  let tx = refund_tx(d)
  refund(
    d,
    Transaction { ..tx, mint: assets.from_asset(test_policy_id, "other", -1) },
  )
}

test refund_rejects_cofi_output() fail {
  let d = refundable(token)
  let tx = refund_tx(d)
  expect [base, share] = tx.outputs
  let kept = Output { ..base, address: address.from_script(test_policy_id) }
  refund(d, Transaction { ..tx, outputs: [base, share, kept] })
}

test refund_rejects_two_agreements() fail {
  let d = refundable(token)
  let tx = refund_tx(d)
  expect [own] = tx.inputs
  let other = Input { ..own, output_reference: mock_output_reference(1) }
  refund(d, Transaction { ..tx, inputs: [own, other] })
}

// With an ADA agreement and refund_to == opener_refund, one output must cover
// base and the share together (§5.3, T3).
fn shared_refund() -> AgreementDatum {
  let d = agreement()
  expect [first, second] = d.parties
  AgreementDatum { ..d, parties: [Party { ..first, deposited: True }, second] }
}

test refund_aggregates_a_shared_address() {
  let d = shared_refund()
  let tx = refund_tx(d)
  expect [base, _] = tx.outputs
  let value = assets.from_lovelace(3_000_130)
  refund(d, Transaction { ..tx, outputs: [Output { ..base, value }] })
}

test refund_rejects_one_output_for_two_requirements() fail {
  let d = shared_refund()
  let tx = refund_tx(d)
  expect [base, _] = tx.outputs
  refund(d, Transaction { ..tx, outputs: [base] })
}
