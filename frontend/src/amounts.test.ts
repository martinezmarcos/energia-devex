import { describe, expect, it } from "vitest";

import { ADA_INFO, currencyInfo, formatAmount, parseAmount } from "./amounts";

const TUSD = { name: "tUSD", policyId: "3".repeat(56), assetName: "74555344", decimals: 6 };

describe("parseAmount", () => {
  it("reads whole numbers and decimals with a point or a comma", () => {
    expect(parseAmount("1000", 6)).toBe(1_000_000_000n);
    expect(parseAmount(" 2,5 ", 6)).toBe(2_500_000n);
    expect(parseAmount("2.000001", 6)).toBe(2_000_001n);
    expect(parseAmount("7,", 6)).toBe(7_000_000n);
    expect(parseAmount("0", 0)).toBe(0n);
  });

  it("refuses anything else", () => {
    for (const text of ["", "1.000,50", "-1", "1e3", "abc", "1,2345678", ",5"]) {
      expect(parseAmount(text, 6), text).toBeNull();
    }
    expect(parseAmount("1,5", 0)).toBeNull();
  });
});

describe("formatAmount", () => {
  it("shows the exact amount, grouped, with the decimals it has", () => {
    expect(formatAmount(1_234_500_000n, ADA_INFO)).toBe("1.234,5 ADA");
    expect(formatAmount(2_000_000n, ADA_INFO)).toBe("2 ADA");
    expect(formatAmount(1n, ADA_INFO)).toBe("0,000001 ADA");
    expect(formatAmount(-500_000n, ADA_INFO)).toBe("-0,5 ADA");
    expect(formatAmount(42n, { label: "X", decimals: 0 })).toBe("42 X");
  });
});

describe("currencyInfo", () => {
  it("knows ADA, the deploy's test token, and names other tokens", () => {
    expect(currencyInfo({ policy: "", name: "" })).toBe(ADA_INFO);
    expect(currencyInfo({ policy: TUSD.policyId, name: TUSD.assetName }, TUSD)).toMatchObject({
      label: "tUSD",
      decimals: 6,
    });
    expect(currencyInfo({ policy: "4".repeat(56), name: "434f494e" })).toMatchObject({ label: "COIN", decimals: 0 });
    expect(currencyInfo({ policy: "4".repeat(56), name: "00ff" }).label).toBe("44444444…");
  });
});
