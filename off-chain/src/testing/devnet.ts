import { type BuiltTx, MeshWallet, YaciProvider } from "@meshsdk/core";

import { resolveNetwork, waitForTx } from "../node.js";
import { paymentKeyHash } from "../settings.js";
import { launchWalletSettings, mintSmartWallet, OrgWallet, walletIdentity } from "../wallets.js";

// Shared helpers for the integration tests against a local Yaci devnet. Test
// support only: excluded from the library build (../../tsconfig.json).

/** A live Yaci devnet: its indexer, admin API and the provider on them. */
export type Devnet = { provider: YaciProvider; indexerUrl: string; adminUrl: string };

export function devnet(indexerUrl: string, adminUrl: string): Devnet {
  return { provider: new YaciProvider(indexerUrl, adminUrl), indexerUrl, adminUrl };
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Sign a built transaction with its payer and submit it. Returns the tx hash. */
export async function signAndSubmit(built: BuiltTx): Promise<string> {
  await built.sign();
  await built.submit();
  return built.txHash;
}

/** Poll `fn` until `ok(result)` or we run out of tries. */
export async function poll<T>(
  fn: () => Promise<T>,
  ok: (v: T) => boolean,
  tries = 60,
  ms = 1000,
): Promise<T> {
  let last!: T;
  for (let i = 0; i < tries; i++) {
    last = await fn();
    if (ok(last)) return last;
    await wait(ms);
  }
  throw new Error("timed out waiting for the devnet to reach the expected state");
}

/** A fresh wallet (faucet-funded unless `fund` is false), its mnemonic and the devnet's network. */
export async function freshWallet({ provider, indexerUrl, adminUrl }: Devnet, fund = true) {
  const brewed = MeshWallet.brew();
  const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words },
  });
  await wallet.init();
  const address = await wallet.getChangeAddress();

  if (fund) {
    // NOTE: Yaci's topup amount is in ADA, not lovelace.
    await provider.addressTopup(address, "10"); // collateral
    await provider.addressTopup(address, "1000");
    await provider.addressTopup(address, "1000");
    await poll(
      () => provider.fetchAddressUTxOs(address),
      (utxos) => utxos.length >= 3,
    );
  }

  const network = await resolveNetwork(
    {
      network: "preview",
      networkId: 0,
      provider: { kind: "yaci", url: indexerUrl, adminUrl },
      mnemonic: words,
    },
    provider,
  );
  return { wallet, address, network, words };
}

/** Launch the wallet Settings (1-of-1), mint the Smart Wallet, and fund it. */
export async function createOrg(devnet: Devnet, label: string, fundLovelace: bigint) {
  const { provider } = devnet;
  const { wallet, address, network } = await freshWallet(devnet);
  const keyHash = paymentKeyHash(address);
  const input = { provider, wallet, network };

  const launch = await launchWalletSettings({
    ...input,
    config: { members: [keyHash], threshold: 1 },
  });
  await waitForTx(provider, await signAndSubmit(launch.built));

  const minted = await mintSmartWallet({ ...input, settings: launch.settings });
  await waitForTx(
    provider,
    await signAndSubmit(minted.built),
    walletIdentity(minted.deployment, 0).address,
  );

  const org = new OrgWallet({ ...input, deployment: minted.deployment });
  const before = await org.fetch();

  const fund = await org.fund([{ unit: "lovelace", quantity: fundLovelace.toString() }]);
  await waitForTx(provider, await signAndSubmit(fund), org.identity.address);
  const after = await org.fetch();

  return { label, org, before, after, keyHash, fundLovelace, deployment: minted.deployment };
}
