# Energia DevEx: co-financed invoices on Cardano (`cofi`)

Several organizations agree to pay one invoice together. Each one reserves its
share from the treasury it already controls, a multi-signature Smart Wallet
from [ContractsLibrary](https://github.com/input-output-hk/contracts-library).
The supplier receives the full invoice in a single transaction, and only once
every share is in. If the deadline passes first, every organization gets back
exactly what it put in. An agreement is held by one Aiken validator, `cofi`,
which also checks that each share really comes from the organization's
treasury and not from someone's personal wallet. Agreements can be in ADA or
in an allowlisted stablecoin, and the protocol charges a small fee only when an
invoice is paid.

**Try it: [confi.site](https://confi.site)**, the web app on Cardano preprod.
Connect a preprod wallet (Eternl, Lace, …), make a treasury of your own and run
an agreement from start to finish. The pitch is in
[`pitch/confi-pitch.pdf`](pitch/confi-pitch.pdf).

## The problem

Think of a sponsor that promises to fund 800 of a 1,000 security audit, with
the community that benefits covering the other 200. With two ordinary
transfers, someone has to check the amounts, chase the other party and decide
what happens if the second transfer never arrives. If the auditor is paid in
parts, the invoice can end up half paid. If both shares go to a coordinator
first, everyone depends on that person to hold the money and pay it out.

Cardano has the pieces for institutional treasuries, but not the payment flow
on top of them. AlphaGrowth's 2026 assessment of the Cardano DeFi ecosystem
records business payment primitives as a missing capability: it found no
production primitives for invoicing, payment tracking, purchase orders or
accounts payable and receivable, and it lists running an invoice → settlement
cycle (issue, track, settle, reconcile) among the things that cannot be done on
Cardano today. It files that gap under fiat ramps, cards and payments (C5),
where Cardano scores 47.5 out of 100 against 100 for Ethereum. On multisig,
smart accounts and treasury tooling (C2) Cardano scores 43.8 against 93.8:
native multisig is proven in production, but the operating layer on top of it
(spending policies, roles, audited disbursements) is missing.

`cofi` is that cycle for invoices paid by more than one organization. The
invoice is fixed by its hash, each share is reserved from an identified
treasury under that treasury's own M-of-N rules, payment and refund are
enforced on chain, and every payout carries the agreement's id, so it can be
reconciled later.

## Team

| Name | GitHub |
|---|---|
| Marcos Martinez Jaime | [martinezmarcos](https://github.com/martinezmarcos) |
| Ignacio Aristegui | [nachitoooo](https://github.com/nachitoooo) |

## How it works

### One agreement, from open to paid

1. **Open.** Anyone, usually one of the parties, opens an agreement with the
   invoice hash, the supplier's address, the currency, each organization's
   share and treasury, the refund addresses and a deadline. This mints one
   agreement token, which identifies the agreement for its whole life. The
   protocol fee (0.25% in the demo, with a minimum per currency) is split pro
   rata between the parties and written into the agreement.
2. **Deposit.** Each organization reserves its share plus its part of the fee.
   The deposit transaction must spend that organization's Smart Wallet, so the
   wallet's members sign it under the wallet's own rules, and the wallet must
   lose exactly that amount. Depositing is how an organization accepts the
   terms.
3. **Settle.** Once every share is in, and before the deadline, anyone can
   settle. The supplier receives the full invoice and the protocol receives
   the fee, in one transaction.
4. **Refund.** From the deadline on, anyone can refund. Every organization
   that deposited gets its share and its fee back. No fee is kept.

The supplier never signs anything. Settle and Refund are open to anyone
because their destinations are fixed in the agreement; an operator service can
submit them as soon as they become possible.

```mermaid
stateDiagram-v2
    direction LR
    [*] --> Open: Open (mint agreement token)
    Open --> Partial: Deposit
    Partial --> Partial: Deposit
    Partial --> Ready: Deposit (last share)
    Ready --> Paid: Settle, before the deadline
    Open --> Refunded: Refund, at or after the deadline
    Partial --> Refunded: Refund
    Ready --> Refunded: Refund
    Paid --> [*]: token burned
    Refunded --> [*]: token burned
```

The state is not stored: it follows from the deposit flags in the datum and
the clock. The deadline splits time cleanly. Deposit and Settle need a
validity range that ends before it, Refund one that starts at or after it, so
they can never overlap.

### The validator

`cofi` is one Aiken multivalidator: a minting policy and a spending validator
that share one script hash. That hash is the policy ID of every agreement
token and the payment credential of the address where every agreement lives,
so all agreements can be listed from a single address.

| Transaction | Redeemer | What it checks |
|---|---|---|
| Open | mint `Open` | One token, named after a UTxO the transaction spends. A well-formed agreement with 2 to 5 parties. Fee rate, minimum, fee address and currency match the protocol Settings. Deadline within the maximum duration. |
| Deposit | spend `Deposit` | The party's Smart Wallet is spent and loses exactly its share plus fee. The agreement continues with exactly that much more and only that party's flag changed. Before the deadline. |
| Settle | spend `Settle` + mint `Close` | Every share is in. Supplier, fee address and opener are paid in full. Token burned. Before the deadline. |
| Refund | spend `Refund` + mint `Close` | Every depositor gets back share plus fee, the opener gets back the agreement's minimum ADA. Token burned. At or after the deadline. |

The full specification, with the datum, every rule, the invariants and the
threat model, is in [`spec/cofi.md`](spec/cofi.md).

### What it uses from ContractsLibrary

The project uses ContractsLibrary v0.2.0 (`contracts-library-aiken` on chain,
`@contracts-library/meshjs` off chain):

- **Smart Wallet.** Each organization's treasury is a Smart Wallet with its
  own members and threshold. A deposit is one transaction that spends the
  wallet through the wallet's own `Spend` path (built with `walletSpendParts`)
  and the agreement through `cofi`'s `Deposit`. `cofi` identifies the wallet
  by its NFT and uses the library's `sum_at_credential` to measure exactly
  what the wallet lost. The wallets are created and funded with the library's
  mint and deposit builders (`off-chain/src/wallets.ts`).
- **Settings, twice.**
  - The protocol's terms (fee rate, fee address, maximum duration, and the
    allowlist of currencies with a minimum fee each) live in a typed Settings
    instance. `cofi` takes its NFT as a validator parameter and reads it as a
    reference input at Open, with the library's `get_settings_datum`. The
    admin can change the terms through the library's propose and apply flow;
    open agreements keep the terms they were opened with.
  - Each Smart Wallet reads its members and threshold from its own Settings
    instance.

Smart Wallets can delegate spending to withdrawal scripts (for example the
library's `full_recipient_allow_list`, which would limit where a treasury can
pay). The off-chain code accepts them, but the demo wallets do not configure
any.

## Deployed on preprod

| What | Value |
|---|---|
| `cofi` script hash, also the agreement token policy ID | [`10d783d513e35337fbf78ceb88417af10e9d6dfd738524a349fa2391`](https://preprod.cardanoscan.io/tokenPolicy/10d783d513e35337fbf78ceb88417af10e9d6dfd738524a349fa2391) |
| `cofi` address, where agreements live | [`addr_test1wqgd0q74z034xdlm77xwhzzp0tcsa8tdl4ec2f9rf8az8ygmr0pcn`](https://preprod.cardanoscan.io/address/addr_test1wqgd0q74z034xdlm77xwhzzp0tcsa8tdl4ec2f9rf8az8ygmr0pcn) |
| `cofi` reference script (UTxO) | [`abdf6340be80be821e8b07114d3b8a746b27bdf09857ac13f6b36efb1ca5677a#0`](https://preprod.cardanoscan.io/transaction/abdf6340be80be821e8b07114d3b8a746b27bdf09857ac13f6b36efb1ca5677a) |
| Protocol Settings NFT policy ID | [`d3ed60b3b2167c9cab17b9be8b9e5ca9622aac590c08b87168950e8e`](https://preprod.cardanoscan.io/tokenPolicy/d3ed60b3b2167c9cab17b9be8b9e5ca9622aac590c08b87168950e8e) (asset name `73657474696e6773`, "settings") |
| Protocol Settings address | [`addr_test1wrf76c9nkgt8e89tz7umazu7tj5ky24vtyxq3wr3dz2sarsr3lnlj`](https://preprod.cardanoscan.io/address/addr_test1wrf76c9nkgt8e89tz7umazu7tj5ky24vtyxq3wr3dz2sarsr3lnlj) |
| tUSD test stablecoin policy ID | [`10b9ae77bd6b17bc5c4779b20b4800ecd34008a38c6097701873dc8b`](https://preprod.cardanoscan.io/tokenPolicy/10b9ae77bd6b17bc5c4779b20b4800ecd34008a38c6097701873dc8b) (asset name `74555344`, "tUSD") |
| Fee address (operator) | [`addr_test1qpmlrdy8…z2sfyf`](https://preprod.cardanoscan.io/address/addr_test1qpmlrdy8ufcu5sw2jez4tt839ltkd30tpt4dcwc77ux2tnur8zt3t3xjnnfrsf5wuk6r09u6g4fuxpmc2qkshvwgrafsz2sfyf) |

Demo organizations:

| Organization | Treasury (Smart Wallet) address | Smart Wallet policy ID | Wallet Settings policy ID |
|---|---|---|---|
| Sponsor | [`addr_test1wpugse5kdam03076ew3a0kl8nz7zwt8sg4n8xhvmv5hk83cve8n4g`](https://preprod.cardanoscan.io/address/addr_test1wpugse5kdam03076ew3a0kl8nz7zwt8sg4n8xhvmv5hk83cve8n4g) | `788866966f76f8bfdacba3d7dbe798bc272cf04566735d9b652f63c7` | `b5b0d23387f20cab77317949ee5e9cf45fa1370ccfb5018c229f8c00` |
| Community | [`addr_test1wqtwnexl7frl7kav6pkhsgcnwgjlmjdzpa3pdux3kc5pjkqrnpym8`](https://preprod.cardanoscan.io/address/addr_test1wqtwnexl7frl7kav6pkhsgcnwgjlmjdzpa3pdux3kc5pjkqrnpym8) | `16e9e4dff247ff5bacd06d7823137225fdc9a20f6216f0d1b6281958` | `d1381d3f02235ff7b2b990acd38c8ca71a9c2d804139e0bf56e3da70` |
| Supplier (plain key wallet) | [`addr_test1qqle3n6k…q9cgaz`](https://preprod.cardanoscan.io/address/addr_test1qqle3n6k99wa6ay2rddw2vgga3edw08pc47hllt0qk4hspqse5j98v58wc603nukavqeuajxck6e0sg9xh9qf65fwhrqq9cgaz) | — | — |

Both treasuries identify themselves with a wallet NFT named `57414c4c4554`
("WALLET") under their own policy.

Protocol terms on preprod: fee 0.25%, with a minimum of 2 ADA or 1 tUSD;
maximum agreement duration 90 days. tUSD is a test token with no value: only
the deployer's key can mint it, and amounts use 6 decimals by convention
(`1 tUSD = 1_000_000` units; see `off-chain/src/test-token.ts`).

All of these values are public and come from
[`deployments/preprod.json`](deployments/preprod.json), which the deploy and
the demo setup write. If the protocol is ever redeployed, the `cofi` address
changes, since the script is parameterized by the Settings NFT.

## Run it

### Requirements

- [`just`](https://just.systems), Node.js 22.12 or later, and
  [Aiken](https://aiken-lang.org) 1.1.24.
- [Yaci DevKit](devnet/README.md) for the end-to-end tests:
  `npm install -g @bloxbean/yaci-devkit@0.12`.
- Linux or macOS. On Windows, use WSL2 (Ubuntu): the devnet does not run on
  native Windows.

### Build and test

```sh
just build   # on-chain blueprint, off-chain library, web app
just test    # every test, including end-to-end tests on a local devnet
```

`just test` builds the blueprint, runs the Aiken tests and the off-chain and
web app unit tests, then starts a throwaway Yaci devnet, runs the end-to-end
tests against it and tears it down. It fails, instead of skipping them, if
`yaci-devkit` is not on `PATH` or the devnet cannot start.

### Run the web app

It is live at [confi.site](https://confi.site). The web app lives in `frontend/` (Vite, React and MeshJS) and runs against
Cardano preprod. It needs the blueprint, so run `just build` once first.

```sh
cp frontend/.env.example frontend/.env   # then fill in VITE_DEMETER_KEY
just frontend                            # http://localhost:5173
```

It reads the chain through one of two providers:

- **Demeter**, its Blockfrost-compatible API (the default). Create the key at
  [console.demeter.run](https://console.demeter.run): Create port, then
  Blockfrost, then Preprod.
- **Koios** (`VITE_PROVIDER=koios`). The public instance needs no token. Koios
  sends no CORS headers, so the app's own server (`just frontend`, or
  `npm run preview` after a build) forwards it at `/koios`.

Without a key the app still opens and says which variable to fill in. Every
`VITE_` value, the key included, ends up in the JavaScript the browser
downloads, so use a key that only serves preprod.

The app finds the deployed protocol and the demo organizations in
`deployments/preprod.json` (`VITE_COFI_DEPLOYMENT`). Connect any CIP-30
wallet set to preprod (Eternl and Lace are suggested). The app refuses a
wallet on mainnet, and since CIP-30 does not tell one test network from
another, it also warns when preprod does not know the wallet's funds. Pick a
role (sponsor, community or supplier) and the app checks on chain whether the
wallet is a member of that organization's treasury.

From there you can:

- list the agreements, with their state, deposits and deadline;
- open a new one: the invoice PDF is shown in the form, so you can check it
  is the right document, and hashed in the browser; it is never uploaded. The
  screen previews the fee and each party's deposit before you sign;
- open an agreement to see its balances and countdown, reserve your
  organization's share, settle it once every share is in, or refund it after
  the deadline;
- see the receipt of a paid or refunded agreement, checked against the
  outputs of the transaction that closed it.
- see what one ADA is worth now in pesos, dollars, euros or reais (the
  header), and each ADA amount in the currency you choose. It is mainnet
  ADA's price from CoinGecko (Binance if it fails), for reference: tADA are
  worth nothing.

The demo's treasuries only take the team's signatures. To run a whole
agreement with your own wallet, open **Tus tesorerías** and make two
treasuries: each is a ContractsLibrary Smart Wallet with your wallet as its
only member (1 of 1) unless you add co-signers, made with two signatures (its
Settings, then the wallet) and funded with a third. The app remembers them in that browser and
offers them wherever a treasury is chosen or paid from. Get test ADA from the
[Cardano faucet](https://docs.cardano.org/cardano-testnets/tools/faucet).

### Reserve with several signatures

A treasury can have up to ten members and need several of them to reserve:

1. Each co-signer connects their wallet, opens **Tus tesorerías** and copies
   **Tu dirección de firmante**.
2. Whoever makes the treasury ticks **Varios firmantes**, pastes those
   addresses and chooses how many signatures it needs.
3. To reserve, a member opens the agreement, chooses who signs next and signs.
   The app gives them a link. Nothing is sent yet.
4. Each co-signer opens the link, checks the amount, the supplier and the
   invoice, and signs. The last one sends the reserve. The others pass on the
   new link the app gives them.

The link carries the whole transaction, and the app has no server that stores
it. It lasts up to 12 hours and stops working if the agreement or the treasury
changes first; the member who started it then makes another. The app checks
the transaction against the chain before it lets anyone sign
([`spec/cofi.md` §9.10](spec/cofi.md)).

Whoever makes a treasury keeps control of it: their key alone can change its
members or close it and take the funds. The app has no button for either, nor
one to withdraw: from the app, funds leave a treasury only to reserve in an
agreement.

### Host the web app on Vercel

Import the repository in Vercel with **Root Directory `frontend`**; the rest
comes from `frontend/vercel.json`. The build (`frontend/scripts/vercel-build.sh`)
installs the Aiken version pinned in `on-chain/aiken.toml` and builds
`blueprint/plutus.json`, which the repository does not track, then builds the
app. With no `VITE_DEMETER_KEY` in the project's environment the app reads the
chain through Koios, which needs no key; `frontend/api/koios.ts` is the
`/koios` proxy the dev server provides locally. To use Demeter instead, set
`VITE_DEMETER_KEY` (it ends up in the bundle, like every `VITE_` value).

### Deploy to preprod

The protocol is already deployed (see above). To deploy your own instance:

```sh
cp off-chain/.env.example off-chain/.env.local   # then fill it in
just deploy-preprod
```

`off-chain/.env.local` (gitignored) holds the deployer's `MNEMONIC` and a
`DEMETER_API_KEY` or `KOIOS_API_KEY`. The deployer needs about 40 test ADA,
about 28 of which stay locked with the reference script for good. Stop any
local devnet first: the deploy refuses to run while `INDEXER_URL` is set in
`.env`.

The deploy runs three steps: it launches the protocol Settings with the demo
terms, publishes `cofi` as a reference script, and mints 1,000,000 tUSD to the
deployer. It records each step in `deployments/<network>.json` as soon as it
is submitted. Running it again is safe: a recorded step is checked on chain
and never sent twice. The file holds no secrets. The same deploy runs against
a local devnet with `just -f off-chain/Justfile deploy devnet`.

### Prepare the demo

`just demo-preprod` runs the deploy if it is missing, and then:

1. Creates the sponsor's and the community's treasuries, two Smart Wallets that
   each organization's own test wallet signs for.
2. Funds them: 2,500 tADA and 100,000 tUSD for the sponsor, 800 tADA and 50,000
   tUSD for the community.
3. Opens an agreement for 1,000 tADA (800 and 200) with 60 days to go, and
   one for 500 tADA (400 and 100) that expires in an hour, to show the refund.

The deployer pays for all of it and needs about 3,400 tADA, the deploy
included. Like the deploy, it is safe to run again: it only does what is
missing.

A refund needs money to give back. Set `DEMO_SPONSOR_MNEMONIC` in
`off-chain/.env.local` and the setup also reserves the sponsor's 400 tADA.
Without it, reserve them from the web app before the deadline. To rehearse,
repeat only the part you need:

```sh
just demo-preprod refund 10   # a new agreement that expires in 10 minutes
just demo-preprod main        # a new 1,000 tADA agreement
just demo-preprod fund        # top the treasuries up again
```

The invoices are the two sample PDFs in `deployments/demo/`; each agreement
records the SHA-256 of its own.

### Run the keeper

Settle and Refund are open to anyone, and the web app offers both. The keeper
does them without anyone clicking: every minute it settles each agreement
whose shares are all in and refunds each one past its deadline.

```sh
just keeper --dry-run   # report what it would do, send nothing
just keeper             # run it; Ctrl+C to stop
just keeper --once      # one round, e.g. from cron
```

Its wallet is `MNEMONIC` in `off-chain/.env.local` and only pays the network
fee: the payouts go to the addresses fixed in each agreement, so it cannot
divert them. It never deploys. Details in
[`spec/cofi.md` §9.9](spec/cofi.md).

## Security

### Threat model, in short

The main risks for a validator like this one, and how `cofi` closes them
(full table in [`spec/cofi.md` §8](spec/cofi.md)):

- **Double satisfaction.** A transaction may spend only one agreement. Every
  payout must carry the agreement's id as its inline datum, so it cannot also
  pay something else in the same transaction. Payments owed to the same
  address are added up before checking, so one output cannot cover two of
  them.
- **Fake or tampered agreements.** The agreement token is minted once, named
  after a UTxO the transaction spends, and must stay in the agreement UTxO
  until it is burned. A deposit's continuation must have exactly the expected
  value, and a datum identical to the old one except for that party's flag.
- **Deposits that do not come from the treasury.** A deposit needs the
  party's Smart Wallet, identified by its NFT at its script address, to be
  spent in the same transaction and to lose exactly the share plus fee.
- **Wrong payee, wrong asset, short payment, skipped fee.** Settle and Refund
  pay only the addresses fixed at Open, in the agreement's currency, in full.
  The fee rate, minimum and address must equal the protocol Settings, and the
  fee split follows a fixed rule.
- **Time games.** Every time rule needs a finite bound. Deposit and Settle
  must end before the deadline and Refund must start at or after it, so the
  two never overlap. Times are milliseconds throughout.
- **Fake protocol terms or junk currencies.** The Settings NFT is a validator
  parameter, so a look-alike Settings UTxO is ignored. The currency must be on
  the Settings allowlist.

Accepted risks, documented in the spec: a treasury's members decide where the
rest of a deposit transaction's value goes; whoever makes a treasury can change
its rule or close it alone; Smart Wallet spending limits cover
ADA only, not stablecoins; payout addresses must be able to receive funds;
and nothing happens by itself, so someone has to submit Settle or Refund
(anyone can).

### Tests

- **Aiken: 91 tests** for `cofi` and its helpers (87 unit tests and 4
  property-based tests), in `on-chain/validators/cofi.ak` and
  `on-chain/lib/cofi/`. They cover every attack case listed in
  [`spec/cofi.md` §8.2](spec/cofi.md): minting twice, deposits from a personal
  wallet or another organization's wallet, wrong amounts, tampered terms,
  double deposits, two agreements in one transaction, settling early, late or
  short, refunding early, missing payout tags, and more. Property tests check
  that the fee split always adds up and that a deposit is accepted at exactly
  the right amount and rejected one unit off.
- **End to end on a real chain** (a local Yaci devnet, run by `just test`):
  - the happy path, Open → Deposit → Settle, in ADA and in tUSD, with two and
    three organizations and deposits in different orders;
  - refunds after the deadline, with some or all shares deposited;
  - rejections: a deposit from a personal wallet, a settle with a share
    missing, a settle that sends the protocol fee to another address, and a
    refund before the deadline are each submitted to the node and refused,
    and leave the agreement unchanged;
  - creating and funding Smart Wallets, minting tUSD, the deploy and the
    demo setup, including that running them again sends nothing twice;
  - the keeper, after the demo setup: one round settles the agreement whose
    shares are all in and refunds the expired one, and the next sends
    nothing;
  - the web app's own transaction builders, from opening an agreement on
    the create screen to settling it and rebuilding its receipt from the
    chain;
  - one wallet making two treasuries from the app, one of them resumed after
    a reload, then opening an agreement between them, reserving both shares
    and settling it;
  - two wallets sharing a 2-of-2 treasury: one starts the deposit, the node
    refuses it with one signature missing, and the other signs it from the
    link and sends it.
- Unit tests for the off-chain builders, the agreement queries and the web
  app.

### Not audited

Neither `cofi` nor ContractsLibrary has been audited, and ContractsLibrary
v0.2.0 is a pre-release whose behavior may change between versions. This
project is for testnets only. Do not use it with real funds.

## What is ours and what is not

Only the code written during the hackathon is ours. The first commit of this
repository (`08bfcbf`) is the project exactly as `cardano-init` generated it;
`git diff 08bfcbf HEAD` shows everything the team changed or added.

### Third-party components

| Component | Used for |
|---|---|
| [cardano-init](https://github.com/input-output-hk/cardano-init) | The project scaffold: layout, `Justfile`s, `AGENTS.md`, the blueprint and `.env` wiring, the devnet test runner and the off-chain Node helpers (`node.ts`, and `settings.ts`, since adapted). It shipped with a gift card example, which was removed; it is still in `08bfcbf`. |
| [ContractsLibrary](https://github.com/input-output-hk/contracts-library) v0.2.0 (`contracts-library-aiken`, `@contracts-library/meshjs`) | Smart Wallet and Settings validators and their transaction builders. |
| [Aiken](https://aiken-lang.org) and its [stdlib](https://github.com/aiken-lang/stdlib) and [fuzz](https://github.com/aiken-lang/fuzz) libraries | On-chain language, standard library, property tests. |
| [MeshJS](https://meshjs.dev) (`@meshsdk/core`, `@meshsdk/core-cst`) | Transaction building, providers and CIP-30 wallets. |
| [Yaci DevKit](https://devkit.yaci.xyz) | Local devnet for the end-to-end tests. |
| [Vite](https://vite.dev), [React](https://react.dev), [Vitest](https://vitest.dev) | Web app tooling and tests. |
| [Demeter](https://demeter.run) and [Koios](https://koios.rest) | Chain providers for preprod (services, not code). |

### New code

- `on-chain/validators/cofi.ak` and `on-chain/lib/cofi/`: the `cofi`
  validator, its types, checks and fee split, and their tests.
  `on-chain/lib/protocol_settings.ak` and `on-chain/lib/helpers.ak` come from
  the scaffold and were adapted to read the `cofi` terms.
- `off-chain/src/cofi.ts` (Open, Deposit, Settle, Refund builders),
  `agreements.ts` (listing agreements, their state and history),
  `wallets.ts` (organization Smart Wallets), `test-token.ts` (tUSD),
  `deploy.ts`, `demo.ts`, `keeper.ts` and their CLIs (preprod deploy, demo
  setup and the keeper),
  `pending.ts`, `blueprint.ts`, `plutus-data.ts`, and their unit and
  end-to-end tests.
- `frontend/`: the web app (the scaffold had none).
- `spec/cofi.md`: the protocol specification.

## License

[Apache License 2.0](LICENSE), the same license as ContractsLibrary and MeshJS.
