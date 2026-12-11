import {
  type Asset,
  type BuiltTx,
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
import {
  launchParts,
  SETTINGS_TOKEN_NAME,
  settingsDatumToData,
  settingsScriptAddress,
  walletConfigToData,
  walletDepositParts,
  walletMintParts,
  type WalletConfig,
  type WalletDatum,
} from "@contracts-library/meshjs";

import { type CofiParams, cofiParamsToData, validateCofiParams } from "../protocol/cofi";
import {
  findSettingsUtxo,
  paymentKeyHash,
  type SettingsDeployment,
  type SettingsInput,
  settingsScriptFor,
} from "../protocol/settings";
import {
  DEFAULT_WALLET_TOKEN_NAME,
  OrgWallet,
  type SmartWalletDeployment,
  smartWalletScriptFor,
  validateWalletConfig,
  walletDatumFor,
  type WalletDelegates,
  walletIdentity,
  walletSettingsRef,
  walletSettingsScript,
} from "../protocol/wallets";

// Test support for the end-to-end tests against a local Yaci devnet: a funded
// wallet, the protocol Settings, and the organizations' Smart Wallets. The web
// app never creates these (the deploy and the demo setup do, in off-chain/), so
// they live here and not in ../protocol. Never imported by the app.

/** A live Yaci devnet: its indexer, admin API and the provider on them. */
export type Devnet = { provider: YaciProvider; indexerUrl: string; adminUrl: string };

export function devnet(indexerUrl: string, adminUrl: string): Devnet {
  return { provider: new YaciProvider(indexerUrl, adminUrl), indexerUrl, adminUrl };
}

const networkIdOf = (input: SettingsInput): 0 | 1 => (networkConfig(input.network).networkId === 1 ? 1 : 0);
const ASSET_NAME = /^([0-9a-f]{2}){1,32}$/;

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

/** Wait until `txHash` is indexed and, if given, listed at `address`. */
export async function waitForTx(provider: YaciProvider, txHash: string, address?: string, timeoutMs = 180_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (
        (await provider.fetchUTxOs(txHash)).length > 0 &&
        (address === undefined || (await provider.fetchAddressUTxOs(address)).some((u) => u.input.txHash === txHash))
      )
        return;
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

/**
 * Build the transaction that launches a wallet's Settings instance (untyped
 * variant) holding `config`. The paying wallet's key may propose and apply
 * changes to it. Returns the built, UNSIGNED transaction and the deployment to
 * persist once it is submitted.
 */
export async function launchWalletSettings(
  input: SettingsInput & { config: WalletConfig; applyDelay?: number },
): Promise<{ built: BuiltTx; settings: SettingsDeployment }> {
  validateWalletConfig(input.config);
  const builder = new TxBuilder({ network: input.network, provider: input.provider });
  const { utxos, changeAddress } = await builder.readPayer(input.wallet);
  const seed = utxos[0];
  if (seed === undefined) throw new Error("No UTxOs found in wallet");

  const authKeyHash = paymentKeyHash(changeAddress);
  const settings: SettingsDeployment = {
    seedUtxo: { txHash: seed.txHash, outputIndex: seed.outputIndex },
    authKeyHash,
    applyDelay: input.applyDelay ?? 0,
  };

  const parts = launchParts({
    script: walletSettingsScript(settings),
    seedUtxo: toMeshUtxo(seed),
    datum: { current: walletConfigToData(input.config), next: null, nextApply: null },
    applyAuth: { kind: "key", hash: authKeyHash },
    networkId: networkIdOf(input),
  });
  const built = await builder.build(parts, { payer: input.wallet });
  return { built, settings };
}

/**
 * Build the transaction that mints an organization's Smart Wallet on an
 * already confirmed Settings instance (see `launchWalletSettings`). The paying
 * wallet's key becomes the wallet admin. Returns the built, UNSIGNED
 * transaction, the deployment to persist and the wallet's initial datum.
 */
export async function mintSmartWallet(
  input: SettingsInput & {
    settings: SettingsDeployment;
    walletTokenName?: string;
    delegates?: WalletDelegates;
  },
): Promise<{ built: BuiltTx; deployment: SmartWalletDeployment; datum: WalletDatum }> {
  const walletTokenName = input.walletTokenName ?? DEFAULT_WALLET_TOKEN_NAME;
  if (!ASSET_NAME.test(walletTokenName)) {
    throw new Error(
      `Wallet token name must be 1 to 32 bytes of lowercase hex, got "${walletTokenName}"`,
    );
  }
  const networkId = networkIdOf(input);

  const settingsRef = walletSettingsRef(input.settings, networkId);
  if ((await findSettingsUtxo(input.provider, settingsRef)) === undefined) {
    throw new Error(
      `Wallet Settings UTxO not found at ${settingsRef.address}. ` +
        "Submit and confirm launchWalletSettings first.",
    );
  }

  const builder = new TxBuilder({ network: input.network, provider: input.provider });
  const { utxos, changeAddress } = await builder.readPayer(input.wallet);
  const seed = utxos[0];
  if (seed === undefined) throw new Error("No UTxOs found in wallet");
  const adminKeyHash = paymentKeyHash(changeAddress);

  const deployment: SmartWalletDeployment = {
    settings: input.settings,
    seedUtxo: { txHash: seed.txHash, outputIndex: seed.outputIndex },
    adminKeyHash,
    walletTokenName,
  };
  const identity = walletIdentity(deployment, networkId);
  const { datum, registerScripts } = walletDatumFor(identity, input.delegates);

  const parts = walletMintParts({
    script: smartWalletScriptFor(deployment),
    walletTokenName,
    seedUtxo: toMeshUtxo(seed),
    datum,
    admin: { kind: "key", hash: adminKeyHash },
    registerScripts,
    networkId,
  });
  const built = await builder.build(parts, { payer: input.wallet });
  return { built, deployment, datum };
}

/** Build the transaction that deposits `assets` into a Smart Wallet, paid by `input.wallet`. */
export async function fundWallet(input: SettingsInput & { org: OrgWallet; assets: Asset[] }): Promise<BuiltTx> {
  const { walletUtxo } = await input.org.fetch();
  const parts = walletDepositParts({ script: input.org.script, walletUtxo, datum: input.org.datum, deposit: input.assets });
  return new TxBuilder({ network: input.network, provider: input.provider }).build(parts, { payer: input.wallet });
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
