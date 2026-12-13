import {
  type BuiltTx,
  CachedFetcher,
  customNetwork,
  MeshWallet,
  minCoin,
  type NetworkInput,
  networkConfig,
  output,
  resolveScriptHash,
  toMeshUtxo,
  TxBuilder,
  YaciProvider,
} from "@meshsdk/core";
import { launchParts, SETTINGS_TOKEN_NAME, settingsDatumToData, settingsScriptAddress } from "@contracts-library/meshjs";

import { type CofiParams, cofiParamsToData, validateCofiParams } from "../protocol/cofi";
import { paymentKeyHash, type SettingsDeployment, type SettingsInput, settingsScriptFor } from "../protocol/settings";
import { fundWallet, launchWalletSettings, mintSmartWallet, OrgWallet, walletIdentity } from "../protocol/wallets";

// Test support for the end-to-end tests against a local Yaci devnet: a funded
// wallet, the protocol Settings, and the organizations' Smart Wallets. The web
// app never launches the protocol Settings (the deploy does, in off-chain/), so
// that lives here and not in ../protocol. The treasuries are made with the
// app's own builders (../protocol/wallets.ts). Never imported by the app.

/** A live Yaci devnet: its indexer, admin API and the provider on them. */
export type Devnet = { provider: YaciProvider; indexerUrl: string; adminUrl: string };

export function devnet(indexerUrl: string, adminUrl: string): Devnet {
  return { provider: new YaciProvider(indexerUrl, adminUrl), indexerUrl, adminUrl };
}


const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Sign a built transaction with its payer and submit it. Returns the tx hash. */
export async function signAndSubmit(built: BuiltTx): Promise<string> {
  await built.sign();
  await built.submit();
  return built.txHash;
}

/** Poll `fn` until `ok(result)` or we run out of tries. */
export async function poll<T>(fn: () => Promise<T>, ok: (v: T) => boolean, tries = 60, ms = 1000): Promise<T> {
  let last!: T;
  for (let i = 0; i < tries; i++) {
    last = await fn();
    if (ok(last)) return last;
    await sleep(ms);
  }
  throw new Error("timed out waiting for the devnet to reach the expected state");
}

/**
 * Wait until `txHash` is indexed and, if given, listed at `address`.
 *
 * Then forget the address lists read before it. A MeshWallet takes its own from
 * a cache its provider shares, kept for 10 s. A BuiltTx clears it on submit, but
 * a transaction sent by the bare provider, as the co-signers' is, does not: the
 * payer's next transaction would spend the same inputs again.
 */
export async function waitForTx(provider: YaciProvider, txHash: string, address?: string, timeoutMs = 180_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (
        (await provider.fetchUTxOs(txHash)).length > 0 &&
        (address === undefined || (await provider.fetchAddressUTxOs(address)).some((u) => u.input.txHash === txHash))
      ) {
        CachedFetcher.wrap(provider).clearVolatile();
        return;
      }
    } catch {
      // not indexed yet
    }
    await sleep(2000);
  }
  throw new Error(`tx ${txHash} was not confirmed in time`);
}

/** The devnet's slot clock, from its latest block (Yaci Store has no genesis endpoint). */
export async function devnetNetwork(provider: YaciProvider): Promise<NetworkInput> {
  const block = await provider.get("blocks/latest");
  return customNetwork({
    name: "devnet",
    systemStart: Number(block.time) * 1000 - Number(block.slot) * 1000,
    slotLengthMs: 1000,
    epochLength: 600,
  });
}

/** A fresh faucet-funded wallet (unless `fund` is false) and the devnet's network. */
export async function freshWallet({ provider }: Devnet, fund = true) {
  const brewed = MeshWallet.brew();
  const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
  const wallet = new MeshWallet({ networkId: 0, fetcher: provider, submitter: provider, key: { type: "mnemonic", words } });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  if (fund) {
    // Yaci's top-up amount is in ADA, not lovelace.
    await provider.addressTopup(address, "10"); // collateral
    await provider.addressTopup(address, "1000");
    await provider.addressTopup(address, "1000");
    await poll(() => provider.fetchAddressUTxOs(address), (utxos) => utxos.length >= 3);
  }
  return { wallet, address, network: await devnetNetwork(provider) };
}

/**
 * Build the transaction that launches the protocol Settings instance holding
 * `params`, owned by the paying wallet's key (it may propose and apply
 * changes). Returns the built, UNSIGNED transaction and the deployment to
 * persist; `settingsRefFor(deployment, networkId)` is the `SettingsRef` that
 * parameterises `cofi`.
 */
export async function launchCofiSettings(
  input: SettingsInput & { params: CofiParams; applyDelay?: number },
): Promise<{ built: BuiltTx; deployment: SettingsDeployment }> {
  validateCofiParams(input.params);
  const builder = new TxBuilder({ network: input.network, provider: input.provider });
  const { utxos, changeAddress } = await builder.readPayer(input.wallet);
  const seed = utxos[0];
  if (seed === undefined) throw new Error("No UTxOs found in wallet");

  const authKeyHash = paymentKeyHash(changeAddress);
  const deployment: SettingsDeployment = {
    seedUtxo: { txHash: seed.txHash, outputIndex: seed.outputIndex },
    authKeyHash,
    applyDelay: input.applyDelay ?? 0,
  };
  const script = settingsScriptFor(deployment);
  const networkId = networkConfig(input.network).networkId === 1 ? 1 : 0;
  const current = cofiParamsToData(input.params);
  // The library's default 1.5 ADA does not cover a CofiParams datum. Propose
  // keeps the UTxO's value while it adds the pending value, so size the
  // output for a proposal as large as the current parameters.
  const policyId = resolveScriptHash(script.code, script.version);
  const pending = output({
    address: settingsScriptAddress(script, networkId),
    value: { lovelace: 1n, [policyId + SETTINGS_TOKEN_NAME]: 1n },
    datum: {
      type: "inline",
      data: settingsDatumToData({ current, next: current, nextApply: Number.MAX_SAFE_INTEGER }),
    },
  });
  const { coinsPerUtxoSize } = (await builder.chain()).params;
  const parts = launchParts({
    script,
    seedUtxo: toMeshUtxo(seed),
    datum: { current, next: null, nextApply: null },
    applyAuth: { kind: "key", hash: authKeyHash },
    networkId,
    minUtxoLovelace: minCoin(pending, { coinsPerUtxoSize }),
  });
  const built = await builder.build(parts, { payer: input.wallet });
  return { built, deployment };
}

/** Launch the wallet Settings (1-of-1), mint the Smart Wallet, and fund it with lovelace. */
export async function createOrg(net: Devnet, fundLovelace: bigint) {
  const { provider } = net;
  const { wallet, address, network } = await freshWallet(net);
  const keyHash = paymentKeyHash(address);
  const input = { provider, wallet, network };
  const launch = await launchWalletSettings({ ...input, config: { members: [keyHash], threshold: 1 } });
  await waitForTx(provider, await signAndSubmit(launch.built));
  const minted = await mintSmartWallet({ ...input, settings: launch.settings });
  await waitForTx(provider, await signAndSubmit(minted.built), walletIdentity(minted.deployment, 0).address);
  const org = new OrgWallet({ ...input, deployment: minted.deployment });
  const funded = await fundWallet({ ...input, org, assets: [{ unit: "lovelace", quantity: fundLovelace.toString() }] });
  await waitForTx(provider, await signAndSubmit(funded), org.identity.address);
  return { org, wallet, address, keyHash, deployment: minted.deployment };
}
