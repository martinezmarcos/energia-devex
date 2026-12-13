# Co-financing protocol (`cofi`)

> Status: draft for review. The source of intent for `on-chain/validators/cofi.ak`
> and the off-chain builders. If the code and this document disagree, one of
> them is wrong: flag it, do not silently pick one.

## 1. Summary

Several organizations (2 to 5) agree to pay one invoice together. Each one
reserves its share **from the treasury it already controls**: a Smart Wallet
from [ContractsLibrary](https://github.com/input-output-hk/contracts-library)
v0.2.0. The supplier receives **the full invoice** in a single transaction, and
only once every share is in. If the deadline passes first, every organization
gets back exactly what it put in, protocol fee included.

An agreement is denominated in one asset, fixed when it is opened: ADA, or one
fungible native token such as a stablecoin.

Example: an auditor invoices 1,000 USDx (a stablecoin). A sponsor covers 800,
a community covers 200, and the protocol fee is 0.25% (2.5 USDx), split pro
rata. The sponsor reserves 802 USDx from its treasury and the community
reserves 200.5 USDx from its own. Before the deadline, anyone can settle: the
auditor receives 1,000 USDx and the protocol treasury receives 2.5 USDx. If the
community never deposits, after the deadline anyone can trigger the refund, and
the sponsor's 802 USDx go back to the refund address it agreed to. No fee is
kept on a refund.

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
| Opener | Builds the agreement: pays the min-ADA of the agreement UTxO (`base`) and mints its token. Usually one of the parties. | None. A badly built agreement just expires and refunds. |
| Party (2 to 5) | An organization with a Smart Wallet. Its wallet members authorize the deposit of its share plus its share of the fee. Depositing means accepting the terms in the datum. | Its own wallet's M-of-N rules. |
| Supplier | Receives the invoice total on settlement. Never signs anything in this protocol. | None. |
| Protocol admin | Owns the protocol Settings instance: fee rate, accepted currencies with their minimum fee, fee address, maximum duration. | Can change terms for **future** agreements only. |
| Keeper | Off-chain service run by the protocol operator. It watches agreements, submits `Settle` as soon as every share is in, and `Refund` once the deadline passes. Part of the SaaS offer. | None: it can only trigger transitions whose destinations are fixed in the datum. No on-chain incentive in the MVP; the operator pays its network fees. |
| Anyone | May submit `Settle` or `Refund` exactly like the keeper. | None. |

## 3. Assets and their identity

- **Agreement token.** One token under the `cofi` policy.
  - Asset name: `agreement_id = blake2b_224(cbor.serialise(seed))`. Here `seed`
    is the `OutputReference` that the opening transaction spends, serialised as
    Plutus Data (`Constr 0 [B tx_id, I output_index]`). The opening transaction
    must spend `seed`, and a UTxO can be spent only once, so each agreement
    gets a distinct name without the script hash changing.
  - It is minted once (`Open`) and burned once (`Close`, together with
    `Settle` or `Refund`). In between it never leaves the agreement UTxO.
- **Agreement currency.** The asset every amount and fee is denominated in,
  fixed in the datum as `Currency { policy, name }`. ADA is
  `Currency { policy: "", name: "" }` (stdlib `ada_policy_id`,
  `ada_asset_name`), so `assets.quantity_of(value, currency.policy,
  currency.name)` reads both cases uniformly. It must be one of the currencies
  the protocol Settings accepts (§4). For the demo, it is `tUSD`, a test
  stablecoin with no value that the team mints on the devnet and preprod
  (§9.6).
- **Agreement UTxO.** It lives at the `cofi` address
  `Address { payment_credential: Script(cofi_hash), stake_credential: None }`.
  It carries the agreement token, the opener's `base` lovelace, the reserved
  currency, and an inline `AgreementDatum` (§4), and nothing else.
  - If the currency is a token, its value is
    `base lovelace + 1 agreement token + reserved tokens`.
  - If the currency is ADA, its value is
    `(base + reserved) lovelace + 1 agreement token`.
  - `reserved` is `Σ (amount + fee)` of the parties that have deposited.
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

Inline datum of the agreement UTxO. Times are POSIX **milliseconds**. Amounts
and fees are in the **smallest unit of the agreement currency** (lovelace for
ADA). `base` is always lovelace.

```aiken
pub type Currency {
  policy: PolicyId,          // "" for ADA
  name: AssetName,           // "" for ADA
}

pub type Party {
  wallet_policy: PolicyId,   // Smart Wallet script hash = its NFT policy
  wallet_nft: AssetName,     // Smart Wallet NFT asset name
  amount: Int,               // this party's share of the invoice, > 0
  fee: Int,                  // this party's share of the protocol fee, >= 0
  refund_to: Address,        // where amount + fee go on Refund
  deposited: Bool,           // False at Open, True after its Deposit
}

pub type AgreementDatum {
  agreement_id: AssetName,   // = the agreement token's asset name
  invoice_hash: ByteArray,   // sha256 of the invoice document, 32 bytes
  supplier: Address,         // receives the invoice total on Settle
  currency: Currency,        // asset of every amount and fee
  parties: List<Party>,      // 2..=5 entries, distinct wallets
  deadline: Int,             // POSIX ms
  fee_bps: Int,              // copied from protocol Settings at Open
  fee_min: Int,              // copied from protocol Settings at Open
  fee_address: Address,      // copied from protocol Settings at Open
  opener_refund: Address,    // receives `base` lovelace on Settle or Refund
}
```

Derived values:

- `total = Σ parties[i].amount`: the invoice.
- `fee = max(fee_min, total * fee_bps / 10000)`: the protocol fee. `/` is
  integer division and rounds down; all operands are non-negative.
- **Pro-rata split of `fee`, deterministic:**
  - for every `i >= 1`, `parties[i].fee == fee * parties[i].amount / total`
    (rounded down);
  - `parties[0].fee == fee - Σ_{i>=1} parties[i].fee`.

  Party 0 absorbs the rounding remainder. That remainder is smaller than `N`
  units of the currency, at most 4 smallest units.
- `deposit_i = parties[i].amount + parties[i].fee`: what party `i` deposits
  and, on refund, gets back.
- `reserved = Σ deposit_i` over parties with `deposited = True`.
- `base` is the lovelace of the agreement UTxO minus `reserved` when the
  currency is ADA, and simply its lovelace when the currency is a token.

`max_parties = 5` is a compile-time constant of the validator. It bounds the
execution cost of the per-party loops (§5.11).

Protocol Settings value (the `current` field of the Settings datum). It is
wrapped in a single field because `settings_typed` requires `Constr(0, [_])`:

```aiken
pub type AcceptedCurrency {
  currency: Currency,
  fee_min: Int,          // minimum fee in this currency's smallest unit, >= 0
}

pub type CofiParams {
  fee_bps: Int,                          // 0..=10000
  fee_address: Address,
  max_duration: Int,                     // ms, > 0
  currencies: List<AcceptedCurrency>,    // allowlist, one entry per currency
}

pub type ProtocolSettings {
  params: CofiParams,
}
```

`fee_min` lives with each currency because a minimum fee only makes sense in a
given unit: 1 ADA and 1 USDx are different amounts. The list is also the
allowlist of currencies the protocol accepts.

## 5. Validator `cofi`

`cofi.cofi.mint` and `cofi.cofi.spend` expose the datum and redeemer schemas in
the generated `blueprint/plutus.json`. The mint handler implements `Open` and
`Close`. The spend handler implements `Deposit`, `Settle` and `Refund`.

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

`on-chain/lib/cofi/checks.ak` implements the shared validity, wallet outflow,
single input, continuation, closing (burn without a cofi output) and payment
checks. `on-chain/lib/cofi/fee.ak` computes the fee and returns its shares in
party order.

- **Cofi inputs / outputs:** inputs or outputs whose address has payment
  credential `Script(own_policy)`.
- **qty(value, c):** `assets.quantity_of(value, c.policy, c.name)`.
- **Strictly before the deadline:** the validity range's upper bound is
  `Finite(u)` and either `u < deadline`, or `u == deadline` with an exclusive
  bound. Every instant of the range is then `< deadline`. An infinite upper
  bound is rejected.
- **At or after the deadline:** the validity range's lower bound is `Finite(l)`
  and `l >= deadline`. An infinite lower bound is rejected.
- **Paid(a, c):** the sum of `qty(output.value, c)` over every output that
  meets both conditions:
  - its address equals `a` (payment **and** stake credential);
  - its datum is `InlineDatum(agreement_id)`.

  The tag binds each payout to this agreement (§8, T2).
- **Requirements, aggregated.** Settle and Refund produce a list of
  requirements `(address, currency, quantity)`. Requirements with the same
  `(address, currency)` pair are **added up** before checking. Then
  `Paid(address, currency) >= sum` must hold for every pair. This matters when
  roles share an address (for example `supplier == fee_address`, or a
  `refund_to` equal to `opener_refund` with an ADA agreement). Without
  aggregation, one output could satisfy two requirements.

### 5.4 Mint `Open { seed }`

Creates an agreement.

1. `seed` is spent by the transaction (it is among `inputs`), and there are no
   cofi inputs (invariant 10).
2. The mint under `own_policy` is exactly `[(agreement_id, +1)]` with
   `agreement_id = blake2b_224(cbor.serialise(seed))`.
3. Exactly one cofi output exists. It:
   - has address `Address { Script(own_policy), None }`;
   - has value = lovelace plus exactly 1 `agreement_id` under `own_policy`,
     and no other asset;
   - has `InlineDatum(d)` with `d: AgreementDatum`, and no reference script.
4. The datum is well formed:
   - `d.agreement_id == agreement_id`, and `length(d.invoice_hash) == 32`;
   - `2 <= length(d.parties) <= max_parties`;
   - every party has `amount > 0` and `deposited == False`;
   - the parties' `(wallet_policy, wallet_nft)` pairs are pairwise distinct;
   - the `fee` fields follow the pro-rata rule of §4 exactly;
   - `d.currency.policy != own_policy`. If `d.currency.policy == ""`, then
     `d.currency.name == ""`.
5. Terms match the protocol Settings. A reference input holds the Settings NFT
   `(settings_policy, settings_token_name)`, read with
   `contracts_library/settings/utils.get_settings_datum`, and its `current`
   decodes to `ProtocolSettings { params: p }`. Then:
   - `d.fee_bps == p.fee_bps`, and `0 <= p.fee_bps <= 10000`;
   - `d.fee_address == p.fee_address`;
   - `p.currencies` has an entry `e` with `e.currency == d.currency`, and
     `d.fee_min == e.fee_min`, and `e.fee_min >= 0`.
6. Time: the range is strictly before `d.deadline` (§5.3), its lower bound is
   `Finite(l)`, `p.max_duration > 0`, and `d.deadline <= l + p.max_duration`.

No signature is required. Opening commits nobody: a party accepts the terms by
depositing.

For a token currency, `base` must already cover the ledger's min-UTxO for the
agreement UTxO holding the agreement token **and** the currency token. Deposits
never add lovelace (§5.7.4). The off-chain builder computes it; about 2-3 ADA
is typical.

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

A party reserves its share plus its share of the fee. The wallet NFT used to authenticate the deposit is the one recorded at the selected party index.

1. `0 <= party_ix < length(d.parties)`. Let `p = d.parties[party_ix]`,
   `deposit = p.amount + p.fee`, and `p.deposited == False`.
2. The range is strictly before `d.deadline`.
3. **Wallet origin.** An input (spent, not referenced) has payment credential
   `Script(p.wallet_policy)` and holds the NFT `(p.wallet_policy, p.wallet_nft)`.
   Let:
   - `w_out = smart_wallet/checks.sum_at_credential(outputs,
     Script(p.wallet_policy), p.wallet_nft)`, which returns the `Value` of the
     NFT-bearing wallet outputs;
   - then `qty(wallet_input.value, d.currency) - qty(w_out, d.currency) == deposit`
     **exactly**.
4. Exactly one cofi output, the continuation. It:
   - has the same address as the own input;
   - has value **equal** to the own input's value plus `deposit` of
     `d.currency`. For an ADA agreement that is `deposit` more lovelace. For a
     token agreement it is `deposit` more of that token and the **same**
     lovelace. Nothing else changes: same agreement token, no other asset;
   - has `InlineDatum(d')` where `d'` is `d` with only
     `parties[party_ix].deposited` set to `True`. The comparison is full
     structural equality;
   - has no reference script.
5. Nothing is minted or burned under `own_policy`.

The transaction fee and the collateral must come from another wallet (an
operational key wallet of the organization). For an ADA agreement, the Smart
Wallet paying them would make its loss exceed `deposit`, and rule 3 would fail.

### 5.8 Spend `Settle`

Pays the supplier. Anyone can submit it: the keeper does it as soon as the
last share lands.

1. Every party has `deposited == True`.
2. The range is strictly before `d.deadline`.
3. The mint under `own_policy` is exactly `[(d.agreement_id, -1)]` (`Close`).
4. No cofi output.
5. Requirements, aggregated (§5.3):
   - `(d.supplier, d.currency, total)`;
   - `(d.fee_address, d.currency, fee)`, only when `fee > 0`;
   - `(d.opener_refund, ADA, base)`. With all shares deposited, the base is the input lovelace minus `total + fee` for ADA agreements, or the entire input lovelace for token agreements.

### 5.9 Spend `Refund`

Returns every share after the deadline. Anyone can submit it: the keeper does
it once the deadline passes.

1. The range is at or after `d.deadline`.
2. The mint under `own_policy` is exactly `[(d.agreement_id, -1)]` (`Close`).
3. No cofi output.
4. Requirements, aggregated (§5.3):
   - for every party with `deposited == True`:
     `(p.refund_to, d.currency, p.amount + p.fee)`. The fee comes back too:
     it is charged only on settlement;
   - `(d.opener_refund, ADA, base)`. The base is the input lovelace minus
     `reserved` (the deposited `amount + fee`) for ADA agreements, or the
     entire input lovelace for token agreements.

A refund with no deposits is valid. It only returns `base` and burns the token.

### 5.10 Transactions

| Transaction | Inputs | Reference inputs | Mint | Outputs |
|---|---|---|---|---|
| Open | `seed` + opener funds | protocol Settings | `+1 agreement_id` (`Open`) | agreement UTxO (`base` + token + datum) |
| Deposit | agreement UTxO (`Deposit`), party wallet (`Spend`), operational wallet | that wallet's Settings | — | agreement continuation (+`deposit`), wallet continuation (−`deposit`) |
| Settle | agreement UTxO (`Settle`) + keeper funds | — | `-1 agreement_id` (`Close`) | supplier, fee address, opener refund, each tagged with `agreement_id` |
| Refund | agreement UTxO (`Refund`) + keeper funds | — | `-1 agreement_id` (`Close`) | each deposited party's `refund_to`, opener refund, each tagged |

### 5.11 Execution cost

Per-party checks run over a list of at most `max_parties` after the length is
checked:
- Open: fee split and pairwise distinct wallets;
- Deposit: rebuilding the datum with one flag flipped;
- Settle/Refund: building at most `max_parties + 2` requirements.

The requirement check scans the outputs once per aggregated requirement. The
validator never iterates over unbounded data that an attacker supplies, except
the transaction's own inputs and outputs, which the ledger bounds.

## 6. State machine

The state is derived from the datum flags and the clock. It is not stored.

```
          Deposit(i), not all in        Deposit(last)
  Open ─────────────────────────▶ Partial ───────────▶ Ready ──Settle──▶ Paid (token burned)
   │                                 │                  │
   └──── deadline passes ────────────┴── deadline ──────┴──Refund──▶ Refunded (token burned)
```

| State | Datum | Allowed before deadline | Allowed at/after deadline |
|---|---|---|---|
| Open | no party deposited | Deposit of any party | Refund (returns `base`) |
| Partial | some, not all, deposited | Deposit of a missing party | Refund |
| Ready | all deposited | Settle | Refund |
| Paid / Refunded | UTxO spent, token burned | — | — |

The deadline splits time cleanly: every instant is either strictly before
(Deposit, Settle) or at/after (Refund), so the two branches never overlap. A
Ready agreement that nobody settles before the deadline is refunded in full.
The keeper exists to make that rare.

Off-chain, `off-chain/src/agreements.ts` derives the same states from the
datum and a time `now`:
- with `now < deadline`, the state is Open, Partial or Ready. Open and Partial
  offer a Deposit for each party that has not deposited, and Ready offers
  Settle;
- with `now >= deadline`, a live agreement is **Expired** (shown as
  "Vencido"), whatever its flags. Its only action is Refund.

An agreement's history is rebuilt from the transactions of its token. The
transaction that burns the token is Settle if its block time is before the
deadline, and Refund otherwise: the validity ranges allow nothing else. Its
outputs tagged with `agreement_id` are the receipt of a paid or refunded
agreement. On a Blockfrost-compatible indexer, the off-chain code also reads
the token's mint history (`assets/{unit}/history`) to find that transaction:
Yaci Store lists under an asset's transactions only the ones with an output
holding it, which leaves the burn out.

## 7. Invariants

1. **Unique identity.** At most one agreement token ever exists per
   `agreement_id`. Its name derives from a seed that `Open` spends.
2. **Token custody.** While an agreement is alive, its token sits in exactly
   one UTxO at the cofi address, with only lovelace and the agreement currency.
   It leaves only by being burned in `Settle` or `Refund`.
3. **Immutable terms.** Between `Open` and the end, the only datum change is
   one `deposited` flag going from `False` to `True`, once per party.
4. **Exact accounting.** In the agreement currency the UTxO always holds
   exactly `reserved`, and in lovelace it holds `base` (plus `reserved` when the
   currency is ADA). Each `Deposit` adds exactly `amount + fee` of the currency
   and nothing else.
5. **Institutional origin.** A party is marked deposited only in a
   transaction that spends its Smart Wallet and in which that wallet loses
   exactly `amount + fee` of the agreement currency.
6. **All or nothing.** The supplier is paid only when every party has
   deposited, and then receives the full `total` in one transaction.
7. **Fee only on success.** The protocol receives `fee` only on `Settle`. On
   `Refund`, every deposited party gets back `amount + fee`.
8. **Recoverability.** From the deadline on, anyone can return each
   deposited share to its `refund_to` and `base` to `opener_refund`. No single
   party can block it.
9. **Fixed destinations.** Funds leave an agreement only to `supplier`,
   `fee_address`, the parties' `refund_to`, and `opener_refund`, in the
   amounts and assets above.
10. **One agreement per transaction.** No transaction spends two cofi inputs,
    and none combines `Open` with a spend of an agreement.
11. **Terms frozen at Open.** Later changes to the protocol Settings (rate,
    minimums, accepted currencies) do not affect an open agreement.
12. **Bounded size.** An agreement has between 2 and 5 parties. Its datum and
    its value hold a bounded number of entries.
13. **Finite time.** Every time-dependent rule requires a finite bound on the
    side it checks. Times are milliseconds throughout.

## 8. Threat model

### 8.1 Defended

| # | Threat | Defense |
|---|---|---|
| T1 | **Double satisfaction across agreements.** One payout or deposit counted for two agreements. | Exactly one cofi input per transaction (§5.6), invariant 10. |
| T2 | **Double satisfaction across protocols.** A payout to `supplier` that also satisfies another script in the same transaction. | Payouts count only with inline datum `agreement_id` (§5.3). |
| T3 | **Double satisfaction across roles.** One output used for two requirements at the same address. | Requirements are aggregated per `(address, currency)` (§5.3). |
| T4 | **Phantom token.** A fake agreement UTxO without the token, or a continuation that drops the token or adds others. | The own input must carry the token (§5.6). Deposit's continuation value is exact (§5.7.4). Open allows only the token plus lovelace (§5.4.3). |
| T5 | **Second mint.** Minting two tokens, or minting without spending the seed. | Open's exact mint and seed check (§5.4.1-2). |
| T6 | **Time manipulation.** Open-ended ranges, or a deposit/settle straddling the deadline. | Finite bounds and the before/at-or-after split (§5.3). |
| T7 | **Term tampering.** Changing `supplier`, `deadline`, `currency`, amounts or fees on a deposit. | Full datum equality except one flag (§5.7.4). |
| T8 | **Non-institutional deposit.** Funds from a personal wallet, or from another organization's wallet. | The wallet input must hold that party's NFT at its script credential, and lose exactly `amount + fee` (§5.7.3). |
| T9 | **Double deposit.** The same party deposits twice. | `p.deposited == False` is required, then set to `True`. |
| T10 | **Double settlement.** | The UTxO is spent and the token burned; there is no continuation (§5.8). |
| T11 | **Wrong payee, wrong asset, short fee.** | Requirements fix address, currency and quantity (§5.8.5, §5.9.4). |
| T12 | **Value or datum inflation.** Junk tokens or a huge datum making the UTxO unspendable. | Exact value on Deposit, 2..=5 parties, fixed-size hashes, Open checks the shape. |
| T13 | **Fee bypass or skew.** The opener writes a lower rate or minimum, or loads the fee onto one party. | The rate and the currency's minimum must equal the protocol Settings, and the split must follow the deterministic rule (§5.4.4-5). |
| T14 | **Settings spoofing.** A fake Settings UTxO with a 0% fee. | The Settings NFT identity is a validator parameter. Only the real Settings policy can mint it. |
| T15 | **Junk currency.** An agreement in a worthless or malicious token, or in the agreement token itself. | The currency must be on the Settings allowlist, and must not be `own_policy` (§5.4.4-5). |
| T16 | **Out-of-range index.** A negative or too-large `party_ix`. | Explicit range check (§5.7.1). |

### 8.2 Attack tests (SCRUM-27)

| # | Case | Expected | Rule |
|---|---|---|---|
| 1 | Valid Open | ✅ | §5.4 |
| 2 | Open minting 2 tokens / without spending the seed | ❌ | §5.4.1-2 (T5) |
| 3 | Open with a fee rate or minimum different from Settings | ❌ | §5.4.5 (T13) |
| 4 | Deposit from the right wallet, exact `amount + fee` | ✅ | §5.7 |
| 5 | Deposit from a personal wallet (no wallet NFT) | ❌ | §5.7.3 (T8) |
| 6 | Deposit with another wallet's NFT | ❌ | §5.7.3 (T8) |
| 7 | Deposit with a lower or higher amount | ❌ | §5.7.3-4 (T12) |
| 8 | Deposit that changes `supplier` or `deadline` | ❌ | §5.7.4 (T7) |
| 9 | Second Deposit by the same party | ❌ | §5.7.1 (T9) |
| 10 | Deposit after the deadline / open range | ❌ | §5.7.2 (T6) |
| 11 | Two agreements in one transaction | ❌ | §5.6 (T1) |
| 12 | Settle with a missing share | ❌ | §5.8.1 |
| 13 | Settle paying another address / lower fee | ❌ | §5.8.5 (T11) |
| 14 | Settle after the deadline | ❌ | §5.8.2 (T6) |
| 15 | Settle without burning the token | ❌ | §5.8.3 (T10) |
| 16 | Refund before the deadline | ❌ | §5.9.1 (T6) |
| 17 | Refund that does not return a deposited party's share | ❌ | §5.9.4 |
| 18 | Continuation with an extra token or without the token | ❌ | §5.6, §5.7.4 (T4) |
| 19 | Open with a fee split that does not follow the pro-rata rule | ❌ | §5.4.4 (T13) |
| 20 | Open with 1 party or with 6 parties | ❌ | §5.4.4 (T12) |
| 21 | Open with two parties using the same wallet | ❌ | §5.4.4 |
| 22 | Open in a currency missing from the Settings allowlist | ❌ | §5.4.5 (T15) |
| 23 | Open with `currency.policy == own_policy` | ❌ | §5.4.4 (T15) |
| 24 | Deposit with `party_ix` negative or `>= length(parties)` | ❌ | §5.7.1 (T16) |
| 25 | Deposit in another asset (ADA into a token agreement, or another token) | ❌ | §5.7.3-4 (T11) |
| 26 | Deposit of `amount` without `fee` | ❌ | §5.7.3-4 |
| 27 | Deposit into a token agreement that also adds lovelace | ❌ | §5.7.4 (T12) |
| 28 | Settle paying the supplier in the wrong asset | ❌ | §5.8.5 (T11) |
| 29 | Settle with a payout missing the `agreement_id` tag | ❌ | §5.3 (T2) |
| 30 | Settle with `supplier == fee_address` and one output covering only `total` | ❌ | §5.3 (T3) |
| 31 | Refund returning `amount` but not the party's `fee` | ❌ | §5.9.4 (invariant 7) |
| 32 | Full flow with 3 parties in a token currency: Open, 3 Deposits, Settle | ✅ | §5.4-5.8 |
| 33 | Refund with 5 parties, 3 deposited: pays exactly those 3 and `base` | ✅ | §5.9 |

Property tests (fuzz), where reasonable:
- the fee split always sums to `fee`, and every `fee_i` for `i >= 1` is within
  one unit of the exact proportion;
- for any valid deposit amount, the continuation value check accepts exactly
  `+deposit` and rejects `±1`.

Run the Aiken suite with `just test-on-chain`. The three-party test passes each
mock transaction's agreement output into the next validator call. The deposit
amount properties exercise both ADA and native tokens. The fee split property
generates amounts for two to five parties.

On a devnet (SCRUM-34), `off-chain/src/cofi-rejections.integration.test.ts`
sends cases 5, 12, 13 and 16 to a real Yaci node. The off-chain builders refuse
these transactions before building them, so the test puts them together by
hand from the same parts. Each one is tried twice. Built with Mesh's local
evaluator, it fails with the `cofi` spend as the only failing script. Built
with a fixed execution budget, signed and submitted, the node refuses it. In
both cases the agreement UTxO, its datum and the balances involved stay the
same. The same hand-built transactions are accepted once the rule holds
(every share in, the deadline reached). That shows the rejection comes from
the rule, not from how the transaction was put together. Refund is tried with a
lower bound before the deadline and with no lower bound. The node's error
(`ValidationTagMismatch ... PlutusFailure`) names the spend of the agreement
UTxO as the only failing script, but not the check: the blueprint is built
without traces.

### 8.3 Assumptions and accepted risks

- **Wallet members are trusted with their own funds.** `cofi` checks that the
  wallet lost exactly `amount + fee`. It does not check where that value went:
  the agreement's gain could be funded by another input. The wallet's M-of-N
  members (or its admin through `Close`) authorized that outflow anyway. To
  restrict where a treasury can pay, add ContractsLibrary's
  `full_recipient_allow_list` to the wallet (§9.3).
- **Wallet `Close` counts as a deposit source.** If the wallet admin closes the
  wallet in the deposit transaction, there is no NFT-bearing output, so
  `w_out` is empty. The deposit passes only if the wallet's whole balance in
  the currency equals the deposit. The admin is institutional authority, so
  this is accepted.
- **The maker of a treasury controls it alone.** In the treasuries this
  project makes, one key is the Settings' propose and apply authority (with no
  delay) and the wallet's `admin`. That key can replace the members and the
  threshold, or `Close` the wallet and take its funds, without any other
  member. An M-of-N rule therefore decides who can reserve. It does not
  protect the members from whoever made the treasury (§9.10).
