# Co-financing protocol (`cofi`)

> Status: draft for review. The source of intent for `on-chain/validators/cofi.ak`
> and the off-chain builders. If the code and this document disagree, one of
> them is wrong: flag it, do not silently pick one.

## 1. Summary

Two organizations agree to pay one invoice together. Each one reserves its
share **from the treasury it already controls**: a Smart Wallet from
[ContractsLibrary](https://github.com/input-output-hk/contracts-library)
v0.2.0. The supplier is paid the full amount in a single transaction, and only
once both shares are in. If the deadline passes first, each organization gets
back exactly what it put in.

Example: an auditor invoices 1,000 ADA. A sponsor reserves 800 ADA from its
treasury, the community reserves 200 ADA from its own. Before the deadline,
anyone can settle: the auditor receives 1,000 ADA minus the protocol fee, the
protocol treasury receives the fee. If the community never deposits, after the
deadline anyone can trigger the refund and the sponsor's 800 ADA go back to the
refund address it agreed to.

The protocol is one Aiken **multivalidator**, `cofi`: a minting policy and a
spending validator that share one script hash. That hash is both the policy id
of every agreement token and the payment credential of the address where every
agreement lives, so all agreements can be listed from a single address.

What makes it more than a split-payment escrow: a deposit is accepted only if
the **same transaction spends the party's Smart Wallet** (identified by its
NFT) and that wallet loses exactly the agreed amount. A signature from a
person, or funds from a personal wallet, are not enough.

## 2. Actors

| Actor | Role | Trust |
|---|---|---|
| Opener | Builds the agreement: pays the min-ADA of the agreement UTxO and mints its token. Usually one of the two organizations. | None. A badly built agreement just expires and refunds. |
| Party (×2) | An organization with a Smart Wallet. Its wallet members authorize the deposit of its share. Depositing means accepting the terms in the datum. | Its own wallet's M-of-N rules. |
| Supplier | Receives `total - fee` on settlement. Never signs anything in this protocol. | None. |
| Protocol admin | Owns the protocol Settings instance (`fee_bps`, `fee_min`, `fee_address`, `max_duration`). | Can change terms for **future** agreements only. |
| Anyone | May submit `Settle` (before the deadline, both shares in) or `Refund` (at or after the deadline). Funds can only go to the addresses fixed in the datum. | None. |

## 3. Assets and their identity

- **Agreement token.** One token under the `cofi` policy.
  - Asset name: `agreement_id = blake2b_224(cbor.serialise(seed))`. Here `seed`
    is the `OutputReference` that the opening transaction spends, serialised as
    Plutus Data (`Constr 0 [B tx_id, I output_index]`). The opening transaction
    must spend `seed`, and a UTxO can be spent only once, so each agreement
    gets a distinct name without the script hash changing.
  - It is minted once (`Open`) and burned once (`Close`, together with
    `Settle` or `Refund`). In between it never leaves the agreement UTxO.
- **Agreement UTxO.** It lives at the `cofi` address
  `Address { payment_credential: Script(cofi_hash), stake_credential: None }`.
  It carries the agreement token, lovelace, and an inline `AgreementDatum`
  (§4), and nothing else. Its lovelace is always `base + Σ amount of deposited
  parties`, where `base` is the min-ADA the opener paid.
- **Smart Wallet NFT (per party).** ContractsLibrary mints it once under the
  wallet's own policy. That policy is the wallet script hash, and the wallet
  address has payment credential `Script(wallet_hash)` (Smart Wallet spec
  §4.2). A party is identified by the pair `(wallet_policy, wallet_nft)`.
- **Protocol Settings NFT.** It identifies the protocol Settings UTxO, an
  instance of ContractsLibrary's `settings_typed` validator. Its policy and
  token name are **validator parameters** of `cofi` (§5.1), never read from a
  datum or redeemer.
- **Wallet Settings NFT (per wallet).** Each Smart Wallet reads its
  `WalletConfig { members, threshold }` from its own Settings instance. That
  value has two fields, so the wallet uses the untyped `settings` variant:
  `settings_typed` only admits `Constr(0, [_])`. `cofi` never reads it; the
  wallet's own validator does.

## 4. Datum

Inline datum of the agreement UTxO. Times are POSIX **milliseconds**, amounts
are **lovelace**.

