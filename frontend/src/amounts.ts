import type { TestToken } from "./deployment";
import type { Currency } from "./protocol/plutus-data";
import { decimalSeparator, numberFormat } from "./i18n";

// Amounts as people type and read them, and as the chain holds them: a whole
// number of the currency's smallest unit (lovelace for ADA).

/** How the app names a currency and where its decimal point goes. */
export type CurrencyInfo = { currency: Currency; label: string; decimals: number };

export const ADA_INFO: CurrencyInfo = { currency: { policy: "", name: "" }, label: "ADA", decimals: 6 };

const hexToText = (hex: string): string | null => {
  const bytes = hex.match(/../g)?.map((b) => parseInt(b, 16)) ?? [];
  const text = String.fromCharCode(...bytes);
  return /^[\x20-\x7e]+$/.test(text) ? text : null;
};

/**
 * What the app knows of a currency: ADA, the deploy's test token, or any other
 * token by its asset name (shown as text when it is readable), with no decimals.
 */
export function currencyInfo(currency: Currency, testToken?: TestToken): CurrencyInfo {
  if (currency.policy === "") return ADA_INFO;
  if (testToken !== undefined && currency.policy === testToken.policyId && currency.name === testToken.assetName) {
    return { currency, label: testToken.name, decimals: testToken.decimals };
  }
  const label = hexToText(currency.name) ?? `${currency.policy.slice(0, 8)}…`;
  return { currency, label, decimals: 0 };
}

/**
 * A typed amount in the smallest unit, or null if it is not one: digits with
 * at most `decimals` of them after a point or a comma. Spaces and the
 * thousands dots of "1.000,50" are not accepted: the comma is the decimal mark.
 */
export function parseAmount(text: string, decimals: number): bigint | null {
  const match = /^(\d+)(?:[.,](\d*))?$/.exec(text.trim());
  if (match === null) return null;
  const [, whole, fraction = ""] = match;
  if (fraction.length > decimals) return null;
  return BigInt(whole! + fraction.padEnd(decimals, "0"));
}


/** A quantity in the smallest unit as the app shows it: "1.234,5 ADA". Exact, never rounded. */
export function formatAmount(quantity: bigint, info: Pick<CurrencyInfo, "label" | "decimals">): string {
  const negative = quantity < 0n;
  const abs = negative ? -quantity : quantity;
  const scale = 10n ** BigInt(info.decimals);
  const whole = numberFormat({ useGrouping: true }).format(abs / scale);
  const fraction = info.decimals === 0 ? "" : (abs % scale).toString().padStart(info.decimals, "0").replace(/0+$/, "");
  const point = decimalSeparator();
  return `${negative ? "-" : ""}${whole}${fraction === "" ? "" : `${point}${fraction}`} ${info.label}`;
}