- **Treasury limits are lovelace only.** The Smart Wallet's
  `lovelace_spending_limit` and `lovelace_spending_period_limit` do not count
  native tokens (Smart Wallet spec §8). A treasury holding a stablecoin has no
  library-provided spending cap on it, only the M-of-N floor, recipient lists
  and asset lists. This is documented as a risk and in the roadmap (§10).
- **Payout addresses must be able to receive.** If `supplier`, `fee_address`
  or a `refund_to` is a script that rejects the tagged output, the funds are
  stuck there. The opener and the parties must check the addresses. The
  frontend should only offer key addresses.
- **Currency issuer risk.** A stablecoin's issuer can have powers (freeze,
  blacklist) that `cofi` cannot see. The Settings allowlist is where the
  protocol admin decides which issuers to trust.
- **Liveness needs a submitter.** Nothing happens by itself. The keeper
  submits `Settle` and `Refund`; if it is down, anyone can, since both are
  permissionless.
- **Stray UTxOs at the cofi address** (no token or no valid datum) cannot be
  spent. That is the sender's loss and does not affect real agreements.
- **Slot rounding.** Off-chain code converts the deadline to slots. It must
  pick a validity upper bound whose POSIX time is `<= deadline` for
  Deposit/Settle, and a lower bound `>= deadline` for Refund. The builders do
  this (§9.5).
