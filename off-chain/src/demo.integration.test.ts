import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { config as loadDotenv } from "dotenv";
import { describe, expect, it } from "vitest";

import { hasBundledBlueprint } from "./blueprint.js";
import {
  DEMO_ROLES,
  type DemoAction,
  type DemoContext,
  type DemoRecord,
  describeDemo,
  runDemo,
  TREASURY_TARGETS,
  treasuryDeploymentOf,
} from "./demo.js";
import {
  chainRunners,
  type DeploymentRecord,
  readDeployment,
  runDeploy,
  settingsDeploymentOf,
  writeDeployment,
} from "./deploy.js";
import { CofiContract } from "./cofi.js";
import { keeperRound } from "./keeper.js";
import { waitForTx, waitUntil } from "./node.js";
import { resubmitter } from "./pending.js";
import { chainTime, paymentKeyHash, settingsRefFor } from "./settings.js";
import { devnet, freshWallet, poll } from "./testing/devnet.js";
import { OrgWallet } from "./wallets.js";

// The demo setup (spec/cofi.md §9.8) against a local Yaci devnet, right after
// a deploy: a first run creates and funds the treasuries and opens the two
// agreements; a second one sends nothing and leaves the file byte for byte; a
// run cut before a transaction is sent, or after it went in but before it was
// recorded, resumes with the saved transaction and sends nothing twice; `refund` and
// `fund` do only what they say. Then the keeper (./keeper.ts) settles the
// agreement whose shares are all in and refunds the one that expired.
//
// Same gate as ./deploy.integration.test.ts.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();

const requireDevnet = (process.env.CARDANO_INIT_REQUIRE_DEVNET ?? "").trim() !== "";
if (requireDevnet && indexerUrl !== "" && !hasBundledBlueprint()) {
  describe("cofi demo on a Yaci devnet", () => {
    it("must run under CARDANO_INIT_REQUIRE_DEVNET (devnet is live)", () => {
      throw new Error("Devnet is live but no bundled blueprint: build the on-chain component first.");
    });
  });
}

