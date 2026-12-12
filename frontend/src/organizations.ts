import { deserializeDatum, type IFetcher } from "@meshsdk/core";
import { t } from "./i18n";

// The organizations of the demo and who may sign for them. Each one pays from
// its treasury, a ContractsLibrary Smart Wallet whose M-of-N rule
// (`WalletConfig { members, threshold }`) lives in the treasury's own Settings
// UTxO (spec/cofi.md §3). The deployment file names the treasuries; who is a
// member is always read from the chain.

/** What a person comes to do. Only the first two have a treasury to reserve from. */
export type Role = "sponsor" | "community" | "supplier";
export type OrganizationRole = Exclude<Role, "supplier">;

export const ORGANIZATION_ROLES: readonly OrganizationRole[] = ["sponsor", "community"];

export type Organization = {
  /** The demo's "sponsor" or "community", or the key of a treasury made in this browser. */
  role: string;
  /** The treasury as an agreement names it: `wallet_policy` and `wallet_nft`. */
  policyId: string;
  nftName: string;
  /** The treasury's Settings instance, which holds its WalletConfig. */
  settings: { policyId: string; tokenName: string; address: string };
};

const POLICY_ID = /^[0-9a-f]{56}$/;
const ASSET_NAME = /^([0-9a-f]{2}){1,32}$/;

/**
 * The organizations in the deployment file, under `wallets`:
 *
 *   "wallets": {
 *     "sponsor":   { "policyId", "nftName", "settings": { "policyId", "tokenName", "address" } },
 *     "community": { … }
 *   }
 *
 * Without a deployment, or before its treasuries exist, there are none. Throws
 * if an entry is there but malformed.
 */
export function readOrganizations(deployment: unknown): Organization[] {
  const wallets = (deployment as { wallets?: Record<string, unknown> } | null)?.wallets;
  return ORGANIZATION_ROLES.flatMap((role) => {
    const entry = wallets?.[role] as Partial<Organization> | undefined;
    if (entry === undefined) return [];
    const { policyId = "", nftName = "", settings } = entry;
    const field = (ok: boolean, name: string) => {
      if (!ok) throw new Error(t({
        es: `El despliegue tiene un error en wallets.${role}.${name}.`,
        en: `The deployment has an error in wallets.${role}.${name}.`,
        pt: `A implantação tem um erro em wallets.${role}.${name}.`,
        fr: `Le déploiement contient une erreur dans wallets.${role}.${name}.`,
        it: `Il deployment ha un errore in wallets.${role}.${name}.`,
      }));
    };
    field(POLICY_ID.test(policyId), "policyId");
    field(ASSET_NAME.test(nftName), "nftName");
    field(POLICY_ID.test(settings?.policyId ?? ""), "settings.policyId");
    field(ASSET_NAME.test(settings?.tokenName ?? ""), "settings.tokenName");
    field(/^addr(_test)?1/.test(settings?.address ?? ""), "settings.address");
    return [{ role, policyId, nftName, settings: settings! }];
  });
}

/** A treasury's rule: how many of which keys must sign. */
export type TreasuryRule = { members: string[]; threshold: number };

type PlutusJson = { fields?: PlutusJson[]; list?: PlutusJson[]; bytes?: string; int?: number | bigint };

/** Decode the WalletConfig held as `current` in a Settings datum (CBOR hex). */
export function decodeTreasuryRule(datumCbor: string): TreasuryRule {
  const [members, threshold] = deserializeDatum<PlutusJson>(datumCbor).fields?.[0]?.fields ?? [];
  const keys = members?.list?.map((m) => m.bytes);
  if (keys === undefined || keys.some((k) => k === undefined) || threshold?.int === undefined) {
    throw new Error(t({
      es: "El Settings de la tesorería no contiene un WalletConfig",
      en: "The treasury's Settings holds no WalletConfig",
      pt: "O Settings da tesouraria não contém um WalletConfig",
      fr: "Le Settings de la trésorerie ne contient pas de WalletConfig",
      it: "Il Settings della tesoreria non contiene un WalletConfig",
    }));
  }
  return { members: keys as string[], threshold: Number(threshold.int) };
}

/**
 * Read a treasury's rule from the chain, or null if its Settings UTxO is not
 * there. Mesh's providers also answer an empty list when the request fails, so
 * null may mean either.
 */
export async function fetchTreasuryRule(
  fetcher: Pick<IFetcher, "fetchAddressUTxOs">,
  { settings }: Organization,
): Promise<TreasuryRule | null> {
  const unit = settings.policyId + settings.tokenName;
  const utxos = await fetcher.fetchAddressUTxOs(settings.address, unit);
  // Anyone can send a UTxO to the address; only the real one holds the NFT.
  const datum = utxos.find((u) => u.output.amount.some((a) => a.unit === unit))?.output.plutusData;
  return datum ? decodeTreasuryRule(datum) : null;
}

/** Whether a wallet holding these payment keys can sign for the treasury. */
export function isMember(rule: TreasuryRule, keyHashes: string[]): boolean {
  return rule.members.some((member) => keyHashes.includes(member));
}