- **Not audited.** Neither this validator nor ContractsLibrary v0.2.0 has been
  audited. This is for testnets.

### 8.4 End-to-end tests on a devnet

`off-chain/src/cofi.integration.test.ts` runs the protocol on a real Yaci
devnet as part of `just test`. Without a devnet, or without the on-chain
blueprint, it is skipped. Its setup:

- the protocol Settings, with `fee_bps` 25, `max_duration` 90 days, and two
  currencies on the allowlist: ADA (`fee_min` 2 ADA) and a test stablecoin,
  tUSD (`fee_min` 1 tUSD). tUSD is a native-script token signed by the
  issuer's key;
- three 1-of-1 organization Smart Wallets (A, B, C), funded through their
  Deposit with ADA and tUSD;
- an operational wallet that pays the deposits' network fees and collateral.

Each flow opens a 1,000 invoice, deposits every share from the Smart Wallets
and settles (SCRUM-32):

| Currency | Shares | Deposit order |
|---|---|---|
| ADA | A 800, B 200 | A, B |
| ADA | A 800, B 200 | B, A |
| tUSD | A 800, B 200 | A, B |
| tUSD | A 800, B 200 | B, A |
| tUSD | A 500, B 300, C 200 | C, A, B |

Every flow checks the following:

- The fee is 2.5, split pro rata (2 / 0.5, or 1.25 / 0.75 / 0.5).
- Each Smart Wallet loses exactly `amount + fee_i` of the currency. On a token
  deposit, its lovelace does not change.
