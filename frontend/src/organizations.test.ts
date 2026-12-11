import type { UTxO } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import {
  decodeTreasuryRule,
  fetchTreasuryRule,
  isMember,
  type Organization,
  readOrganizations,
} from "./organizations";

const KEY_A = "a".repeat(56);
const KEY_B = "b".repeat(56);
const KEY_C = "c".repeat(56);

// Encoded with @contracts-library/meshjs 0.2.0 (settingsDatumToData), as the
// off-chain writes them: a 2-of-3 WalletConfig, and a ProtocolSettings.
const TWO_OF_THREE =
  `d8799fd8799f9f581c${KEY_A}581c${KEY_B}581c${KEY_C}ff02ff` + "d87a80d87a80ff";
const PROTOCOL_SETTINGS = "d8799fd8799fd87980ffd87a80d87a80ff";

const entry = {
  policyId: "1".repeat(56),
  nftName: "57414c4c4554",
  settings: { policyId: "2".repeat(56), tokenName: "53455454494e4753", address: "addr_test1wz" },
};
const SPONSOR: Organization = { role: "sponsor", ...entry };

describe("readOrganizations", () => {
  it("finds none without a deployment or before the treasuries exist", () => {
    expect(readOrganizations(null)).toEqual([]);
    expect(readOrganizations({ cofi: {} })).toEqual([]);
    expect(readOrganizations({ wallets: {} })).toEqual([]);
  });

  it("reads the ones there are", () => {
    expect(readOrganizations({ wallets: { sponsor: entry } })).toEqual([SPONSOR]);
    expect(readOrganizations({ wallets: { community: entry, sponsor: entry } }).map((o) => o.role)).toEqual([
      "sponsor",
      "community",
    ]);
  });

  it("names the field that is wrong", () => {
    const read = (change: object) => () =>
      readOrganizations({ wallets: { community: { ...entry, ...change } } });
    expect(read({ policyId: "xyz" })).toThrow(/wallets\.community\.policyId/);
    expect(read({ nftName: "" })).toThrow(/wallets\.community\.nftName/);
    expect(read({ settings: undefined })).toThrow(/wallets\.community\.settings\.policyId/);
    expect(read({ settings: { ...entry.settings, address: "nope" } })).toThrow(/settings\.address/);
  });
});

describe("decodeTreasuryRule", () => {
  it("reads the members and the threshold", () => {
    expect(decodeTreasuryRule(TWO_OF_THREE)).toEqual({ members: [KEY_A, KEY_B, KEY_C], threshold: 2 });
  });

  it("refuses the protocol's Settings", () => {
    expect(() => decodeTreasuryRule(PROTOCOL_SETTINGS)).toThrow(/no contiene un WalletConfig/);
  });
});

describe("fetchTreasuryRule", () => {
  const unit = SPONSOR.settings.policyId + SPONSOR.settings.tokenName;
  const utxo = (plutusData: string, ...units: string[]) =>
    ({
      input: { txHash: "0".repeat(64), outputIndex: 0 },
      output: {
        address: SPONSOR.settings.address,
        amount: ["lovelace", ...units].map((u) => ({ unit: u, quantity: "1" })),
        plutusData,
      },
    }) satisfies UTxO;
  const at = (...utxos: UTxO[]) => ({ fetchAddressUTxOs: async () => utxos });

  it("reads the UTxO holding the Settings NFT, whatever else is there", async () => {
    const impostor = utxo(`d8799fd8799f9f581c${"e".repeat(56)}ff01ffd87a80d87a80ff`);
    const rule = await fetchTreasuryRule(at(impostor, utxo(TWO_OF_THREE, unit)), SPONSOR);
    expect(rule?.threshold).toBe(2);
  });

  it("answers null when it is not there", async () => {
    expect(await fetchTreasuryRule(at(), SPONSOR)).toBeNull();
    expect(await fetchTreasuryRule(at(utxo(TWO_OF_THREE)), SPONSOR)).toBeNull();
  });
});

describe("isMember", () => {
  const rule = { members: [KEY_A, KEY_B], threshold: 2 };

  it("takes any of the wallet's keys", () => {
    expect(isMember(rule, [KEY_C, KEY_B])).toBe(true);
    expect(isMember(rule, [KEY_C])).toBe(false);
    expect(isMember(rule, [])).toBe(false);
  });
});
