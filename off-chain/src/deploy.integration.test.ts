import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { config as loadDotenv } from "dotenv";
import type { UTxO } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { cofiScript } from "./agreements.js";
import { ADA, CofiContract, decodeCofiSettings } from "./cofi.js";
import { hasBundledBlueprint } from "./blueprint.js";
import {
  chainRunners,
  type DeploymentRecord,
  DEPLOY_STEPS,
  type DeployStep,
  readDeployment,
  referenceLockAddress,
  runDeploy,
  settingsDeploymentOf,
  type StepRunner,
  writeDeployment,
} from "./deploy.js";
import { waitForTx } from "./node.js";
import { resubmitter } from "./pending.js";
import { findSettingsUtxo, paymentKeyHash, settingsRefFor } from "./settings.js";
import { demoCofiParams, testTokenFor } from "./test-token.js";
import { devnet, freshWallet } from "./testing/devnet.js";

// The deploy (spec/cofi.md §9.7) against a local Yaci devnet: a first run
// launches the Settings, publishes cofi as a reference script and mints tUSD;
// a second run sends nothing and leaves the file byte for byte; a step
// removed from the file runs again alone; a step recorded but missing on
// chain stops the deploy before any transaction.
//
// Same gate as ./cofi.integration.test.ts: it runs only when a devnet is live
// (INDEXER_URL) and the blueprint was bundled (cofi comes from it).

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();

// When set (by `just test`), a skip is a failure once a devnet is live.
const requireDevnet = (process.env.CARDANO_INIT_REQUIRE_DEVNET ?? "").trim() !== "";
if (requireDevnet && indexerUrl !== "" && !hasBundledBlueprint()) {
  describe("cofi deploy on a Yaci devnet", () => {
    it("must run under CARDANO_INIT_REQUIRE_DEVNET (devnet is live)", () => {
      throw new Error("Devnet is live but no bundled blueprint: build the on-chain component first.");
    });
  });
}

const quantityOf = (utxos: UTxO[], unit: string): bigint =>
  utxos.reduce(
    (sum, u) => sum + BigInt(u.output.amount.find((a) => a.unit === unit)?.quantity ?? "0"),
    0n,
  );