- The supplier receives the invoice total, and the fee address receives the
  fee.
- The opener gets `base` back in a tagged output.
- The token is burned: the mint history shows +1 at Open and −1 at Settle.
- The history (§6) reads `paid`, with the deposits in their order.

`off-chain/src/cofi-refund.integration.test.ts` runs the Refund flows
(SCRUM-33) with the same Settings and two 1-of-1 organizations (A and B). Each
flow opens a 1,000 invoice (A 800, B 200) whose deadline is 60 seconds after
the chain's time, deposits before it, waits until the chain is past the
deadline and refunds. The keeper that pays Refund is the operational wallet,
not the opener, so Refund is shown to be permissionless and the opener's
balance moves by exactly `base`:

| Currency | Shares | Deposited before the deadline |
|---|---|---|
| ADA | A 800, B 200 | A |
| ADA | A 800, B 200 | A, B (nobody settles) |
| tUSD | A 800, B 200 | A |

Every flow checks the following:

- Before the deadline, the agreement is `partial` (or `ready`) and the builder
  refuses Refund. After it, the agreement is `expired`, its only action is
  Refund, and the builder refuses a Deposit (or a Settle).
- Each party that deposited receives exactly `amount + fee_i` of the currency
  at its `refund_to`: the fee is not charged. On a token agreement, that
  output also carries some lovelace for the min-UTxO, which the keeper pays.
