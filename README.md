# Energia DevEx

## Run the tests

Install Node.js 22+, `just`, Aiken 1.1.24 and [Yaci DevKit](devnet/README.md).
Use WSL2 Ubuntu when working on Windows.

```sh
npm install -g @bloxbean/yaci-devkit@0.12
just test
```

From the repository root, `just test` builds the on-chain blueprint and runs
the full suite, including integration tests against a temporary Yaci devnet.
It fails if `yaci-devkit` is missing from `PATH` or the integration tests
cannot run. To run the off-chain suite independently, use `just test-off-chain`.

## Run the web app

The web app lives in `frontend/` (Vite, React and MeshJS) and reads Cardano
preprod.

```sh
cp frontend/.env.example frontend/.env   # then fill in VITE_DEMETER_KEY
just frontend                            # http://localhost:5173
```

The app reads the chain through one of two providers:

- **Demeter**, its Blockfrost-compatible API (the default). Create the key at
  [console.demeter.run](https://console.demeter.run): Create port, then
  Blockfrost, then Preprod.
- **Koios** (`VITE_PROVIDER=koios`). Its public instance needs no token.
  Koios sends no CORS headers, so the app's own server (`just frontend`, or
  `npm run preview` after a build) forwards it at `/koios`.

Without a key the app still opens and says which variable to fill in.

Every `VITE_` value, the key included, ends up in the JavaScript the browser
downloads. Use a key that only serves preprod.

### Connect a wallet

The app connects any CIP-30 wallet; Eternl and Lace are the ones it suggests.
Put the wallet on preprod first. The app blocks a wallet on mainnet. CIP-30
does not tell one test network from another, so the app also warns when preprod
does not know the wallet's funds.

Each person picks a role: sponsor, community or supplier. Reserving a share
needs a wallet that is a member of that organization's treasury. The app checks
this on chain, against the members in the treasury's Settings. It finds the
treasuries in the deployment file (`VITE_COFI_DEPLOYMENT`), under `wallets`:

```json
{
  "wallets": {
    "sponsor": {
      "policyId": "<wallet policy>",
      "nftName": "<wallet NFT name, hex>",
      "settings": {
        "policyId": "<settings policy>",
        "tokenName": "<settings NFT name, hex>",
        "address": "addr_test1…"
      }
    },
    "community": { "…": "the same fields" }
  }
}
```

`just demo-preprod` writes them (see *Prepare the demo*). They are all public.

## Test stablecoin (tUSD)

`tUSD` is a test token with no value. It exists only to show agreements
denominated in a token on the local devnet and on preprod. Its minting policy
is a native script signed by the deployer's payment key, so only that key can
mint it, and the supply is unlimited. Amounts use 6 decimals by an off-chain
convention (`1 tUSD = 1_000_000` units). See `off-chain/src/test-token.ts` and
`spec/cofi.md` §9.6.

## Deploy to preprod

`just deploy-preprod` puts the protocol on preprod in three steps:

1. Launch the protocol Settings with the demo terms (ADA and tUSD), with the
   fee paid to the deployer.
2. Publish the `cofi` validator as a reference script.
3. Mint 1,000,000 tUSD to the deployer.

Before the first run, copy `off-chain/.env.example` to `off-chain/.env.local`
and fill in `MNEMONIC` (the deployer) and `DEMETER_API_KEY` or
`KOIOS_API_KEY`. The deployer needs about 40 tADA, about 28 of which stay
locked with the reference script for good. Stop any local devnet first: the
deploy refuses to run while `INDEXER_URL` is set in `.env`.

```sh
cp off-chain/.env.example off-chain/.env.local   # then fill it in
just deploy-preprod
```

The deploy records each step in `deployments/preprod.json`. It is safe to run
again: a recorded step is checked on chain and never sent twice, and a run
with nothing left to do leaves the file as it is. The file holds no secrets,
only addresses, hashes and transaction ids. The same deploy runs against a
local devnet with `just -f off-chain/Justfile deploy devnet`. See
`spec/cofi.md` §9.7.

## Prepare the demo

`just demo-preprod` runs the deploy if it is missing, and then:

1. Creates the sponsor's and the community's treasuries, two Smart Wallets that
   each organization's own test wallet signs for.
2. Funds them: 2,500 tADA and 100,000 tUSD for the sponsor, 800 tADA and 50,000
   tUSD for the community.
3. Opens an agreement for 1,000 tADA (800 and 200) with 60 days to go, and
   one for 500 tADA (400 and 100) that expires in an hour, to show the refund.

The deployer pays for all of it and needs about 3,400 tADA, the deploy included.
Like the deploy, it is safe to run again: it only does what is missing. It ends
with the explorer links, the treasuries' balances and the agreements' state.

A refund needs money to give back. Set `DEMO_SPONSOR_MNEMONIC` in
`off-chain/.env.local` and the setup also reserves the sponsor's 400 tADA.
Without it, reserve them from the web app before the deadline.

To rehearse, repeat only the part you need:

```sh
just demo-preprod refund 10   # a new agreement that expires in 10 minutes
just demo-preprod main        # a new 1,000 tADA agreement
just demo-preprod fund        # top the treasuries up again
```

The invoices are the two sample PDFs in `deployments/demo/`; each agreement
records the SHA-256 of its own. Everything is written to
`deployments/preprod.json`, which the web app reads. It holds no secrets: commit
it after a run. See `spec/cofi.md` §9.8.