(canRun ? describe : describe.skip)("cofi deploy on a Yaci devnet", () => {
  const net = devnet(indexerUrl, adminUrl);
  const { provider } = net;

  it("deploys once, then verifies without sending anything", async () => {
    const { wallet, address, network, words } = await freshWallet(net);
    const path = join(mkdtempSync(join(tmpdir(), "cofi-deploy-")), "devnet.json");
    const wait = (txHash: string) => waitForTx(provider, txHash, address);

    // The real runners, counting the transactions they build and sign (each is then sent).
    let submits = 0;
    const real = chainRunners({
      provider,
      wallet,
      network,
      networkId: 0,
      deployerAddress: address,
    });
    const runners = Object.fromEntries(
      DEPLOY_STEPS.map((step) => [
        step,
        (async (record) => {
          submits += 1;
          return real[step](record);
        }) as StepRunner,
      ]),
    ) as Record<DeployStep, StepRunner>;
    const lines: string[] = [];
    const resubmit = resubmitter(provider, network);
    const deploy = (record: DeploymentRecord, waitFor = wait, write?: typeof writeDeployment) =>
      runDeploy({
        path,
        record,
        runners,
        chain: provider,
        wait: waitFor,
        resubmit,
        write,
        log: (l) => lines.push(l),
      });

    // 1. First run: every step.
    const first = await deploy({
      version: 1,
      network: "devnet",
      networkId: 0,
      updatedAt: new Date().toISOString(),
      deployer: { address, keyHash: paymentKeyHash(address) },
    });
    expect(first.ran).toEqual(["settings", "cofi", "testToken"]);
    expect(submits).toBe(3);
    const record = readDeployment(path)!;
    expect(record).toEqual(first.record);

    // The Settings holds the demo terms with ADA and tUSD.
    const token = testTokenFor(address);
    const settingsRef = settingsRefFor(settingsDeploymentOf(record.settings!), 0);
    const settingsUtxo = await findSettingsUtxo(provider, settingsRef);
    expect(settingsUtxo).toBeDefined();
    expect(decodeCofiSettings(settingsUtxo!.output.plutusData!)).toEqual(
      demoCofiParams({ feeAddress: address, testToken: token }),
    );
    expect(record.settings!.params.currencies).toEqual([
      { policy: ADA.policy, name: ADA.name, feeMin: "2000000" },
      { policy: token.policyId, name: "74555344", feeMin: "1000000" },
    ]);

    // cofi sits, forever, at the address of `any []`.
    const script = cofiScript(settingsRef, 0);
    expect(record.cofi!.scriptHash).toBe(script.policyId);
    const lock = referenceLockAddress(0);
    const refUtxo = (await provider.fetchAddressUTxOs(lock)).find(
      (u) =>
        u.input.txHash === record.cofi!.referenceScript.txHash &&
        u.input.outputIndex === record.cofi!.referenceScript.outputIndex,
    );
    expect(refUtxo?.output.scriptHash).toBe(script.policyId);

    // 1,000,000 tUSD to the deployer.
    expect(record.testToken!.unit).toBe(token.unit);
    expect(quantityOf(await provider.fetchAddressUTxOs(address), token.unit)).toBe(
      1_000_000_000_000n,
    );

    // 2. Second run: nothing sent, the file unchanged byte for byte.
    const before = readFileSync(path);
    const second = await deploy(readDeployment(path)!);
    expect(second.ran).toEqual([]);
    expect(submits).toBe(3);
    expect(readFileSync(path).equals(before)).toBe(true);
    expect(lines).toContain("Nothing to deploy: every step is recorded and on chain.");

    // 3. A step removed from the file runs again, alone.
    const { testToken: _removed, ...withoutToken } = readDeployment(path)!;
    writeDeployment(path, withoutToken as DeploymentRecord);
    const third = await deploy(readDeployment(path)!);
    expect(third.ran).toEqual(["testToken"]);
    expect(submits).toBe(4);
    expect(quantityOf(await provider.fetchAddressUTxOs(address), token.unit)).toBe(
      2_000_000_000_000n,
    );

    // 3b. The save that confirms a step fails after its transaction went in: the
    //     file keeps it as pending, and the next run finishes it with the same
    //     transaction, without building or minting again.
    const { testToken: _again, ...withoutToken2 } = readDeployment(path)!;
    writeDeployment(path, withoutToken2 as DeploymentRecord);
    const failingWrite: typeof writeDeployment = (p, r) => {
      if (r.testToken !== undefined) throw new Error("disk full");
      writeDeployment(p, r);
    };
    await expect(deploy(readDeployment(path)!, wait, failingWrite)).rejects.toThrow(/disk full/);
    expect(submits).toBe(5);
    const halfway = readDeployment(path)!;
    expect(halfway.testToken).toBeUndefined();
    const pendingMint = halfway.pending!.testToken!;
    expect(quantityOf(await provider.fetchAddressUTxOs(address), token.unit)).toBe(
      3_000_000_000_000n,
    );
    const fourth = await deploy(halfway);
    expect(fourth.ran).toEqual(["testToken"]);
    expect(submits).toBe(5);
    expect(lines).toContain(`testToken: pending tx ${pendingMint.txHash} found on chain.`);
    const finished = readDeployment(path)!;
    expect(finished.testToken!.txHash).toBe(pendingMint.txHash);
    expect(finished.pending).toBeUndefined();
    expect(quantityOf(await provider.fetchAddressUTxOs(address), token.unit)).toBe(
      3_000_000_000_000n,
    );

    // 4. A recorded Settings that is not on chain stops the deploy before any
    //    transaction (a reset devnet, or another network's file).
    const elsewhere = readDeployment(path)!;
    const missing: DeploymentRecord = {
      ...elsewhere,
      settings: { ...elsewhere.settings!, seedUtxo: { txHash: "ab".repeat(32), outputIndex: 0 } },
    };
    const quick = (txHash: string) => waitForTx(provider, txHash, address, 4_000);
    await expect(deploy(missing, quick)).rejects.toThrow(/settings step .* is not on devnet/);
    expect(submits).toBe(5);

    // 5. Nothing logged carries the mnemonic or any of its words: every line is
    //    a fixed template around a step name and a tx hash. (Matching words
    //    one by one would trip on BIP-39 words such as "chain" in the text.)
    const template =
      /^(Nothing to deploy: every step is recorded and on chain\.|(settings|cofi|testToken): (deploying\.\.\.|done, tx [0-9a-f]{64}\.|already deployed, found on chain\.|pending tx [0-9a-f]{64} (found on chain|sent again)\.))$/;
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(line).toMatch(template);
      expect(line).not.toContain(words.join(" "));
    }

    // 6. An Open built against the reference script (not submitted).
    const contract = new CofiContract({
      provider,
      network,
      wallet,
      settings: settingsRef,
      referenceScript: refUtxo,
    });
    const now = Date.now();
    const opened = await contract.openAgreement({
      invoiceHash: "00".repeat(32),
      supplier: address,
      currency: ADA,
      parties: [
        { wallet: { policyId: "a1".repeat(28), nftName: "" }, amount: 5_000_000n, refundTo: address },
        { wallet: { policyId: "b2".repeat(28), nftName: "" }, amount: 5_000_000n, refundTo: address },
      ],
      deadline: now + 3_600_000,
    });
    expect(
      opened.built.referenceInputs.some(
        (u) => u.txHash === refUtxo!.input.txHash && u.outputIndex === refUtxo!.input.outputIndex,
      ),
    ).toBe(true);
    expect(opened.built.tx).not.toContain(script.code);
  }, 900_000);
});