- A party that did not deposit receives nothing.
- The opener gets exactly `base` back.
- The Smart Wallets do not change with Refund.
- The supplier and the fee address receive nothing.
- The history (§6) reads `refunded`, with the deposits in their order. Its
  payouts go only to the depositors' `refund_to` and to the opener.
- The token is burned: the mint history shows +1 at Open and −1 at Refund.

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
    the loss is `>= 0` in every asset.
  - `Deposit` and `UpdatePermissions` add value, or for `UpdatePermissions`
    keep every non-ADA asset, so the loss is never positive in the currency
    and the cofi rule fails.
  - `Close` is discussed in §8.3.
- **Library reuse.** `cofi` imports
  `contracts_library/smart_wallet/checks.sum_at_credential`. It returns the
  `Value` of the NFT-bearing outputs at the wallet credential, the wallet's own
  notion of "wallet funds", and `cofi` reads the currency from it with
  `quantity_of`. The other `smart_wallet/checks` functions
  (`validate_spend_continuation`, `validate_deposit`, `signed_m_of_n`, …)
  validate the wallet from **inside** its own script, and the wallet already
  runs them. `cofi` does not repeat them.
- **Deposit transaction shape.** The wallet's `Spend` needs its Settings UTxO
  (`WalletConfig`) as a reference input and the members' signatures. Mesh
  builds the wallet part with `walletSpendParts` from `@contracts-library/meshjs`
  0.2.0, and the payer is the operational wallet.

### 9.2 Settings

- **Reading.** `read_protocol_settings` in `on-chain/lib/protocol_settings.ak`
  calls `contracts_library/settings/utils.get_settings_datum` to find the
  reference input by its NFT and decode its inline `SettingsDatum`. The helper
  decodes `current` as `ProtocolSettings`. Pending `next` values take effect
  after Apply. Open checks the active terms against the agreement (§5.4).
- **Not `settings/reference`.** Despite its name, the module
  `contracts_library/settings/reference` is the **body of the Settings
  validator itself** (`reference_spend` / `reference_mint`). It is not a
  reader for consumers, so `cofi` does not use it.
- **Variant.** The protocol instance uses `settings_typed`, so its value is
  the single-field `ProtocolSettings { params }`. Each wallet's instance uses
  the untyped `settings`, because `WalletConfig` has two fields.
- **Changes.** The admin proposes and later applies new terms (with
  `apply_delay`): a new rate, a new minimum, a currency added or removed. They
  apply to agreements opened afterwards (invariant 11).

### 9.3 Optional composition: restricting the treasury

Adding the `full_recipient_allow_list` withdrawal script to a wallet's
`spenders` (allowing only the `cofi` address and an operational address) makes
the wallet unable to pay anywhere else. It closes the first risk in §8.3 for
that wallet. It is a wallet configuration, not a `cofi` rule. For token
treasuries, pair it with `asset_allow_list`.

### 9.4 Off-chain: organization wallets (`off-chain/src/wallets.ts`)

- **Creation takes two transactions.** `launchWalletSettings` launches the
  wallet's own Settings instance (untyped `settings` variant) holding
  `WalletConfig { members, threshold }`. Once it is confirmed,
  `mintSmartWallet` mints the wallet NFT. The mint refuses to build if that
  Settings UTxO is not on chain, since the wallet could never spend without it.
  The paying key is the wallet `admin` and the Settings propose/apply key. The
  demo treasuries are 1-of-1 (§9.8).
- **Identity.** `walletIdentity()` returns `{ policyId, nftName, address }`:
  `policyId` is `Party.wallet_policy` and `nftName` is `Party.wallet_nft`. The
  address is for lookups only. A party's `refund_to` must **not** be its Smart
  Wallet address: an NFT-less output there can never be spent.
- **Funding** uses the library's wallet `Deposit`. The wallet's `depositors`
  map is empty, so anyone can fund it (an accepted denial-of-service surface).
- **Signers before evaluation.** The cofi Deposit builder passes the signing
  members' key hashes to `walletSpendParts({ signers })`, which places them in
  `required_signers` before `build()` evaluates the scripts. Members then sign
  the built body without modifying it.
- **Delegated spenders.** `mintSmartWallet` accepts delegated spender scripts
  (§9.3). None are used yet.

### 9.5 Off-chain: transaction builders (`off-chain/src/cofi.ts`)

Each builder returns an unsigned transaction. Mesh evaluates the cofi and Smart
Wallet scripts while it builds, so a transaction the validators would refuse
fails to build.

- **Protocol Settings.** `launchCofiSettings` launches the typed Settings
  instance holding `ProtocolSettings { params }`. Its `SettingsRef` is the
  `cofi` parameter. Before that, `validateCofiParams` rejects any parameters
  that every Open would fail against (§5.4.5).
  - The library's default 1.5 ADA does not cover that datum. A propose also
    keeps the UTxO's value while it adds the pending value. So the Settings
    UTxO is sized for the min-UTxO with a pending value as large as the
    current one.
- **Open.**
  - The seed is the payer's first UTxO, and `agreement_id` is computed
    off-chain exactly as on-chain.
  - The rate, the currency's `fee_min` and `fee_address` come from the active
    Settings. The fee split follows §4.
  - `base` defaults to the min-UTxO of the agreement once every share is in. A
    `base` given below that is refused.
  - The validity range runs from the chain's time to
    `min(now + TTL, deadline)`, and the deadline must be within
    `max_duration` of that time.
- **Deposit.** One transaction holds both the wallet's `Spend` and the cofi
  `Deposit`:
  - `walletSpendParts` contributes the wallet's `Spend`, its Settings
    reference input and the members as `required_signers`. The signers are
    checked against the `WalletConfig` before building.
  - The wallet continuation holds exactly `amount + fee` less.
  - The library's payout output is replaced by the agreement continuation,
    because `cofi` allows one output at its address and needs the datum on it.
  - The payer, the operational wallet, pays the network fee and the
    collateral.
- **Settle and Refund.**
  - There is one output per payee address, holding the sum of that address's
    requirements (§5.3), and each output is tagged with `agreement_id`.
  - An output below the ledger's min-UTxO is topped up with lovelace from the
    keeper, since `Paid >= required` allows it. For example, an ADA agreement
    whose 1 ADA fee goes to `fee_address` pays about 1.02 ADA, and the keeper
    pays the difference.
- **Validity (§8.3, slot rounding).** Mesh turns POSIX bounds into slots:
  - Deposit and Settle use `until = min(now + TTL, deadline)`. That becomes
    the slot containing it, as an exclusive bound whose start is
    `<= deadline`, so the range is strictly before the deadline.
  - Refund uses `from = deadline`, which becomes the first slot starting at or
    after it.
  - The builders refuse Deposit and Settle at or after the deadline, and
    Refund before it.
  - `now` defaults to the latest block's time. On Koios, which has no
    `blocks/latest`, the caller passes it.
  - The default TTL is 3 minutes. A node translates a bound into time only
    within its horizon, which on the Yaci devnet (600-slot epochs, 300-slot
    safe zone) can be as little as 300 s. A bound past it is refused
    (`PastHorizon`). On public networks the horizon is over a day, so `ttlMs`
    can be raised there when members need longer to sign.
- **Reference script.** Once `cofi` is deployed (preprod), give the UTxO that
  holds it as a reference script. Without it, each transaction attaches the
  script.

### 9.6 Off-chain: the test stablecoin and the demo terms

