import {
  ForgeScript,
  pubKeyAddress,
  resolveScriptHash,
  scriptAddress,
  serializeAddressObj,
  serializeData,
} from "@meshsdk/core";
import { settingsDatumToData } from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";

import { ADA, cofiParamsToData, decodeCofiSettings, validateCofiParams } from "./cofi.js";
import {
  assertMintRecipients,
  demoCofiParams,
  formatTokenAmount,
  mintTestToken,
  parseTokenAmount,
  testTokenFor,
  TUSD_DECIMALS,
  TUSD_NAME,
  TUSD_NAME_HEX,
} from "./test-token.js";

// Offline: policy derivation, amount conversion, recipient checks and the demo
// terms are pure.
// The mint itself runs on the devnet (test-token.integration.test.ts).
const keyAddr = (byte: string) => serializeAddressObj(pubKeyAddress(byte.repeat(28)), 0);
const ISSUER = keyAddr("ab");
const SCRIPT = serializeAddressObj(scriptAddress("ef".repeat(28)), 0);

describe("testTokenFor", () => {
  it("derives tUSD under the issuer's single-signature policy", () => {
    const token = testTokenFor(ISSUER);
    expect(Buffer.from(TUSD_NAME_HEX, "hex").toString("utf8")).toBe(TUSD_NAME);
    expect(token.assetName).toBe(TUSD_NAME_HEX);
    expect(token.decimals).toBe(TUSD_DECIMALS);
    expect(token.policyId).toMatch(/^[0-9a-f]{56}$/);
    expect(token.policyId).toBe(resolveScriptHash(ForgeScript.withOneSignature(ISSUER)));
    expect(token.unit).toBe(token.policyId + TUSD_NAME_HEX);
    expect(token.currency).toEqual({ policy: token.policyId, name: TUSD_NAME_HEX });
  });

  it("depends only on the payment key: stable per issuer, distinct across issuers", () => {
    const staked = serializeAddressObj(pubKeyAddress("ab".repeat(28), "cd".repeat(28)), 0);
    expect(testTokenFor(ISSUER).policyId).toBe(testTokenFor(ISSUER).policyId);
    expect(testTokenFor(staked).policyId).toBe(testTokenFor(ISSUER).policyId);
    expect(testTokenFor(keyAddr("ac")).policyId).not.toBe(testTokenFor(ISSUER).policyId);
  });

  it("rejects an issuer without a payment key", () => {
    expect(() => testTokenFor(SCRIPT)).toThrow(/no payment key/);
  });
});

describe("token amounts", () => {
  it.each([
    ["0", 0n],
    ["1", 1_000_000n],
    ["2.5", 2_500_000n],
    ["0.000001", 1n],
    ["1000.000000", 1_000_000_000n],
    // Beyond 2^53 smallest units, where a Number would lose precision.
    ["9007199254.740993", 9_007_199_254_740_993n],
  ])("parses %s", (text, units) => {
    expect(parseTokenAmount(text)).toBe(units);
  });

  it.each(["", "-1", "+1", "1e6", "1.", ".5", "1,5", "abc", "0.0000001", "NaN"])(
    "rejects %j",
    (text) => {
      expect(() => parseTokenAmount(text)).toThrow();
    },
  );

  it.each([
    [0n, "0"],
    [1n, "0.000001"],
    [1_000_000n, "1"],
    [2_500_000n, "2.5"],
    [9_007_199_254_740_993n, "9007199254.740993"],
    [-2_500_000n, "-2.5"],
  ])("formats %s as %s", (units, text) => {
    expect(formatTokenAmount(units)).toBe(text);
  });

  it("round-trips with other decimal counts", () => {
    expect(parseTokenAmount("1.23", 2)).toBe(123n);
    expect(formatTokenAmount(123n, 2)).toBe("1.23");
    expect(formatTokenAmount(7n, 0)).toBe("7");
    expect(() => parseTokenAmount("1.5", 0)).toThrow(/more than 0 decimals/);
  });
});

describe("assertMintRecipients", () => {
  it("accepts key addresses sharing at most the minted quantity", () => {
    expect(() =>
      assertMintRecipients(10n, [
        { address: keyAddr("01"), quantity: 4n },
        { address: keyAddr("02"), quantity: 6n },
      ]),
    ).not.toThrow();
    expect(() => assertMintRecipients(10n, [])).not.toThrow();
  });

  it("rejects a script address and points to OrgWallet.fund", () => {
    expect(() => assertMintRecipients(10n, [{ address: SCRIPT, quantity: 1n }])).toThrow(
      /script address.*OrgWallet\.fund/,
    );
  });

  it("rejects non-positive quantities, over-allocation and bad addresses", () => {
    expect(() => assertMintRecipients(0n, [])).toThrow(/must be positive/);
    expect(() => assertMintRecipients(-5n, [])).toThrow(/must be positive/);
    expect(() => assertMintRecipients(10n, [{ address: keyAddr("01"), quantity: 0n }])).toThrow(
      /must be positive/,
    );
    expect(() =>
      assertMintRecipients(10n, [
        { address: keyAddr("01"), quantity: 6n },
        { address: keyAddr("02"), quantity: 5n },
      ]),
    ).toThrow(/more than the 10 minted/);
    expect(() => assertMintRecipients(10n, [{ address: "not-an-address", quantity: 1n }])).toThrow(
      /Not a Cardano address/,
    );
  });

  it("is checked before mintTestToken touches the chain", async () => {
    // A provider or wallet call would throw something else.
    const unreachable = new Proxy({}, { get: () => { throw new Error("chain access"); } });
    await expect(
      mintTestToken({
        provider: unreachable as never,
        wallet: unreachable as never,
        network: "preview",
        quantity: 1n,
        recipients: [{ address: SCRIPT, quantity: 1n }],
      }),
    ).rejects.toThrow(/OrgWallet\.fund/);
  });
});

describe("demoCofiParams", () => {
  const FEE = serializeAddressObj(pubKeyAddress("fe".repeat(28), "5e".repeat(28)), 0);
  const TUSD = testTokenFor(ISSUER);

  it("holds the demo terms of spec §9.6, with ADA and tUSD", () => {
    const params = demoCofiParams({ feeAddress: FEE, testToken: TUSD });
    expect(params).toEqual({
      feeBps: 25,
      feeAddress: {
        paymentCredential: { type: "key", hash: "fe".repeat(28) },
        stakeCredential: { type: "inline", credential: { type: "key", hash: "5e".repeat(28) } },
      },
      maxDuration: 7_776_000_000,
      currencies: [
        { currency: { policy: "", name: "" }, feeMin: 2_000_000n },
        { currency: { policy: TUSD.policyId, name: TUSD_NAME_HEX }, feeMin: 1_000_000n },
      ],
    });
    expect(() => validateCofiParams(params)).not.toThrow();
  });

  it("accepts only ADA without a test token", () => {
    const params = demoCofiParams({ feeAddress: FEE });
    expect(params.currencies).toEqual([{ currency: ADA, feeMin: 2_000_000n }]);
    expect(() => validateCofiParams(params)).not.toThrow();
  });

  it("round-trips through the Settings datum", () => {
    const params = demoCofiParams({ feeAddress: FEE, testToken: TUSD });
    const cbor = serializeData(
      settingsDatumToData({ current: cofiParamsToData(params), next: null, nextApply: null }),
      "Mesh",
    );
    expect(decodeCofiSettings(cbor)).toEqual(params);
  });

  it("rejects a fee address that is not an address", () => {
    expect(() => demoCofiParams({ feeAddress: "not-an-address" })).toThrow();
  });
});
