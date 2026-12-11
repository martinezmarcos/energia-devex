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

The off-chain's `walletIdentity` and `walletSettingsRef` return these values.
They are all public.

## Test stablecoin (tUSD)

`tUSD` is a test token with no value. It exists only to show agreements
denominated in a token on the local devnet and on preprod. Its minting policy
is a native script signed by the deployer's payment key, so only that key can
mint it, and the supply is unlimited. Amounts use 6 decimals by an off-chain
convention (`1 tUSD = 1_000_000` units). See `off-chain/src/test-token.ts` and
`spec/cofi.md` §9.6.