- **`tUSD`.** A test stablecoin with no value, used to show token agreements
  on the devnet and preprod.
  - Policy: a native script `sig(deployer payment key)`. Only the deployer's
    key can mint or burn, and there is no supply cap.
  - Asset name: `tUSD` (hex `74555344`). Amounts use 6 decimals by an
    off-chain convention only: `1 tUSD = 1_000_000` smallest units. The chain
    knows nothing about decimals.
  - The policy ID depends only on the deployer's key. It is known before
    anything is minted, and a repeated preprod deploy finds the same policy.
  - `off-chain/src/test-token.ts` derives the policy and builds the mint. The
    mint pays plain key addresses, such as the operational wallet. A Smart
    Wallet is funded through its own `Deposit` (`OrgWallet.fund`), never
    through a plain output: an output without the wallet NFT at a wallet
    address can never be spent (§9.4).
- **Protocol Settings value.** It is launched and read with the builders of
  §9.5 (`launchCofiSettings`, `decodeCofiSettings`). `demoCofiParams` in
  `off-chain/src/test-token.ts` gives the demo terms below.
- **Demo terms.** Devnet tests and the preprod deploy use the same terms:

  | Field | Value |
  |---|---|
  | `fee_bps` | `25` (0.25%) |
  | `max_duration` | `7_776_000_000` ms (90 days) |
  | ADA `fee_min` | `2_000_000` lovelace (2 ADA) |
  | tUSD `fee_min` | `1_000_000` (1 tUSD) |

  On a 1,000 tUSD invoice the fee is `max(1, 2.5) = 2.5` tUSD, the example in
  §1. The ADA minimum keeps an ADA fee payout above the min-UTxO of an output
  carrying the 28-byte `agreement_id` tag.
- **Order.** On the devnet: mint `tUSD`, fund the Smart Wallets, then launch
  the Settings with ADA and `tUSD`. On preprod, the deploy (§9.7) launches
  the Settings with the derived policy and records it in
  `deployments/preprod.json`.
- **Changing the allowlist later** (adding or removing a currency) follows the
  library's Propose → `apply_delay` → Apply flow. The off-chain builders for
  it are not written yet.

### 9.7 Off-chain: deployment (`off-chain/src/deploy.ts`)

The deploy puts the protocol on a public network and records what it did in
`deployments/<network>.json` at the repository root. The web app reads that
file (`VITE_COFI_DEPLOYMENT`), and the demo scripts build on it.

- **Run it** with `just deploy-preprod` from the root. It deploys to preprod
  only: it refuses to start while a local devnet is configured (`INDEXER_URL`
  in `.env`) or `CARDANO_NETWORK` is not `preprod`. The same code deploys to a
  devnet (`just -f off-chain/Justfile deploy devnet`), which writes
  `deployments/devnet.json`, gitignored, because a devnet restarts empty.
- **Secrets** come from `off-chain/.env.local`, which is gitignored:
  `MNEMONIC` (the deployer, the OPERATOR wallet on preprod) and
  `DEMETER_API_KEY` or `KOIOS_API_KEY`. The root `.env` is committed and holds
  no secrets. The deploy never prints the mnemonic, a key, or a provider URL
  (the Demeter key sits in its hostname). Errors are redacted before they are
  printed.
- **Steps, in order.** Each one depends on the one before:
  1. `settings`: launch the protocol Settings with `demoCofiParams` (§9.6),
     ADA and `tUSD`, with the fee paid to the deployer's address and
     `apply_delay = 0`. The `tUSD` policy is derived from the deployer's key,
     so nothing has to be minted first.
  2. `cofi`: publish the `cofi` script, parameterised by that Settings
     instance, as a reference script. Its hash depends on the Settings NFT, so
     it can only come after step 1. The output sits at the address of the
     native script `any []`, which no transaction can satisfy: the reference
     script can never be spent, by the deployer's coin selection or anyone
     else.
  3. `testToken`: mint 1,000,000 `tUSD` to the deployer. The deployer funds
     the demo Smart Wallets from it later (SCRUM-36), with `OrgWallet.fund`.
- **Idempotent.** The file is the record of what is done. A step is written
  to it only once its transaction is on chain, and a step already in it is
  not repeated. It is verified on chain instead:
  - `settings`: the Settings UTxO holds its NFT.
  - `cofi`: the reference UTxO holds a script whose hash is the recorded one.
  - `testToken`: the mint transaction is on chain.

  If a recorded step is not found on chain, the deploy stops and says so: the
  file belongs to another network or to a devnet that was reset. It never
  replaces a recorded step silently, because the `cofi` address and every
  agreement depend on the Settings instance.
- **Crash safety: pending steps.** A step is built and signed, and then saved
  under `pending` with its transaction hash and the signed transaction (CBOR)
  *before* it is submitted. Once the transaction is on chain, the step's own
  key is written and its `pending` entry, CBOR included, is deleted. A run
  that stops anywhere in between finds the entry next time and never builds
  the step again:
  - if the transaction is on chain, the step is confirmed as it is;
  - if not, the same signed transaction is sent again. It spends the same
    inputs, so it can land at most once.
  - If the network refuses it and it does not appear, its inputs were spent
    by another transaction or its validity ended. The deploy stops and names
    the transaction. Nothing is rebuilt automatically: after checking that the
    step is not on chain, the operator deletes the entry and runs again.

  If the first submit of a new transaction is refused outright, the entry is
  deleted at once: that transaction was never accepted.
- **Consistency checks before any transaction.** The file's `network` is the
  target network; its deployer address is the wallet's; and the `cofi` hash
  derived from the current blueprint and the recorded Settings is the recorded
  one. If the validator changed after the deploy, the deploy stops: a new
  `cofi` is a new address, and live agreements stay at the old one.
- **Not in the deploy:** creating and funding the demo Smart Wallets and
  opening demo agreements (§9.8). They add their own top-level keys to the
  file; the deploy keeps keys it does not know.

#### The deployment file

Amounts are decimal strings, because a token quantity can exceed 2^53.
Addresses are bech32. Times are ISO 8601 in UTC.

While a step is in flight the file also holds it under `pending`; a complete
deployment has no `pending` key. Nothing reads a pending step as done: the web
app and the demo read the steps' own keys, which appear only once the
transaction is on chain. The signed transaction is not secret (it is public
once sent) and it leaves the file when the step is confirmed.

```json
{
  "pending": {
    "testToken": {
      "txHash": "…",
      "cbor": "84a5…",
      "savedAt": "2026-12-11T15:00:00.000Z",
      "patch": { "testToken": { "name": "tUSD", "…": "the step's record" } }
    }
  }
}
```

`patch` holds the top-level keys the step writes once confirmed. `validUntil`
(ISO 8601) is there when the transaction has an end of validity, and `landsAt`
lists the addresses the demo waits on before its next step.

```json
{
  "version": 1,
  "network": "preprod",
  "networkId": 0,
  "updatedAt": "2026-12-11T15:00:00.000Z",
  "deployer": { "address": "addr_test1…", "keyHash": "…" },
  "settings": {
    "policyId": "…",
    "tokenName": "…",
    "address": "addr_test1…",
    "seedUtxo": { "txHash": "…", "outputIndex": 0 },
    "authKeyHash": "…",
    "applyDelay": 0,
    "params": {
      "feeBps": 25,
      "feeAddress": "addr_test1…",
      "maxDurationMs": 7776000000,
      "currencies": [
        { "policy": "", "name": "", "feeMin": "2000000" },
        { "policy": "…", "name": "74555344", "feeMin": "1000000" }
      ]
    },
    "txHash": "…",
    "submittedAt": "…"
  },
  "cofi": {
    "scriptHash": "…",
    "address": "addr_test1…",
    "referenceScript": { "txHash": "…", "outputIndex": 0, "address": "addr_test1…" },
    "submittedAt": "…"
  },
  "testToken": {
    "name": "tUSD",
    "policyId": "…",
    "assetName": "74555344",
    "unit": "…",
    "decimals": 6,
    "script": "…",
    "minted": "1000000000000",
    "txHash": "…",
    "submittedAt": "…"
  }
}
```

- `cofi.scriptHash` is also the policy ID of every agreement token (§3).
- `settings.params` is the value launched. A later Propose/Apply can change it
  on chain; the chain is the source of truth for the active terms.