```aiken
pub type Party {
  wallet_policy: PolicyId,   // Smart Wallet script hash = its NFT policy
  wallet_nft: AssetName,     // Smart Wallet NFT asset name
  amount: Int,               // share of this party, lovelace, > 0
  refund_to: Address,        // where this share goes on Refund
  deposited: Bool,           // False at Open, True after its Deposit
}

pub type AgreementDatum {
  agreement_id: AssetName,   // = the agreement token's asset name
  invoice_hash: ByteArray,   // sha256 of the invoice document, 32 bytes
  supplier: Address,         // receives total - fee on Settle
  parties: List<Party>,      // exactly 2
  deadline: Int,             // POSIX ms
  fee_bps: Int,              // copied from protocol Settings at Open
  fee_min: Int,              // copied from protocol Settings at Open, lovelace
  fee_address: Address,      // copied from protocol Settings at Open
  opener_refund: Address,    // receives `base` on Settle or Refund
}
```

Derived values:

- `total = Σ parties[i].amount`
- `fee = max(fee_min, total * fee_bps / 10000)` (integer division, rounds down)
- `deposited_sum = Σ amount of parties with deposited = True`
- `base = lovelace(agreement UTxO) - deposited_sum`

Protocol Settings value (the `current` field of the Settings datum). It is
wrapped in a single field because `settings_typed` requires `Constr(0, [_])`:

```aiken
pub type CofiParams {
  fee_bps: Int,          // 0..=10000
  fee_min: Int,          // lovelace, >= 0
  fee_address: Address,
  max_duration: Int,     // ms, > 0: longest allowed span from Open to deadline
}

pub type ProtocolSettings {
  params: CofiParams,
}
```

## 5. Validator `cofi`

### 5.1 Parameters

| Parameter | Type | Meaning |
|---|---|---|
| `settings_policy` | `PolicyId` | Policy of the protocol Settings NFT. |
| `settings_token_name` | `AssetName` | Asset name of the protocol Settings NFT. |

`own_policy` below is the script's own hash: the policy id of agreement tokens
and the payment credential of agreement UTxOs.

### 5.2 Redeemers

```aiken
pub type MintRedeemer {
  Open { seed: OutputReference }   // constructor 0
  Close                            // constructor 1
}

pub type SpendRedeemer {
  Deposit { party_ix: Int }        // constructor 0
  Settle                           // constructor 1
  Refund                           // constructor 2
}
```

### 5.3 Shared definitions

- **Cofi inputs / outputs:** inputs or outputs whose address has payment
  credential `Script(own_policy)`.
- **Strictly before the deadline:** the validity range's upper bound is
  `Finite(u)` and either `u < deadline`, or `u == deadline` with an exclusive
  bound. Every instant of the range is then `< deadline`. An infinite upper
  bound is rejected.
- **At or after the deadline:** the validity range's lower bound is `Finite(l)`
  and `l >= deadline`. An infinite lower bound is rejected.
- **Paid to `a`:** the sum of the lovelace of every output whose address equals
  `a` (payment **and** stake credential) **and** whose datum is
  `InlineDatum(agreement_id)`. The tag binds each payout to this agreement (see
  §8, T2). When several roles share an address (for example
  `supplier == fee_address`, or both `refund_to` equal `opener_refund`), the
  required amounts for that address are **added up**, and the sum must be paid
  to it.

### 5.4 Mint `Open { seed }`

Creates an agreement.

1. `seed` is spent by the transaction (it is among `inputs`).
2. The mint under `own_policy` is exactly `[(agreement_id, +1)]` with
   `agreement_id = blake2b_224(cbor.serialise(seed))`.
3. Exactly one cofi output exists. It:
   - has address `Address { Script(own_policy), None }`;
   - has value = some lovelace plus exactly 1 `agreement_id` under
     `own_policy`, and no other asset;
   - has `InlineDatum(d)` with `d: AgreementDatum`, and no reference script.
4. The datum is well formed:
   - `d.agreement_id == agreement_id`, and `length(d.invoice_hash) == 32`;
   - `d.parties` has exactly 2 entries, every `amount > 0`, and every
     `deposited == False`;
   - the two parties' `(wallet_policy, wallet_nft)` pairs differ;
   - `fee < total` (the supplier always receives something).
