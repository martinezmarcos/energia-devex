import { describe, expect, it } from "vitest";

import { readCofiDeployment } from "./deployment";

const ADDR = "addr_test1wz8cnapyyhrcn6xd3fu9mmz5gs3m4jfsm9xh4tqhd2u5nkqkq2p6l";
const REFUND = "addr_test1vq8cnapyyhrcn6xd3fu9mmz5gs3m4jfsm9xh4tqhd2u5nkqxyz00";
const TX = "f".repeat(64);

const settings = { policyId: "1".repeat(56), tokenName: "", address: ADDR, params: {} };
const treasury = { policyId: "2".repeat(56), nftName: "57414c4c4554", refundTo: REFUND, settings: {} };

describe("readCofiDeployment", () => {
  it("has nothing to read before the protocol Settings are deployed", () => {
    expect(readCofiDeployment(null)).toBeNull();
    expect(readCofiDeployment({ version: 1, network: "preprod" })).toBeNull();
  });

  it("reads what the agreement screens need", () => {
    const read = readCofiDeployment({
      settings,
      cofi: { scriptHash: "3".repeat(56), referenceScript: { txHash: TX, outputIndex: 0, address: ADDR } },
      testToken: { name: "tUSD", policyId: "4".repeat(56), assetName: "74555344", decimals: 6 },
      wallets: { sponsor: treasury, community: { ...treasury, policyId: "5".repeat(56), refundTo: undefined } },
      demo: { supplier: REFUND },
    });
    expect(read).toEqual({
      settings: { policyId: "1".repeat(56), tokenName: "", address: ADDR },
      referenceScript: { txHash: TX, outputIndex: 0 },
      testToken: { name: "tUSD", policyId: "4".repeat(56), assetName: "74555344", decimals: 6 },
      treasuries: [
        { role: "sponsor", policyId: "2".repeat(56), nftName: "57414c4c4554", refundTo: REFUND },
        { role: "community", policyId: "5".repeat(56), nftName: "57414c4c4554" },
      ],
      supplier: REFUND,
    });
  });

  it("reads what re-derives a treasury's Smart Wallet, when the record has it", () => {
    const full = {
      ...treasury,
      seedUtxo: { txHash: TX, outputIndex: 2 },
      adminKeyHash: "6".repeat(56),
      settings: { seedUtxo: { txHash: TX, outputIndex: 0 }, authKeyHash: "7".repeat(56), applyDelay: 0, policyId: "8".repeat(56) },
    };
    const [read] = readCofiDeployment({ settings, wallets: { sponsor: full } })!.treasuries;
    expect(read?.wallet).toEqual({
      settings: { seedUtxo: { txHash: TX, outputIndex: 0 }, authKeyHash: "7".repeat(56), applyDelay: 0 },
      seedUtxo: { txHash: TX, outputIndex: 2 },
      adminKeyHash: "6".repeat(56),
      walletTokenName: "57414c4c4554",
    });
    const [partial] = readCofiDeployment({ settings, wallets: { sponsor: { ...full, adminKeyHash: "" } } })!.treasuries;
    expect(partial?.wallet).toBeUndefined();
  });

  it("works with the Settings alone", () => {
    expect(readCofiDeployment({ settings })).toEqual({
      settings: { policyId: "1".repeat(56), tokenName: "", address: ADDR },
      treasuries: [],
    });
  });

  it("names the field that is malformed", () => {
    expect(() => readCofiDeployment({ settings: { ...settings, policyId: "xy" } })).toThrow(/settings\.policyId/);
    expect(() => readCofiDeployment({ settings, cofi: { referenceScript: { txHash: TX } } })).toThrow(
      /cofi\.referenceScript/,
    );
    expect(() =>
      readCofiDeployment({ settings, testToken: { policyId: "4".repeat(56), assetName: "", decimals: -1 } }),
    ).toThrow(/testToken\.decimals/);
    expect(() => readCofiDeployment({ settings, wallets: { sponsor: { ...treasury, nftName: "z" } } })).toThrow(
      /wallets\.sponsor\.nftName/,
    );
  });
});
