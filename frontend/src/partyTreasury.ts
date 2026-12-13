import { type IFetcher, resolveScriptHash, type UTxO } from "@meshsdk/core";
import { SETTINGS_TOKEN_NAME, smartWalletScript, type WalletParams } from "@contracts-library/meshjs";

import type { TreasuryRule } from "./organizations";
import { addressToBech32, type Party } from "./protocol/agreements";
import { decodeWalletConfig } from "./protocol/wallets";

// A party's treasury, read from the chain knowing only what the agreement
// says of it: its script hash and its NFT (spec/cofi.md §9.1). A co-signer's
// browser has no record of a treasury another member made, so nothing here
// needs the deployment file or ./ownTreasuries.ts.
//
// The treasury's address follows from the script hash. Its M-of-N rule lives
// in a Settings instance that only the script names, as a parameter; the
// deposit carries the script. That copy comes from a link, so it is used only
// to read the parameters: the library's Smart Wallet is built again with them
// and must hash to the agreement's `wallet_policy`. No other script, and no
// other Settings instance, can pass that.

export type PartyTreasury = {
  /** Bech32. */
  address: string;
  /** The UTxO holding the treasury's NFT now. */
  walletUtxo: UTxO;
  /** The UTxO holding its rule now. */
  settingsUtxo: UTxO;
  rule: TreasuryRule;
  /** Who may close the treasury and take its funds, alone: a parameter of its script. */
  admin: Admin;
};

export type Admin = WalletParams["admin"];

/**
 * The end of an applied Smart Wallet script: its five parameters, each a byte
 * string of CBOR data (`WalletParams`, in order). The token names are not
 * read: one is the library's, the other the agreement's.
 */
const PARAMETERS = new RegExp(
  "d8799f5820([0-9a-f]{64})(0[0-9a-f]|1[0-7]|18..|19.{4}|1a.{8})ff00" + // seed UTxO
    "4c011e581c([0-9a-f]{56})00" + // Settings policy
    "4c01(?:[0-9a-f]{2}){4,80}" + // Settings token name, wallet token name
    "4c0122d8(79|7a)9f581c([0-9a-f]{56})ff0001$", // admin
);

/** A CBOR unsigned integer of at most 4 bytes. */
const smallUint = (hex: string): number => parseInt(hex.length === 2 ? hex : hex.slice(2), 16);

/**
 * What the script of the Smart Wallet `party` names says of it: the policy of
 * the Settings instance that holds its rule, and its admin. Undefined if none
 * of `scripts` is that Smart Wallet.
 */
export function smartWalletOf(
  party: Pick<Party, "walletPolicy" | "walletNft">,
  scripts: string[],
): { settingsPolicy: string; admin: Admin } | undefined {
  for (const script of scripts) {
    const found = PARAMETERS.exec(script);
    if (found === null) continue;
    const [, txHash, index, settingsPolicy, adminKind, adminHash] = found as unknown as [string, ...string[]];
    const params: WalletParams = {
      seedUtxo: { txHash: txHash!, outputIndex: smallUint(index!) },
      settingsPolicy: settingsPolicy!,
      settingsTokenName: SETTINGS_TOKEN_NAME,
      walletTokenName: party.walletNft,
      admin: { kind: adminKind === "79" ? "key" : "script", hash: adminHash! },
    };
    const { code, version } = smartWalletScript(params);
    if (resolveScriptHash(code, version) === party.walletPolicy) return { settingsPolicy: params.settingsPolicy, admin: params.admin };
  }
  return undefined;
}

const scriptBech32 = (hash: string, networkId: number) =>
  addressToBech32({ paymentCredential: { type: "script", hash }, stakeCredential: null }, networkId);

/** The one UTxO at a script's own address that holds its NFT, if there is one now. */
async function holderOf(
  fetcher: Pick<IFetcher, "fetchAddressUTxOs">,
  address: string,
  unit: string,
): Promise<UTxO | undefined> {
  const holders = (await fetcher.fetchAddressUTxOs(address, unit)).filter(
    (u) => u.output.address === address && u.output.amount.some((a) => a.unit === unit && a.quantity === "1"),
  );
  return holders.length === 1 ? holders[0] : undefined;
}

/**
 * The treasury as it is on the chain now; "unknown" when no script given is
 * the party's Smart Wallet, "gone" when its UTxO or its rule is not there.
 * `fetcher` must throw when a read fails (`checkedFetcher`).
 */
export async function fetchPartyTreasury(
  fetcher: Pick<IFetcher, "fetchAddressUTxOs">,
  party: Pick<Party, "walletPolicy" | "walletNft">,
  scripts: string[],
  networkId: number,
): Promise<PartyTreasury | "unknown" | "gone"> {
  const script = smartWalletOf(party, scripts);
  if (script === undefined) return "unknown";
  const { settingsPolicy, admin } = script;
  const address = scriptBech32(party.walletPolicy, networkId);
  const [walletUtxo, settingsUtxo] = await Promise.all([
    holderOf(fetcher, address, party.walletPolicy + party.walletNft),
    holderOf(fetcher, scriptBech32(settingsPolicy, networkId), settingsPolicy + SETTINGS_TOKEN_NAME),
  ]);
  if (walletUtxo === undefined || settingsUtxo?.output.plutusData === undefined) return "gone";
  return { address, walletUtxo, settingsUtxo, rule: decodeWalletConfig(settingsUtxo.output.plutusData), admin };
}