5. Fee terms equal the protocol Settings value. A reference input holds the
   Settings NFT `(settings_policy, settings_token_name)`, read with
   `contracts_library/settings/utils.get_settings_datum`, and its
   `current` decodes to `ProtocolSettings { params: p }`. Then
   `d.fee_bps == p.fee_bps`, `d.fee_min == p.fee_min`,
   `d.fee_address == p.fee_address`, `0 <= p.fee_bps <= 10000` and
   `p.fee_min >= 0`.
6. Time: the range is strictly before `d.deadline` (§5.3), its lower bound is
   `Finite(l)`, and `d.deadline <= l + p.max_duration`.

No signature is required. Opening commits nobody: a party accepts the terms by
depositing.

### 5.5 Mint `Close`

Burns an agreement token. The mint under `own_policy` is exactly one entry
`[(name, -1)]`. Burning requires spending the agreement UTxO, which runs the
spend validator. That validator only allows it under `Settle` or `Refund`
(below), and it checks that `name` is that agreement's `agreement_id`.

### 5.6 Spend: checks common to every redeemer

- The datum is present and decodes to `AgreementDatum` (`d`).
- **Exactly one cofi input** in the transaction: the one being validated (the
  own input, located by `own_ref`).
- The own input carries exactly 1 `d.agreement_id` under `own_policy`.

### 5.7 Spend `Deposit { party_ix }`

A party reserves its share.

1. `party_ix` is 0 or 1. Let `p = d.parties[party_ix]`, and `p.deposited == False`.
2. The range is strictly before `d.deadline`.
3. **Wallet origin.** An input (spent, not referenced) has payment credential
   `Script(p.wallet_policy)` and holds the NFT `(p.wallet_policy, p.wallet_nft)`.
   Let `w_in` be its lovelace, and let `w_out` be the lovelace of
   `smart_wallet/checks.sum_at_credential(outputs, Script(p.wallet_policy), p.wallet_nft)`
   (NFT-bearing wallet outputs only). Then `w_in - w_out == p.amount`
   **exactly**.
4. Exactly one cofi output, the continuation. It:
   - has the same address as the own input;
   - has value **equal** to the own input's value plus `p.amount` lovelace,
     so the same token and no new assets;
   - has `InlineDatum(d')` where `d'` is `d` with only
     `parties[party_ix].deposited` set to `True`. The comparison is full
     structural equality;
   - has no reference script.
5. Nothing is minted or burned under `own_policy`.

The transaction fee and the collateral must come from another wallet (an
operational key wallet of the organization). If the Smart Wallet paid them, its
loss would exceed `amount` and rule 3 would fail.

### 5.8 Spend `Settle`

Pays the supplier. Anyone can submit it.

1. Every party has `deposited == True`.
2. The range is strictly before `d.deadline`.
3. The mint under `own_policy` is exactly `[(d.agreement_id, -1)]` (`Close`).
4. No cofi output.
5. Payouts, summed per address (§5.3):
   `paid(d.supplier) >= total - fee`, `paid(d.fee_address) >= fee`, and
   `paid(d.opener_refund) >= base`.

### 5.9 Spend `Refund`

Returns the shares after the deadline. Anyone can submit it.

1. The range is at or after `d.deadline`.
2. The mint under `own_policy` is exactly `[(d.agreement_id, -1)]` (`Close`).
3. No cofi output.
4. Payouts, summed per address (§5.3): for every party with
   `deposited == True`, `paid(refund_to) >= amount`, and
   `paid(d.opener_refund) >= base`. No fee is charged.

A refund with no deposits is valid. It only returns `base` and burns the token.

### 5.10 Transactions

| Transaction | Inputs | Reference inputs | Mint | Outputs |
|---|---|---|---|---|
| Open | `seed` + opener funds | protocol Settings | `+1 agreement_id` (`Open`) | agreement UTxO (`base` + token + datum) |
| Deposit | agreement UTxO (`Deposit`), party wallet (`Spend`), operational wallet | that wallet's Settings | — | agreement continuation (+`amount`), wallet continuation (−`amount`) |
| Settle | agreement UTxO (`Settle`) + fee payer | — | `-1 agreement_id` (`Close`) | supplier, fee address, opener refund, each tagged with `agreement_id` |
| Refund | agreement UTxO (`Refund`) + fee payer | — | `-1 agreement_id` (`Close`) | each deposited party's `refund_to`, opener refund, each tagged |

