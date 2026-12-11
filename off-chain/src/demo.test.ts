import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import { describe, expect, it, vi } from "vitest";

import {
  AGREEMENT_KINDS,
  DEMO_AGREEMENTS,
  DEMO_ROLES,
  type DemoContext,
  type DemoRecord,
  parseDemoAction,
  PREPROD_DEMO_ADDRESSES,
  runDemo,
  topUpAssets,
  treasuryDeploymentOf,
  treasuryRecordFor,
  TREASURY_TARGETS,
} from "./demo.js";
import { protocolFee, splitFee } from "./cofi.js";
import { paymentKeyHash } from "./settings.js";
import { demoCofiParams, testTokenFor } from "./test-token.js";
import { walletIdentity, walletSettingsRef } from "./wallets.js";

const TX = (byte: string) => byte.repeat(32);
const deployment = {
  settings: {
    seedUtxo: { txHash: TX("aa"), outputIndex: 1 },
    authKeyHash: "77".repeat(28),
    applyDelay: 0,
  },
  seedUtxo: { txHash: TX("bb"), outputIndex: 0 },
  adminKeyHash: "77".repeat(28),
  walletTokenName: "57414c4c4554",
};

describe("the demo wallets on preprod", () => {
  // The key hashes as the ticket that created them lists them (SCRUM-17).
  it.each([
    ["sponsor", "1684607c5ebabeac30c6f713db04f8b8a616622e8e85460c572f32ac"],
    ["community", "74df6e788d43d17935c00543746b27466846b0bab9a76858758b17a3"],
    ["supplier", "3f98cf56295ddd748a1b5ae53108ec72d73ce1c57d7ffd6f05ab7804"],
  ] as const)("%s", (role, keyHash) => {
    expect(PREPROD_DEMO_ADDRESSES[role]).toMatch(/^addr_test1/);
    expect(paymentKeyHash(PREPROD_DEMO_ADDRESSES[role])).toBe(keyHash);
  });
});

describe("the demo agreements", () => {
  it.each(AGREEMENT_KINDS)("%s: the hash is the sample invoice's", (kind) => {
    const { file, sha256 } = DEMO_AGREEMENTS[kind].invoice;
    const pdf = readFileSync(new URL(`../../deployments/demo/${file}`, import.meta.url));
    expect(createHash("sha256").update(pdf).digest("hex")).toBe(sha256);
  });

  it("main is the 1,000 ADA agreement, 800 and 200", () => {
    expect(DEMO_AGREEMENTS.main.shares).toEqual({ sponsor: 800_000_000n, community: 200_000_000n });
  });

  it("the first top-up covers every treasury's share of both agreements", () => {
    const issuer = PREPROD_DEMO_ADDRESSES.supplier;
    const params = demoCofiParams({ feeAddress: issuer, testToken: testTokenFor(issuer) });
    const owed = DEMO_ROLES.map((_, i) =>
      AGREEMENT_KINDS.reduce((sum, kind) => {
        const amounts = DEMO_ROLES.map((role) => DEMO_AGREEMENTS[kind].shares[role]);
        const total = amounts.reduce((a, b) => a + b);
        const fee = protocolFee(total, params.feeBps, params.currencies[0]!.feeMin);
        return sum + amounts[i]! + splitFee(fee, amounts)[i]!;
      }, 0n),
    );
    DEMO_ROLES.forEach((role, i) => {
      expect(TREASURY_TARGETS[role].lovelace).toBeGreaterThan(owed[i]! + 5_000_000n);
    });
  });
});

describe("the treasury record", () => {
  const record = treasuryRecordFor(deployment, {
    networkId: 0,
    refundTo: PREPROD_DEMO_ADDRESSES.sponsor,
    settingsTxHash: TX("cc"),
    sent: { txHash: TX("dd"), submittedAt: "2026-12-11T12:00:00.000Z" },
  });

  it("has what the web app reads: the wallet's identity and its Settings", () => {
    const { policyId, nftName } = walletIdentity(deployment, 0);
    expect(record).toMatchObject({
      policyId,
      nftName,
      settings: walletSettingsRef(deployment.settings, 0),
    });
  });

  it("re-derives the same Smart Wallet after a round trip through JSON", () => {
    const read = JSON.parse(JSON.stringify(record));
    expect(treasuryDeploymentOf(read)).toEqual(deployment);
    expect(walletIdentity(treasuryDeploymentOf(read), 0).address).toBe(record.address);
  });
});