(canRun ? describe : describe.skip)("cofi demo on a Yaci devnet", () => {
  const net = devnet(indexerUrl, adminUrl);
  const { provider } = net;

  it("prepares the demo once, resumes, and opens new agreements on request", async () => {
    // As on preprod: the deployer starts with one UTxO of about 5,300 ADA.
    const deployer = await freshWallet(net, false);
    await provider.addressTopup(deployer.address, "5300");
    await poll(
      () => provider.fetchAddressUTxOs(deployer.address),
      (utxos) => utxos.length === 1,
    );
    const sponsor = await freshWallet(net);
    const community = await freshWallet(net, false);
    const supplier = await freshWallet(net, false);

    const path = join(mkdtempSync(join(tmpdir(), "cofi-demo-")), "devnet.json");
    const wait = (txHash: string, address?: string) => waitForTx(provider, txHash, address);
    const { wallet, address: deployerAddress, network } = deployer;
    const resubmit = resubmitter(provider, network);
    await runDeploy({
      path,
      record: {
        version: 1,
        network: "devnet",
        networkId: 0,
        updatedAt: new Date().toISOString(),
        deployer: { address: deployerAddress, keyHash: paymentKeyHash(deployerAddress) },
      } satisfies DeploymentRecord,
      runners: chainRunners({
        provider,
        wallet,
        network,
        networkId: 0,
        deployerAddress,
      }),
      chain: provider,
      wait: (txHash) => wait(txHash, deployerAddress),
      resubmit,
    });

    let writes = 0;
    let cutAt: number | undefined;
    // A cut after the write (the process stops right after saving), or instead
    // of it (the save itself fails).
    let cutLosesWrite = false;
    const ctx: DemoContext = {
      provider,
      wallet,
      deployerAddress,
      network,
      networkId: 0,
      addresses: {
        sponsor: sponsor.address,
        community: community.address,
        supplier: supplier.address,
      },
      wait,
      resubmit,
      now: () => chainTime(provider),
      write: (record) => {
        writes += 1;
        if (writes === cutAt && cutLosesWrite) throw new Error("cut");
        writeDeployment(path, record);
        if (writes === cutAt) throw new Error("cut");
      },
    };
    const run = (action?: DemoAction, extra: Partial<DemoContext> = {}) =>
      runDemo({ ...ctx, ...extra }, readDeployment(path) as DemoRecord, action);
    const treasury = (record: DemoRecord, role: (typeof DEMO_ROLES)[number]) =>
      new OrgWallet({
        provider,
        wallet,
        network,
        deployment: treasuryDeploymentOf(record.wallets![role]!),
      }).fetch();
    const lovelaceAt = async (address: string) =>
      (await provider.fetchAddressUTxOs(address))
        .flatMap((u) => u.output.amount)
        .filter((a) => a.unit === "lovelace")
        .reduce((sum, a) => sum + BigInt(a.quantity), 0n);
    const held = async (record: DemoRecord, role: (typeof DEMO_ROLES)[number], unit: string) =>
      BigInt(
        (await treasury(record, role)).walletUtxo.output.amount.find((a) => a.unit === unit)
          ?.quantity ?? "0",
      );

    // 1. A run cut when the sponsor's Settings are saved as pending, before they
    //    are sent...
    cutAt = 1;
    await expect(run()).rejects.toThrow("cut");
    const unsent = readDeployment(path) as DemoRecord;
    expect(unsent.demo).toBeUndefined();
    const savedSettings = unsent.pending!["sponsor settings"]!;

    // ...sends that same transaction when resumed. Then the save that records
    // the treasury's mint fails, with the mint on chain (the 3rd write: the
    // Settings' confirmation, the mint's pending entry, the mint's confirmation).
    writes = 0;
    cutAt = 3;
    cutLosesWrite = true;
    await expect(run()).rejects.toThrow("cut");
    const halfway = readDeployment(path) as DemoRecord;
    expect(halfway.wallets).toBeUndefined();
    const launched = halfway.demo!.launching!.sponsor!;
    expect(launched.txHash).toBe(savedSettings.txHash);
    expect(Object.keys(halfway.pending!)).toEqual(["sponsor treasury"]);

    // ...and resumes by finding the mint on chain, on the same Settings.
    cutAt = undefined;
    const first = await run();
    expect(Object.keys(first.sent)).toEqual([
      "sponsor treasury",
      "community settings",
      "community treasury",
      "sponsor funds",
      "community funds",
      "main agreement",
      "refund agreement",
    ]);
    const done = readDeployment(path) as DemoRecord;
    expect(done).toEqual(JSON.parse(JSON.stringify(first.record)));
    expect(done.wallets!.sponsor!.settings.txHash).toBe(launched.txHash);
    expect(done.demo!.launching).toBeUndefined();
    expect(done.pending).toBeUndefined();
    expect(first.sent["sponsor treasury"]).toBe(halfway.pending!["sponsor treasury"]!.txHash);

    // Each treasury is its organization's, with the funds of the demo.
    const tUSD = done.testToken!.unit;
    for (const [role, member] of [
      ["sponsor", sponsor.address],
      ["community", community.address],
    ] as const) {
      expect((await treasury(done, role)).config).toEqual({
        members: [paymentKeyHash(member)],
        threshold: 1,
      });
      expect(await held(done, role, "lovelace")).toBe(TREASURY_TARGETS[role].lovelace);
      expect(await held(done, role, tUSD)).toBe(TREASURY_TARGETS[role].testToken);
    }

    // 1,000 ADA plus 0.25%: 800 + 2 and 200 + 0.5.
    expect(done.demo!.agreements!.main!.deposits).toEqual({
      sponsor: "802000000",
      community: "200500000",
    });

    // 2. A second run sends nothing and leaves the file as it is.
    const before = readFileSync(path);
    expect((await run()).sent).toEqual({});
    expect(readFileSync(path).equals(before)).toBe(true);

    // 3. With the sponsor's wallet, it reserves the sponsor's share.
    const reserved = await run(undefined, { sponsorWallet: sponsor.wallet });
    expect(Object.keys(reserved.sent)).toEqual(["refund agreement, sponsor share"]);
    expect(await held(reserved.record, "sponsor", "lovelace")).toBe(
      TREASURY_TARGETS.sponsor.lovelace - 401_600_000n,
    );

    // 4. `refund` opens another one, reserved too; `main` stays as it was.
    const again = await run({ kind: "refund", minutes: 2 }, { sponsorWallet: sponsor.wallet });
    expect(Object.keys(again.sent)).toEqual([
      "refund agreement",
      "refund agreement, sponsor share",
    ]);
    expect(again.record.demo!.agreements!.main).toEqual(done.demo!.agreements!.main);
    expect(again.record.demo!.agreements!.refund!.agreementId).not.toBe(
      done.demo!.agreements!.refund!.agreementId,
    );

    // 5. `fund` tops up what the reservations took, and only that.
    const funded = await run({ kind: "fund" });
    expect(Object.keys(funded.sent)).toEqual(["sponsor funds"]);
    expect(funded.record.wallets!.sponsor!.funding).toMatchObject({
      lovelace: "803200000",
      testToken: "0",
    });
    expect(await held(funded.record, "sponsor", "lovelace")).toBe(TREASURY_TARGETS.sponsor.lovelace);

    const summary = (await describeDemo(ctx, funded.record, (p) => p)).join("\n");
    expect(summary).toContain("sponsor treasury: 2500 ADA, 100000 tUSD");
    expect(summary).toContain("main agreement: Abierto, 0 of 2 reserved");
    expect(summary).toMatch(/refund agreement: (Parcial|Vencido), 1 of 2 reserved/);

    // 6. Both organizations reserve their share of `main`, each paying its own fee.
    await provider.addressTopup(community.address, "50");
    await poll(
      () => provider.fetchAddressUTxOs(community.address),
      (utxos) => utxos.length > 0,
    );
    const cofiFor = (payer: typeof wallet) =>
      new CofiContract({
        provider,
        network,
        wallet: payer,
        settings: settingsRefFor(settingsDeploymentOf(funded.record.settings!), 0),
      });
    const main = funded.record.demo!.agreements!.main!;
    for (const [ix, role, member] of [
      [0, "sponsor", sponsor],
      [1, "community", community],
    ] as const) {
      const contract = cofiFor(member.wallet);
      const org = new OrgWallet({
        provider,
        wallet: member.wallet,
        network,
        deployment: treasuryDeploymentOf(funded.record.wallets![role]!),
      });
      const built = await contract.deposit(
        main.agreementId,
        ix,
        { wallet: org, signers: [paymentKeyHash(member.address)] },
        await chainTime(provider),
      );
      await built.sign();
      await built.submit();
      await wait(built.txHash, contract.script.address);
    }

    // 7. Once the short `refund` agreement has expired, one keeper round
    //    settles `main` and refunds it; the first `refund` one has an hour left.
    const keeper = cofiFor(wallet);
    const expiring = again.record.demo!.agreements!.refund!;
    await waitUntil(provider, Date.parse(expiring.deadline));
    const supplierBefore = await lovelaceAt(supplier.address);
    const round = () =>
      keeperRound({
        contract: keeper,
        now: () => chainTime(provider),
        send: async (built) => {
          await built.sign();
          await built.submit();
          await wait(built.txHash, deployerAddress);
          return built.txHash;
        },
      });
    const outcomes = await round();
    const byId = Object.fromEntries(outcomes.map((o) => [o.agreementId, o]));
    expect(byId[main.agreementId]).toMatchObject({ result: "sent", kind: "settle" });
    expect(byId[expiring.agreementId]).toMatchObject({ result: "sent", kind: "refund" });
    expect(byId[done.demo!.agreements!.refund!.agreementId]).toMatchObject({ result: "waiting" });
    expect(outcomes).toHaveLength(3);
    // The supplier is paid the whole invoice: 1,000 ADA.
    expect((await lovelaceAt(supplier.address)) - supplierBefore).toBe(1_000_000_000n);

    // A second round has nothing left to send.
    expect((await round()).map((o) => o.result)).toEqual(["waiting"]);
  }, 1_200_000);
});