## 6. State machine

The state is derived from the datum flags and the clock. It is not stored.

```
           Deposit(A)            Deposit(B)
  Open ───────────────▶ Partial ───────────────▶ Ready ──Settle──▶ Paid (token burned)
   │  └──Deposit(B)──▶ Partial ──Deposit(A)──▶─┘    │
   │                     │                          │
   └── deadline passes ──┴──── deadline passes ─────┴──Refund──▶ Refunded (token burned)
```

| State | Datum | Allowed before deadline | Allowed at/after deadline |
|---|---|---|---|
| Open | both `deposited = False` | Deposit(0), Deposit(1) | Refund (returns `base`) |
| Partial | exactly one `True` | Deposit of the missing party | Refund |
| Ready | both `True` | Settle | Refund |
| Paid / Refunded | UTxO spent, token burned | — | — |

The deadline splits time cleanly: every instant is either strictly before
(Deposit, Settle) or at/after (Refund), so the two branches never overlap.

## 7. Invariants

1. **Unique identity.** At most one agreement token ever exists per
   `agreement_id`. Its name derives from a seed that `Open` spends.
2. **Token custody.** While an agreement is alive, its token sits in exactly
   one UTxO at the cofi address, alone with lovelace. It leaves only by being
   burned in `Settle` or `Refund`.
3. **Immutable terms.** Between `Open` and the end, the only datum change
   is one `deposited` flag going from `False` to `True`, once per party.
4. **Exact accounting.** The agreement UTxO's lovelace is always
   `base + deposited_sum`. Each `Deposit` adds exactly `amount`, and no other
   asset ever enters.
5. **Institutional origin.** A party is marked deposited only in a
   transaction that spends its Smart Wallet and in which that wallet loses
   exactly the party's `amount` of lovelace.
6. **All or nothing.** The supplier is paid only when every party has
   deposited, and then receives `total - fee` in one transaction.
7. **Recoverability.** From the deadline on, anyone can return each
   deposited share to its `refund_to` and `base` to `opener_refund`. No single
   party can block it.
8. **Fixed destinations.** Funds leave an agreement only to `supplier`,
   `fee_address`, the parties' `refund_to`, and `opener_refund`, in the
   amounts above.
9. **One agreement per transaction.** No transaction spends two cofi inputs,
   and none combines `Open` with a spend of an agreement.
10. **Fee frozen at Open.** Later changes to the protocol Settings do not
    affect an open agreement.
11. **Finite time.** Every time-dependent rule requires a finite bound on the
    side it checks. Times are milliseconds throughout.

## 8. Threat model

### 8.1 Defended

| # | Threat | Defense |
|---|---|---|
| T1 | **Double satisfaction across agreements.** One payout or deposit counted for two agreements. | Exactly one cofi input per transaction (§5.6), invariant 9. |
| T2 | **Double satisfaction across protocols.** A payout to `supplier` that also satisfies another script in the same transaction. | Payouts count only with inline datum `agreement_id` (§5.3). |
| T3 | **Phantom token.** A fake agreement UTxO without the token, or a continuation that drops the token or adds others. | The own input must carry the token (§5.6). Deposit's continuation value is exactly input + `amount` (§5.7.4). Open allows only the token plus lovelace (§5.4.3). |
| T4 | **Second mint.** Minting two tokens, or minting without spending the seed. | Open's exact mint and seed check (§5.4.1-2). |
| T5 | **Time manipulation.** Open-ended ranges, or a deposit/settle straddling the deadline. | Finite bounds and the before/at-or-after split (§5.3). |
| T6 | **Term tampering.** Changing `supplier`, `deadline`, amounts or fee on a deposit. | Full datum equality except one flag (§5.7.4). |
| T7 | **Non-institutional deposit.** Funds from a personal wallet, or from another organization's wallet. | The wallet input must hold that party's NFT at its script credential, and lose exactly `amount` (§5.7.3). |
| T8 | **Double deposit.** The same party deposits twice. | `p.deposited == False` is required, then set to `True`. |
| T9 | **Double settlement.** | The UTxO is spent and the token burned; there is no continuation (§5.8). |
| T10 | **Wrong payee or short fee.** | Per-address sums with fixed destinations and the fee formula (§5.8.5). |
| T11 | **Value or datum inflation.** Junk tokens or a huge datum making the UTxO unspendable. | Exact value on Deposit, two parties exactly, fixed-size hashes, `Open` checks the shape. |
| T12 | **Fee bypass.** The opener writes a lower fee. | Fee fields must equal the protocol Settings value, read through its parameterized NFT (§5.4.5). |
| T13 | **Settings spoofing.** A fake Settings UTxO with a 0% fee. | The Settings NFT identity is a validator parameter. Only the real Settings policy can mint it. |