describe("topUpAssets", () => {
  const target = { lovelace: 800n, testToken: 50n };

  it("asks for the difference only", () => {
    const held = [
      { unit: "lovelace", quantity: "300" },
      { unit: "tusd", quantity: "50" },
    ];
    expect(topUpAssets(held, target, "tusd")).toEqual([{ unit: "lovelace", quantity: "500" }]);
  });

  it("asks for everything from an empty treasury, and for nothing from a full one", () => {
    expect(topUpAssets([], target, "tusd")).toEqual([
      { unit: "lovelace", quantity: "800" },
      { unit: "tusd", quantity: "50" },
    ]);
    const full = [
      { unit: "lovelace", quantity: "900" },
      { unit: "tusd", quantity: "60" },
    ];
    expect(topUpAssets(full, target, "tusd")).toEqual([]);
  });
});

describe("parseDemoAction", () => {
  it.each([
    [[], undefined],
    [["fund"], { kind: "fund" }],
    [["main"], { kind: "main" }],
    [["refund", "10"], { kind: "refund", minutes: 10 }],
  ])("%j", (args, action) => {
    expect(parseDemoAction(args)).toEqual(action);
  });

  it.each([[["reset"]], [["fund", "10"]], [["refund", "10", "x"]]])("rejects %j", (args) => {
    expect(() => parseDemoAction(args)).toThrow(/Usage/);
  });

  it.each(["0", "-5", "1.5", "ten", "200000"])("rejects %s minutes", (minutes) => {
    expect(() => parseDemoAction(["refund", minutes])).toThrow(/whole number/);
  });
});

describe("runDemo", () => {
  const base = { version: 1, network: "preprod", networkId: 0 } as unknown as DemoRecord;
  const context = (lovelace: string) =>
    ({
      provider: {
        fetchAddressUTxOs: async () => [
          { output: { amount: [{ unit: "lovelace", quantity: lovelace }] } },
        ],
      },
      addresses: PREPROD_DEMO_ADDRESSES,
      deployerAddress: PREPROD_DEMO_ADDRESSES.supplier,
      write: () => {
        throw new Error("nothing should be written");
      },
    }) as unknown as DemoContext;

  it("refuses to start before the deploy", async () => {
    await expect(runDemo(context("0"), base)).rejects.toThrow(/not deployed yet/);
  });

  it("refuses to start when the deployer cannot pay for all of it", async () => {
    const deployed = { ...base, settings: {}, cofi: {}, testToken: {} } as unknown as DemoRecord;
    await expect(runDemo(context("3000000000"), deployed)).rejects.toThrow(
      /holds 3000 ADA; the demo setup needs about 3350 ADA/,
    );
  });

  // A pending step is finished before anything else, so these runs stop at the balance check.
  const H = TX("ee");
  const launching = { txHash: H, submittedAt: "2026-12-11T12:00:00.000Z", settings: deployment.settings };
  const pendingRun = (onChain: boolean) => {
    const writes: DemoRecord[] = [];
    const resubmit = vi.fn(async () => {});
    const ctx = {
      ...context("0"),
      provider: {
        fetchAddressUTxOs: async () => [{ output: { amount: [{ unit: "lovelace", quantity: "0" }] } }],
        fetchUTxOs: async (hash: string) => (onChain && hash === H ? [{ input: { txHash: H } }] : []),
      },
      wait: async () => {},
      resubmit,
      write: (r: DemoRecord) => writes.push(structuredClone(r)),
    } as unknown as DemoContext;
    const record = {
      ...base,
      settings: {},
      cofi: {},
      testToken: {},
      pending: {
        "sponsor settings": {
          txHash: H,
          cbor: "84a5cafe",
          savedAt: "2026-12-11T12:00:00.000Z",
          landsAt: [PREPROD_DEMO_ADDRESSES.supplier],
          patch: { demo: { supplier: PREPROD_DEMO_ADDRESSES.supplier, launching: { sponsor: launching } } },
        },
        cofi: { txHash: TX("ff"), cbor: "84a5dead", savedAt: "", patch: {} },
      },
    } as unknown as DemoRecord;
    return { ctx, record, writes, resubmit };
  };

  it("confirms a pending step that is on chain without sending anything", async () => {
    const { ctx, record, writes, resubmit } = pendingRun(true);
    await expect(runDemo(ctx, record)).rejects.toThrow(/holds 0 ADA/);
    expect(resubmit).not.toHaveBeenCalled();
    const last = writes.at(-1)!;
    expect(last.demo!.launching!.sponsor).toEqual(launching);
    // The deploy's own pending entry is left to the deploy.
    expect(Object.keys(last.pending!)).toEqual(["cofi"]);
  });

  it("sends a pending step that is not on chain again, with the same CBOR", async () => {
    const { ctx, record, writes, resubmit } = pendingRun(false);
    await expect(runDemo(ctx, record)).rejects.toThrow(/holds 0 ADA/);
    expect(resubmit.mock.calls).toEqual([["84a5cafe"]]);
    expect(writes.at(-1)!.demo!.launching!.sponsor).toEqual(launching);
  });
});