- `settings.seedUtxo`, `authKeyHash` and `applyDelay` are the
  `SettingsDeployment` that re-derives the Settings instance.

### 9.8 Off-chain: the demo data (`off-chain/src/demo.ts`)

`just demo-preprod` runs the deploy (§9.7) and then prepares what the demo
shows. The deployer, the OPERATOR wallet on preprod, signs and pays for all of
it.

- **Treasuries.** One Smart Wallet for the sponsor and one for the community,
  created and funded as in §9.4. Each is 1-of-1, and its only member is that
  organization's own test wallet, so only that wallet can reserve.
  - The deployer is the wallets' `admin` and the key that may change their
    Settings. It needs no organization's seed, but it could close a treasury or
    change its members (§8.3). That is a shortcut for the demo: a real
    organization creates its own wallet.
  - Each is topped up to a target: 2,500 ADA and 100,000 `tUSD` for the sponsor,
    800 ADA and 50,000 `tUSD` for the community.
- **Agreements.** Both are in ADA, with the sponsor as party 0 and the
  community as party 1. Each organization's refund goes to its member's address.

  | Agreement | Shares | Deadline | Shows |
  |---|---|---|---|
  | `main` | 800 + 200 ADA | 60 days | reserve and settle |
  | `refund` | 400 + 100 ADA | 60 minutes | the money going back |

  `invoice_hash` is the SHA-256 of a sample PDF in `deployments/demo/`.
- **The sponsor's share of `refund`.** A refund with no deposit only returns the
  opener's `base`. If `DEMO_SPONSOR_MNEMONIC` is set, the setup also reserves
  the sponsor's share, signed and paid by the sponsor's wallet. The community
  never reserves, so the agreement cannot settle.
- **Idempotent and crash-safe**, like the deploy (§9.7): each transaction is
  saved under `pending`, signed, before it is submitted, and its step is
  written to `wallets` or `demo` only once it is on chain. A run starts by
  finishing any pending demo step with its saved transaction, before it builds
  anything; a step in the file is checked on chain, never sent again. A
  treasury takes two transactions; until its mint is confirmed, its Settings
  instance waits under `demo.launching`. The demo's pending entries are keyed
  by step (`"sponsor settings"`, `"main agreement"`, …) and the deploy leaves
  them alone.
- **Rehearsals.** An argument repeats one part: `main [minutes]` and
  `refund [minutes]` open a new agreement in place of the recorded one, which
  stays on chain, and `fund` tops the treasuries up again.

It adds two keys to the deployment file. The web app finds the treasuries in
`wallets`, and reads their members from the chain.

```json
{
  "wallets": {
    "sponsor": {
      "policyId": "…",
      "nftName": "57414c4c4554",
      "address": "addr_test1…",
      "refundTo": "addr_test1…",
      "seedUtxo": { "txHash": "…", "outputIndex": 0 },
      "adminKeyHash": "…",
      "settings": {
        "policyId": "…",
        "tokenName": "…",
        "address": "addr_test1…",
        "seedUtxo": { "txHash": "…", "outputIndex": 0 },
        "authKeyHash": "…",
        "applyDelay": 0,
        "txHash": "…"
      },
      "txHash": "…",
      "submittedAt": "…",
      "funding": { "lovelace": "…", "testToken": "…", "txHash": "…", "submittedAt": "…" }
    },
    "community": { "…": "the same fields" }
  },
  "demo": {
    "supplier": "addr_test1…",
    "agreements": {
      "main": {
        "agreementId": "…",
        "unit": "…",
        "invoice": { "file": "factura-muestra-001.pdf", "sha256": "…" },
        "deadline": "…",
        "deposits": { "sponsor": "802000000", "community": "200500000" },
        "txHash": "…",
        "submittedAt": "…"
      },
      "refund": {
        "…": "the same fields",
        "sponsorDeposit": { "txHash": "…", "submittedAt": "…" }
      }
    }
  }
}
```

- `settings` (without `policyId`, `tokenName`, `address` and `txHash`),
  `seedUtxo`, `adminKeyHash` and `nftName` are the `SmartWalletDeployment` that
  re-derives a treasury.
- `address` is for lookups only (§9.4): never pay to it directly.

### 9.9 Off-chain: the keeper (`off-chain/src/keeper.ts`)

The keeper (§2) is `just keeper` (`off-chain/src/keeper-cli.ts`): a process
that, every minute, lists the live agreements and closes the ones that can be
closed, with its own wallet (`MNEMONIC`) as payer.

- **Settle** when every share is in and at least 2 minutes are left before
  the deadline. Closer than that, the transaction would likely reach the chain
  after the deadline and be refused (§5.8), so the keeper waits and refunds.
- **Refund** once the chain's time has reached the deadline (§5.9).
- Anything else waits: it is reported with its reserved shares and deadline.

Each transaction is confirmed, and listed at the keeper's address, before the
next one is built, so the keeper never spends an input twice. If a
transaction fails and the agreement is gone, someone else closed it first:
the payout is the same, and the keeper reports it and goes on. Any other
failure is reported and retried in the next round.

What it can and cannot do: both redeemers are permissionless and every
destination is fixed in the datum, so the keeper's wallet only pays the
network fee and the min-UTxO top-ups (§8.3). A keeper that is down delays a
payout; it can never divert one, and anyone can close the agreement instead.
It need not be the deployer's wallet.

`--dry-run` reports what a round would send and sends nothing; `--once` runs
one round and exits non-zero if a transaction failed. The demo's end-to-end
test (§8.4 setup) ends with one keeper round that settles a fully reserved
agreement and refunds an expired one, and a second round that sends nothing.

### 9.10 Web app: deposits that need several signatures

A treasury whose threshold is above 1 needs several members to sign the same
deposit (§5.7). The web app gathers the signatures through a link, with no
server. Nothing changes on chain: the result is an ordinary `Deposit`.

**Treasuries with several members.** The app makes treasuries of 1 to 10
members (`frontend/src/treasuryActions.ts`, `treasuryMembers.ts`). The
connected wallet is always a member, and the only one by default. Each
co-signer is given as a test network address, and the rule holds its payment
key hash.

- Ten members is the app's limit, not the contracts'. A deposit signed by all
  ten, in an agreement of five parties and with `cofi` attached to the
  transaction, takes about 15,100 of the 16,384 bytes allowed.
- With two or more members, the Settings output holds enough ADA for its datum
  and for a pending rule of the same size, because Propose keeps the value.
  The library's default of 1.5 ADA covers at most two members.
- The maker's key alone controls both scripts (§8.3). The app offers no button
  to change the rule, close the treasury or withdraw from it. From the app,
  funds leave a treasury only through a deposit.

**The flow.**

1. The initiator, a member, chooses `threshold - 1` other members. Their
   wallet pays the network fee and the collateral. The app builds the deposit
   with exactly those `threshold` keys in `required_signers`, and the wallet
   signs it without submitting (CIP-30 `signTx(tx, true)`).
2. The app puts the transaction in a link, `#/firmar/<payload>`.
3. Each co-signer opens the link, reviews the deposit and signs. Their
   signature makes a new link, to pass on.
4. Whoever adds the last signature submits. Anyone holding a link with every
   signature can submit it too.

When two people sign the same link separately, the app merges the signatures of
both links, provided the transaction id is the same.

**Format.** The payload is base64url of the CBOR array
`[version, network, agreement_id, party_ix, threshold, transaction]`. The
version is 1. The transaction is complete, with the signatures collected so
far. Signing changes only the witness set, so the transaction id stays the
same. The app refuses a payload above 40,000 characters; one is usually about
18,000 when `cofi` is attached to the transaction. The browser does not send
the part after `#` to the server.

**What is verified.** The link is untrusted input, and its `threshold` is only a
hint. Before it offers to sign, the app reads the chain and checks that:

- the agreement is live and the party has not deposited;
- the treasury is the one the agreement names. Its address follows from
  `wallet_policy`. Its Settings instance is a parameter of its script, which
  the transaction carries: the app builds the library's Smart Wallet again
  with the parameters it reads there, and requires the hash to equal
  `wallet_policy`. The members and the threshold come from that instance;
- the transaction spends the agreement and the treasury, runs only those two
  scripts, and produces exactly the continuation of §5.7 and the treasury's
  change. It mints, withdraws, certifies and votes nothing;
- every other input, and the collateral, is at a key address, is not the
  co-signer's, and its owner has already signed. A link cannot spend the funds
  of the person asked to sign it;
- the validity ends by the deadline and has not passed;
- `required_signers` are distinct members, at least `threshold` of them, and
  every signature present verifies;
- `refund_to` is not the treasury's own address (§9.4).

If any check fails, there is no button to sign. The app repeats the checks
with fresh reads just before asking the wallet to sign and just before
submitting.

**What is trusted.** The co-signer trusts their copy of the app, its chain
provider and their wallet. The checks prove that the transaction is the deposit
the agreement describes. They do not prove that the agreement is a good one:
the co-signer still has to check the supplier, the invoice and the refund
address, which the screen shows in full. It also shows the wallet's `admin` key,
another parameter of the verified script, and says that this key can close the
treasury alone. On Refund the share goes to
`refund_to`, not to the treasury. Whoever holds a link can read the deposit
and, once it is complete, submit it.

**When a link stops working.** A deposit is tied to the UTxOs it spends and
reads, and to a time. It is valid for 12 hours, or until the deadline if that
is sooner. It also stops working when:

- another party deposits in the same agreement, or the agreement is closed;
- the treasury's UTxO changes: another deposit, or someone adding funds, which
  anyone can do;
- the treasury's rule changes;
- the initiator spends the inputs that pay the network fee.

The app tells these cases apart, and the initiator has to make a new link.

**Limits.**

- The co-signers are fixed when the link is made. If one cannot sign, another
  member cannot take their place without a new link.
- Two parties of one agreement cannot gather signatures at the same time: the
  first deposit to land invalidates the other.
- The app recognises only treasuries built with its version of the library's
  Smart Wallet.
- The treasury's name and its record stay in the maker's browser. Another
  member can sign from any browser, but can start a deposit only where that
  treasury is listed.

`frontend/src/multisigReview.test.ts` covers the flow and the refusals offline.
`frontend/src/multisig.integration.test.ts` runs it on the devnet with a
2-of-2 treasury, where the validity is 3 minutes because of the devnet's
horizon (§9.5).

## 10. Out of scope and future work

Out of scope:
- Partial payments to the supplier, or several invoices per agreement.
- More than one currency per agreement, or currency conversion.
- Cancelling or editing an agreement before the deadline. An unwanted
  agreement simply expires and refunds.
- Pausing the protocol. The scaffold's `pause_protocol` flag is replaced by
  `CofiParams`.
- Storing or validating the invoice document. Only its sha256 is on-chain.
- Requiring every organization's signature at Open. Acceptance is the deposit.

Future work:
- **Staking of reserved funds.** The cofi address has no stake credential, so
  reserved ADA earns nothing. A protocol-controlled stake credential, with
  rewards shared back to the parties, is a natural extension.
- **Keeper incentive.** A small on-chain tip for whoever settles or refunds,
  so liveness does not depend on the operator.
- **Token spending limits for treasuries.** A Smart Wallet spending cap per
  native token, upstream in ContractsLibrary or as a custom withdrawal script.
- **More parties.** `MAX_PARTIES` could move into the protocol Settings once
  execution costs are measured on mainnet parameters.

## 11. Decisions

### Decided

1. **The fee is charged on top and split pro rata.** The supplier receives
   100% of the invoice, which is what a supplier expects from a payment
   product. Each party pays its share of the fee, stored per party so every
   organization sees its exact deposit before signing. The fee is charged only
   if the agreement settles: on refund it comes back, so the protocol earns
   only when it delivers.
2. **Every payout is tagged with `agreement_id`.** It blocks double
   satisfaction across protocols at the cost of a 28-byte inline datum per
   payout. The tag also makes payouts easy to reconcile in accounting.
3. **The wallet's loss must be exact.** A deposit is a clean, auditable
   movement: the treasury loses exactly what the agreement gains. Network fees
   and collateral come from an operational wallet, which is how organizations
   already separate treasury from operations.
4. **The cofi address has no stake credential.** Nobody can attach the stake
   of reserved funds to their own key. Staking for the parties' benefit is
   future work (§10).
5. **Settle and Refund are permissionless, and a keeper runs them.** The
   destinations are fixed, so opening them to anyone adds availability
   without risk. The protocol's keeper service makes it reliable and is part
   of the SaaS offer. No on-chain incentive is needed in the MVP.
6. **2 to 5 parties.** Real co-financing often has more than two backers.
   Five bounds the per-party loops and the datum size.
7. **One currency per agreement: ADA or one allowlisted token.** Invoices are
   priced in stable units, so stablecoins make the product usable. The
   allowlist in Settings keeps junk tokens out, and carries a minimum fee per
   currency, because `fee_min` has no meaning without a unit.
8. **The test stablecoin uses a single-signature native policy.** A one-shot
   policy with a fixed supply needs a Plutus script or a seed UTxO, and its ID
   changes with every deploy. `sig(deployer key)` gives a stable policy ID per
   deployer, lets the team top up demo wallets, and needs no audit. The token
   has no value, so an unlimited supply is not a risk.
9. **Demo terms: 0.25% with a minimum of 2 ADA or 1 tUSD** (§9.6). A
   stablecoin minimum is a round amount a payer understands. The ADA minimum
   covers the min-UTxO of the fee payout.
10. **The cofi reference script is locked forever.** It sits at the address
    of the native script `any []`, which nothing satisfies. A reference script
    at the deployer's address would be spent by its next coin selection. The
    cost is the min-UTxO of that output, a few test ADA.
11. **The deployment file is the record, the chain is the check.** The deploy
    skips a step recorded in `deployments/<network>.json` after it finds it on
    chain, and stops if it does not. It never redeploys silently, because the
    `cofi` address depends on the Settings instance.
12. **The scaffold's gift-card example is gone.** cofi replaced it once it
    passed its on-chain and devnet tests, as the scaffold asks ("replace
    it, don't accrete around it"). What both used now lives in neutral
    modules: the bundled blueprint in `off-chain/src/blueprint.ts`, and
    the Settings lookup (`SettingsRef`, `findSettingsUtxo`) in
    `off-chain/src/settings.ts`. The `pause_protocol` flag left with it
    (§10).
13. **A signed transaction is saved before it is sent.** The deploy and the
    demo write each step as `pending`, with its signed transaction, before
    submitting it, and finish a pending step with that same transaction. A
    crash between the submit and the save can then never repeat a step: the
    same bytes spend the same inputs, so they land once. Rebuilding is never
    automatic, because a new build may pick other inputs and both could land
    (a second 1,000,000 tUSD mint, an orphan Settings). The cost is a manual
    step in the rare case where the saved transaction can no longer land.

### Open (new)

1. **Rounding remainder to party 0.** Deterministic and cheap to verify, but
   party 0 may pay up to `N - 1` smallest units more than its exact share. The
   alternative, giving the remainder to the largest amount, costs an extra
   pass and a tie-break rule.
2. **`MAX_PARTIES` as a compile-time constant (5).** Changing it means
   redeploying `cofi`. Moving it into Settings costs one more field read at
   Open.
3. **No lovelace top-up on token deposits.** The opener's `base` must cover
   min-UTxO for the final shape from the start. It keeps the deposit rule exact;
   the cost is that the off-chain builder must size `base` correctly.
4. **The fee is paid in the agreement currency.** `fee_address` must be able
   to hold every allowlisted token. The alternative, collecting the fee in ADA,
   would need a price source.
