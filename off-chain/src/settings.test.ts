import type { IFetcher, UTxO } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import {
  findSettingsUtxo,
  type SettingsDeployment,
  settingsRefFor,
} from "./settings.js";

// Offline: Settings script derivation is pure, and the UTxO lookup runs
// against a fake fetcher.
const DEPLOYMENT: SettingsDeployment = {
  seedUtxo: {
    txHash: "0000000000000000000000000000000000000000000000000000000000000000",
    outputIndex: 0,
  },
  authKeyHash: "00000000000000000000000000000000000000000000000000000000",
  applyDelay: 0,
};

/** A UTxO at `address` holding the settings NFT, with or without a datum. */
function utxoAt(address: string, unit: string, outputIndex: number, plutusData?: string): UTxO {
  return {
    input: { txHash: "1".repeat(64), outputIndex },
    output: {
      address,
      amount: [
        { unit: "lovelace", quantity: "2000000" },
        { unit, quantity: "1" },
      ],
      ...(plutusData === undefined ? {} : { plutusData }),
    },
  };
}

/** A fetcher that serves `utxos` and records each address query. */
function fakeFetcher(utxos: UTxO[]) {
  const calls: [string, string | undefined][] = [];
  const fetcher = {
    fetchAddressUTxOs: async (address: string, unit?: string) => {
      calls.push([address, unit]);
      return utxos;
    },
  } as unknown as IFetcher;
  return { fetcher, calls };
}

describe("Settings off-chain", () => {
  it("derives the settings NFT and address from a deployment", () => {
    const ref = settingsRefFor(DEPLOYMENT, 0);
    expect(ref.policyId).toMatch(/^[0-9a-f]{56}$/);
    expect(ref.tokenName).toBe("73657474696e6773"); // "settings"
    expect(ref.address.startsWith("addr_test")).toBe(true);
  });

  it("binds the instance to its seed UTxO", () => {
    const other = { ...DEPLOYMENT, seedUtxo: { ...DEPLOYMENT.seedUtxo, outputIndex: 1 } };
    expect(settingsRefFor(other, 0).policyId).not.toBe(
      settingsRefFor(DEPLOYMENT, 0).policyId,
    );
  });
});

describe("findSettingsUtxo", () => {
  const ref = settingsRefFor(DEPLOYMENT, 0);
  const unit = ref.policyId + ref.tokenName;

  it("returns the UTxO with a datum and skips one without, querying the NFT's address and unit", async () => {
    const bare = utxoAt(ref.address, unit, 0);
    const withDatum = utxoAt(ref.address, unit, 1, "d87980");
    const { fetcher, calls } = fakeFetcher([bare, withDatum]);

    expect(await findSettingsUtxo(fetcher, ref)).toBe(withDatum);
    expect(calls).toEqual([[ref.address, unit]]);
  });

  it.each<[string, UTxO[]]>([
    ["no UTxO carries a datum", [utxoAt(ref.address, unit, 0), utxoAt(ref.address, unit, 1)]],
    ["the address holds no UTxO", []],
  ])("returns undefined when %s", async (_, utxos) => {
    const { fetcher } = fakeFetcher(utxos);
    expect(await findSettingsUtxo(fetcher, ref)).toBeUndefined();
  });
});
