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
