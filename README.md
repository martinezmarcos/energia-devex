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
