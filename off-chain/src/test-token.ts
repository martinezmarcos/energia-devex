import {
  type BuiltTx,
  deserializeAddress,
  ForgeScript,
  mint,
  output,
  resolveScriptHash,
  TxBuilder,
} from "@meshsdk/core";

import { ADA, type CofiParams } from "./cofi.js";
import { type Currency, plutusAddressFromBech32 } from "./plutus-data.js";
import type { SettingsInput } from "./settings.js";

// tUSD, the test stablecoin of the demo (spec/cofi.md §9.6), and the demo
// protocol terms that accept it. It has no value.
// Its policy is the native script `sig(issuer payment key)`: only that key can
// mint or burn, there is no supply cap, and the policy ID depends only on the
// key, so it is known before anything is minted. Decimals are an off-chain
// convention: the chain only sees integer quantities of the smallest unit.
//
// Like ./settings.ts, this module has no Node-only dependencies.

/** The asset name, as text. */
export const TUSD_NAME = "tUSD";
/** The asset name, as hex. */
export const TUSD_NAME_HEX = "74555344";
/** `1 tUSD = 10^6` smallest units (off-chain convention only). */
export const TUSD_DECIMALS = 6;

/** A test token under a single-signature native policy. */
export type TestToken = {
  /** The native script, as CBOR hex. */
  script: string;
  policyId: string;
  /** Asset name (hex). */
  assetName: string;
  /** policyId + assetName, the unit Mesh uses in `Asset[]`. */
  unit: string;
  decimals: number;
  /** As it sits in an agreement datum or the Settings allowlist. */
  currency: Currency;
};

/** The tUSD that `issuerAddress`'s payment key mints. Pure. */
export function testTokenFor(issuerAddress: string): TestToken {
  const { pubKeyHash } = deserializeAddress(issuerAddress);
  if (!pubKeyHash) throw new Error("The issuer address has no payment key");
  const script = ForgeScript.withOneSignature(issuerAddress);
  const policyId = resolveScriptHash(script);
  return {
    script,
    policyId,
    assetName: TUSD_NAME_HEX,
    unit: policyId + TUSD_NAME_HEX,
    decimals: TUSD_DECIMALS,
    currency: { policy: policyId, name: TUSD_NAME_HEX },
  };
}

/**
 * A decimal amount ("1000", "2.5") in smallest units. Exact: no floating
 * point. Rejects negatives, signs, exponents and more fractional digits than
 * `decimals`.
 */
export function parseTokenAmount(text: string, decimals = TUSD_DECIMALS): bigint {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(text.trim());
  if (match === null) throw new Error(`Not a token amount: "${text}"`);
  const [, whole, fraction = ""] = match;
  if (fraction.length > decimals) {
    throw new Error(`"${text}" has more than ${decimals} decimals`);
  }
  return BigInt(whole! + fraction.padEnd(decimals, "0"));
}

/** Smallest units as a decimal amount, without trailing zeros: 2_500_000n → "2.5". */
export function formatTokenAmount(quantity: bigint, decimals = TUSD_DECIMALS): string {
  const sign = quantity < 0n ? "-" : "";
  const digits = (quantity < 0n ? -quantity : quantity).toString().padStart(decimals + 1, "0");
  const whole = digits.slice(0, digits.length - decimals);
  const fraction = digits.slice(digits.length - decimals).replace(/0+$/, "");
  return sign + whole + (fraction === "" ? "" : `.${fraction}`);
}

/** Where part of a mint goes. */
export type MintRecipient = { address: string; quantity: bigint };

/**
 * Reject a mint that is not positive, a recipient quantity that is not
 * positive, recipients asking for more than the mint, and script addresses:
 * a plain output at a Smart Wallet address, without its NFT, can never be
 * spent. Fund a Smart Wallet with `OrgWallet.fund` instead.
 */
export function assertMintRecipients(quantity: bigint, recipients: MintRecipient[]): void {
  if (quantity <= 0n) throw new Error(`Mint quantity must be positive, got ${quantity}`);
  let total = 0n;
  for (const { address, quantity: q } of recipients) {
    if (q <= 0n) throw new Error(`Recipient quantity must be positive, got ${q} for ${address}`);
    let paymentKey: string;
    try {
      paymentKey = deserializeAddress(address).pubKeyHash;
    } catch {
      throw new Error(`Not a Cardano address: ${address}`);
    }
    if (!paymentKey) {
      throw new Error(
        `${address} is a script address. Fund a Smart Wallet with OrgWallet.fund, ` +
          "not with a plain output.",
      );
    }
    total += q;
  }
  if (total > quantity) {
    throw new Error(`Recipients get ${total}, more than the ${quantity} minted`);
  }
}

/**
 * Build the transaction that mints `quantity` tUSD under the wallet's own
 * policy, pays each recipient its share and leaves the rest in the wallet's
 * change. The wallet pays and holds the only key that can sign the mint.
 * Returns the built, UNSIGNED transaction and the token.
 */
export async function mintTestToken(
  input: SettingsInput & { quantity: bigint; recipients?: MintRecipient[] },
): Promise<{ built: BuiltTx; token: TestToken }> {
  const recipients = input.recipients ?? [];
  assertMintRecipients(input.quantity, recipients);
  const builder = new TxBuilder({ network: input.network, provider: input.provider });
  const { changeAddress } = await builder.readPayer(input.wallet);
  const token = testTokenFor(changeAddress);
  const built = await builder.build(
    [
      mint.native({ script: token.script, assets: { [token.assetName]: input.quantity } }),
      ...recipients.map(({ address, quantity }) =>
        output({ address, value: { [token.unit]: quantity } }),
      ),
    ],
    { payer: input.wallet },
  );
  return { built, token };
}

/** 90 days in ms: the demo's `max_duration`. */
const DEMO_MAX_DURATION = 7_776_000_000;

/**
 * The demo protocol terms (spec §9.6), for `launchCofiSettings`: 0.25%, 90
 * days, a minimum fee of 2 ADA and, with `testToken`, of 1 tUSD. The fee is
 * paid to `feeAddress` (bech32).
 */
export function demoCofiParams(input: { feeAddress: string; testToken?: TestToken }): CofiParams {
  return {
    feeBps: 25,
    feeAddress: plutusAddressFromBech32(input.feeAddress),
    maxDuration: DEMO_MAX_DURATION,
    currencies: [
      { currency: ADA, feeMin: 2_000_000n },
      ...(input.testToken ? [{ currency: input.testToken.currency, feeMin: 1_000_000n }] : []),
    ],
  };
}
