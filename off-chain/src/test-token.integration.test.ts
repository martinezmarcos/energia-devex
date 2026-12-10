import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import { mint, TxBuilder, TxError, type UTxO } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { ADA, decodeCofiSettings, launchCofiSettings } from "./cofi.js";
import { findSettingsUtxo } from "./contract.js";
import { waitForTx } from "./node.js";
import { paymentKeyHash, settingsRefFor } from "./settings.js";
import { demoCofiParams, mintTestToken, parseTokenAmount, testTokenFor } from "./test-token.js";
import { createOrg, devnet, freshWallet, signAndSubmit } from "./testing/devnet.js";
import { OrgWallet } from "./wallets.js";

// End-to-end test of the tUSD test stablecoin and the cofi protocol Settings
// against a local Yaci devnet (spec/cofi.md §9.6): mint tUSD, pay the
// operational wallet, fund two organization Smart Wallets through their
// Deposit, then launch the protocol Settings with ADA and tUSD and read it
// back. Same gate as wallets.integration.test.ts: it runs only when a devnet
// is live (INDEXER_URL), and needs no blueprint, so the Settings is read
// with findSettingsUtxo + decodeCofiSettings rather than CofiContract.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "";

const quantityOf = (utxos: UTxO[], unit: string): bigint =>
  utxos.reduce(
    (sum, u) => sum + BigInt(u.output.amount.find((a) => a.unit === unit)?.quantity ?? "0"),
    0n,
  );

(canRun ? describe : describe.skip)("tUSD and the cofi protocol Settings on a Yaci devnet", () => {
  const net = devnet(indexerUrl, adminUrl);
  const { provider } = net;

  it("mints tUSD, funds the operational and Smart Wallets, and launches the Settings", async () => {
    const deployer = await freshWallet(net);
    const operational = await freshWallet(net, false);
    const input = { provider, wallet: deployer.wallet, network: deployer.network };

    // 1. Mint 10,000 tUSD: 1,000 to the operational wallet, the rest to the deployer.
    const minted = await mintTestToken({
      ...input,
      quantity: parseTokenAmount("10000"),
      recipients: [{ address: operational.address, quantity: parseTokenAmount("1000") }],
    });
    const token = minted.token;
    expect(token).toEqual(testTokenFor(deployer.address));
    await waitForTx(provider, await signAndSubmit(minted.built), operational.address);

    expect(quantityOf(await provider.fetchAddressUTxOs(operational.address), token.unit)).toBe(
      1_000_000_000n,
    );
    expect(quantityOf(await provider.fetchAddressUTxOs(deployer.address), token.unit)).toBe(
      9_000_000_000n,
    );

    // 2. Two organization Smart Wallets, each funded with tUSD by the deployer
    //    through the wallet's own Deposit.
    const orgs = [
      { ...(await createOrg(net, "SPONSOR", 10_000_000n)), tusd: parseTokenAmount("2500") },
      { ...(await createOrg(net, "COMMUNITY", 10_000_000n)), tusd: parseTokenAmount("1500.5") },
    ];
    for (const { label, deployment, org, tusd } of orgs) {
      const funder = new OrgWallet({ ...input, deployment });
      const fund = await funder.fund([{ unit: token.unit, quantity: tusd.toString() }]);
      await waitForTx(provider, await signAndSubmit(fund), org.identity.address);

      const { walletUtxo } = await org.fetch();
      expect(quantityOf([walletUtxo], token.unit), label).toBe(tusd);
      // Still a single, NFT-holding UTxO at the wallet address.
      expect(await provider.fetchAddressUTxOs(org.identity.address), label).toHaveLength(1);
    }
    expect(quantityOf(await provider.fetchAddressUTxOs(deployer.address), token.unit)).toBe(
      9_000_000_000n - 2_500_000_000n - 1_500_500_000n,
    );

    // 3. The protocol Settings with ADA and tUSD, read back from the chain.
    const params = demoCofiParams({ feeAddress: operational.address, testToken: token });
    const launch = await launchCofiSettings({ ...input, params });
    expect(launch.deployment.authKeyHash).toBe(paymentKeyHash(deployer.address));
    await waitForTx(provider, await signAndSubmit(launch.built));

    const ref = settingsRefFor(launch.deployment, 0);
    const utxo = await findSettingsUtxo(provider, ref);
    expect(utxo, "Settings UTxO").toBeDefined();
    expect(utxo!.output.amount.find((a) => a.unit === ref.policyId + ref.tokenName)?.quantity).toBe(
      "1",
    );
    const onChain = decodeCofiSettings(utxo!.output.plutusData!);
    expect(onChain).toMatchObject({
      feeBps: 25,
      feeAddress: {
        paymentCredential: { type: "key", hash: paymentKeyHash(operational.address) },
      },
      maxDuration: 7_776_000_000,
      currencies: [
        { currency: ADA, feeMin: 2_000_000n },
        { currency: token.currency, feeMin: 1_000_000n },
      ],
    });
    expect(onChain).toEqual(params);
  }, 900_000);

  it("rejects a tUSD mint that the deployer's key did not sign", async () => {
    const deployer = await freshWallet(net, false);
    const attacker = await freshWallet(net);
    const token = testTokenFor(deployer.address);

    // The attacker's own mintTestToken mints under a different policy.
    expect(testTokenFor(attacker.address).policyId).not.toBe(token.policyId);

    // Forging under the deployer's policy, paid and signed by the attacker.
    const builder = new TxBuilder({ network: attacker.network, provider });
    const forge = async () => {
      const built = await builder.build(
        mint.native({ script: token.script, assets: { [token.assetName]: 1_000_000_000n } }),
        { payer: attacker.wallet },
      );
      return signAndSubmit(built);
    };
    const error = await forge().then(
      () => null,
      (e: unknown) => e,
    );
    // Built and signed fine; the ledger refused it because the native script
    // (sig of the deployer's key) does not validate.
    expect(TxError.is(error, "REJECTED")).toBe(true);
    const cause = (error as Error & { cause?: unknown }).cause;
    expect(cause instanceof Error ? cause.message : JSON.stringify(cause)).toMatch(
      /ScriptWitnessNotValidatingUTXOW/,
    );

    // Nothing was minted under the deployer's policy.
    expect(quantityOf(await provider.fetchAddressUTxOs(attacker.address), token.unit)).toBe(0n);
  }, 300_000);
});