### 8.2 Attack tests (SCRUM-27)

| # | Case | Expected | Rule |
|---|---|---|---|
| 1 | Valid Open | ✅ | §5.4 |
| 2 | Open minting 2 tokens / without spending the seed | ❌ | §5.4.1-2 (T4) |
| 3 | Open with a fee different from Settings | ❌ | §5.4.5 (T12) |
| 4 | Deposit from the right wallet, exact amount | ✅ | §5.7 |
| 5 | Deposit from a personal wallet (no wallet NFT) | ❌ | §5.7.3 (T7) |
| 6 | Deposit with another wallet's NFT | ❌ | §5.7.3 (T7) |
| 7 | Deposit with a lower or higher amount | ❌ | §5.7.3-4 (T11) |
| 8 | Deposit that changes `supplier` or `deadline` | ❌ | §5.7.4 (T6) |
| 9 | Second Deposit by the same party | ❌ | §5.7.1 (T8) |
| 10 | Deposit after the deadline / open range | ❌ | §5.7.2 (T5) |
| 11 | Two agreements in one transaction | ❌ | §5.6 (T1) |
| 12 | Settle with only one share | ❌ | §5.8.1 |
| 13 | Settle paying another address / lower fee | ❌ | §5.8.5 (T10) |
| 14 | Settle after the deadline | ❌ | §5.8.2 (T5) |
| 15 | Settle without burning the token | ❌ | §5.8.3 (T9) |
| 16 | Refund before the deadline | ❌ | §5.9.1 (T5) |
| 17 | Refund that does not return a deposited party's share | ❌ | §5.9.4 |
| 18 | Continuation with an extra token or without the token | ❌ | §5.6, §5.7.4 (T3) |

### 8.3 Assumptions and accepted risks

- **Wallet members are trusted with their own funds.** `cofi` checks that the
  wallet lost exactly `amount`. It does not check where those lovelace went:
  the agreement's gain could be funded by another input. The wallet's M-of-N
  members (or its admin through `Close`) authorized that outflow anyway. To
  restrict where a treasury can pay, add ContractsLibrary's
  `full_recipient_allow_list` to the wallet (§9.3).
- **Wallet `Close` counts as a deposit source.** If the wallet admin closes the
  wallet in the deposit transaction, there is no NFT-bearing output, so
  `w_out = 0`. The deposit passes only if the whole balance equals `amount`.
  The admin is institutional authority, so this is accepted.
- **Payout addresses must be able to receive.** If `supplier` or a `refund_to`
  is a script that rejects the tagged output, the funds are stuck there. The
  opener and the depositing parties must check the addresses. The frontend
  should only offer key addresses.
- **Liveness needs a submitter.** Nothing happens by itself: someone must
  submit `Settle` before the deadline or `Refund` after it. Both are
  permissionless.
- **Stray UTxOs at the cofi address** (no token or no valid datum) cannot be
  spent. That is the sender's loss and does not affect real agreements.
- **Slot rounding.** Off-chain code converts the deadline to slots. It must
  pick a validity upper bound whose POSIX time is `<= deadline` for
  Deposit/Settle, and a lower bound `>= deadline` for Refund.
- **Not audited.** Neither this validator nor ContractsLibrary v0.2.0 has been
  audited. This is for testnets.

## 9. Interaction with ContractsLibrary v0.2.0

### 9.1 Smart Wallet

- **Identity.** A wallet is the only UTxO at payment credential
  `Script(wallet_hash)` holding the NFT `(wallet_hash, wallet_token_name)`.
  The NFT is minted once and stays in the wallet until `Close` burns it (Smart
  Wallet spec §4.2, I1). Therefore "an input holding that NFT" identifies the
  wallet. `cofi` also checks the credential, which is cheap defense in depth.
- **Which wallet redeemer pays.** The wallet's own validator runs on the same
  transaction:
  - `Spend` (M-of-N members plus delegated spender scripts) is the normal
    deposit path. Its continuation is a subset of the input (spec §5.2), so
    the loss is `>= 0`.
  - `Deposit` and `UpdatePermissions` only add value, so the loss is `<= 0`
    and the cofi rule fails.
  - `Close` is discussed in §8.3.
- **Library reuse.** `cofi` imports
  `contracts_library/smart_wallet/checks.sum_at_credential`. It sums the
  NFT-bearing outputs at the wallet credential, which is the wallet's own
  notion of "wallet funds". The other `smart_wallet/checks` functions
  (`validate_spend_continuation`, `validate_deposit`, `signed_m_of_n`, …)
  validate the wallet from **inside** its own script, and the wallet already
  runs them. `cofi` does not repeat them.
- **Deposit transaction shape.** The wallet's `Spend` needs its Settings UTxO
  (`WalletConfig`) as a reference input and the members' signatures. Mesh
  builds the wallet part with `walletSpendParts` from `@contracts-library/meshjs`
  0.2.0, and the payer is the operational wallet.

### 9.2 Settings

- **Reading.** `contracts_library/settings/utils.get_settings_datum(tx,
  settings_policy, settings_token_name)` returns the `SettingsDatum` of the
  reference input that holds the NFT. Then `expect settings: ProtocolSettings =
  datum.current`. This is the same pattern as the scaffold's
  `on-chain/lib/protocol_settings.ak`. Only `current` is read; a pending
  `next` is ignored.
- **Not `settings/reference`.** Despite its name, the module
  `contracts_library/settings/reference` is the **body of the Settings
  validator itself** (`reference_spend` / `reference_mint`). It is not a
  reader for consumers, so `cofi` does not use it.
- **Variant.** The protocol instance uses `settings_typed`, as the scaffold
  does, so its value is the single-field `ProtocolSettings { params }`. Each
  wallet's instance uses the untyped `settings`, because `WalletConfig` has two
  fields.
- **Changes.** The admin proposes and later applies new fee terms (with
  `apply_delay`). They apply to agreements opened afterwards (invariant 10).

### 9.3 Optional composition: restricting the treasury

Adding the `full_recipient_allow_list` withdrawal script to a wallet's
`spenders` (allowing only the `cofi` address and an operational address) makes
the wallet unable to pay anywhere else. It closes the first risk in §8.3 for
that wallet. It is a wallet configuration, not a `cofi` rule, and it is
optional for the MVP.

## 10. Out of scope

- More than two parties, partial payments to the supplier, or several invoices
  per agreement.
- Native tokens or stablecoins: amounts are lovelace only.
- Cancelling or editing an agreement before the deadline. An unwanted
  agreement simply expires and refunds.
- Pausing the protocol. The scaffold's `pause_protocol` flag is replaced by
  `CofiParams`.
- Storing or validating the invoice document. Only its sha256 is on-chain.
- Requiring both organizations' signatures at Open. Acceptance is the deposit.

## 11. Open decisions (for review)

1. **Fee on top or deducted.** This spec deducts the fee: the supplier gets
   `total - fee`. If the supplier must receive the full invoice, the opener
   sets the amounts so that `total = invoice + fee`. The alternative is
   charging the fee on top of `total`, which adds a field and changes §5.8.
2. **Payout tag.** Payouts must carry inline datum `agreement_id` (T2). It is
   cheap and blocks cross-protocol double satisfaction, but every payout
   output carries a 28-byte datum.
3. **Exact wallet loss.** `w_in - w_out == amount` forces the fee and
   collateral of a deposit to come from a separate operational wallet. The
   looser `>=` would let the treasury pay the fee too.
4. **Stake credential of the cofi address** is fixed to `None`, so nobody
   can attach the locked ADA's stake to their own key.
5. **Settle is permissionless** (the supplier, or anyone, can press "Collect").
   Restricting it to the supplier's signature adds nothing to safety.
