import type { SettingsRef } from "./protocol/settings";
import type { SmartWalletDeployment } from "./protocol/wallets";
import { t } from "./i18n";

// What the agreement screens read from the deployment file (written by the
// off-chain `just deploy-preprod` and `just demo-preprod`): the protocol
// Settings that parameterise cofi, the reference script, the test stablecoin
// and the demo treasuries with their refund addresses. Pure: the app passes
// the parsed JSON, the tests a plain object. Membership and terms are always
// read from the chain, never from here.

/** A UTxO by its reference. */
export type OutRefRecord = { txHash: string; outputIndex: number };

/** The test stablecoin minted by the deploy (tUSD). */
export type TestToken = { name: string; policyId: string; assetName: string; decimals: number };

/** A treasury the create form offers in its selector. */
export type DemoTreasury = {
  /** "sponsor" or "community" for the demo's; a key of its own for one made in this browser. */
  role: string;
  /** The name the person gave it, for one made in this browser. */
  name?: string;
  policyId: string;
  nftName: string;
  /** Where the organization gets its share back on Refund, if the demo recorded it. */
  refundTo?: string;
  /** What re-derives its Smart Wallet, to reserve from it; absent if the record lacks it. */
  wallet?: SmartWalletDeployment;
};

export type CofiDeployment = {
  settings: SettingsRef;
  /** The UTxO holding cofi as a reference script, when the deploy made one. */
  referenceScript?: OutRefRecord;
  testToken?: TestToken;
  treasuries: DemoTreasury[];
  /** The demo's supplier address, offered as the form's default. */
  supplier?: string;
};

const HEX_28 = /^[0-9a-f]{56}$/;
const HEX_32 = /^[0-9a-f]{64}$/;
const ASSET_NAME = /^([0-9a-f]{2}){0,32}$/;
const ADDRESS = /^addr(_test)?1[0-9a-z]+$/;

type Json = Record<string, unknown>;
const obj = (value: unknown): Json | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : undefined;
const str = (value: unknown): string => (typeof value === "string" ? value : "");

function outRef(value: unknown): OutRefRecord | undefined {
  const o = obj(value);
  if (o === undefined || !HEX_32.test(str(o.txHash))) return undefined;
  const index = o.outputIndex;
  return typeof index === "number" && Number.isInteger(index) && index >= 0
    ? { txHash: str(o.txHash), outputIndex: index }
    : undefined;
}

const KEY_HASH = HEX_28;

/**
 * A treasury record's Smart Wallet parameters (off-chain `treasuryDeploymentOf`),
 * or undefined if any is missing or malformed: the treasury is then listed
 * but cannot be reserved from.
 */
function smartWalletOf(w: Json): SmartWalletDeployment | undefined {
  const settings = obj(w.settings);
  const seed = outRef(w.seedUtxo);
  const settingsSeed = outRef(settings?.seedUtxo);
  const applyDelay = settings?.applyDelay;
  if (
    seed === undefined ||
    settingsSeed === undefined ||
    !KEY_HASH.test(str(w.adminKeyHash)) ||
    !KEY_HASH.test(str(settings?.authKeyHash)) ||
    typeof applyDelay !== "number" ||
    !Number.isSafeInteger(applyDelay) ||
    applyDelay < 0
  ) {
    return undefined;
  }
  return {
    settings: { seedUtxo: settingsSeed, authKeyHash: str(settings!.authKeyHash), applyDelay },
    seedUtxo: seed,
    adminKeyHash: str(w.adminKeyHash),
    walletTokenName: str(w.nftName),
  };
}

/**
 * The agreement screens' part of the deployment, or null while there is no
 * deployment or its protocol Settings step has not run. Throws if a part the
 * screens need is there but malformed.
 */
export function readCofiDeployment(deployment: unknown): CofiDeployment | null {
  const record = obj(deployment);
  const settings = obj(record?.settings);
  if (record === undefined || settings === undefined) return null;
  const fail = (field: string): never => {
    throw new Error(t({
      es: `El despliegue tiene un error en ${field}.`,
      en: `The deployment has an error in ${field}.`,
      pt: `A implantação tem um erro em ${field}.`,
      fr: `Le déploiement contient une erreur dans ${field}.`,
      it: `Il deployment ha un errore in ${field}.`,
    }));
  };

  const ref: SettingsRef = {
    policyId: str(settings.policyId),
    tokenName: str(settings.tokenName),
    address: str(settings.address),
  };
  if (!HEX_28.test(ref.policyId)) fail("settings.policyId");
  if (!ASSET_NAME.test(ref.tokenName)) fail("settings.tokenName");
  if (!ADDRESS.test(ref.address)) fail("settings.address");

  const cofi = obj(record.cofi);
  let referenceScript: OutRefRecord | undefined;
  if (cofi?.referenceScript !== undefined) {
    referenceScript = outRef(cofi.referenceScript) ?? fail("cofi.referenceScript");
  }

  const token = obj(record.testToken);
  let testToken: TestToken | undefined;
  if (token !== undefined) {
    const decimals = token.decimals;
    if (!HEX_28.test(str(token.policyId))) fail("testToken.policyId");
    if (!ASSET_NAME.test(str(token.assetName))) fail("testToken.assetName");
    if (typeof decimals !== "number" || !Number.isInteger(decimals) || decimals < 0 || decimals > 18) {
      fail("testToken.decimals");
    }
    testToken = {
      name: str(token.name) || "tUSD",
      policyId: str(token.policyId),
      assetName: str(token.assetName),
      decimals: decimals as number,
    };
  }

  const wallets = obj(record.wallets) ?? {};
  const treasuries = Object.entries(wallets).map(([role, value]): DemoTreasury => {
    const w = obj(value) ?? fail(`wallets.${role}`);
    if (!HEX_28.test(str(w.policyId))) fail(`wallets.${role}.policyId`);
    if (!ASSET_NAME.test(str(w.nftName))) fail(`wallets.${role}.nftName`);
    const refundTo = str(w.refundTo);
    if (refundTo !== "" && !ADDRESS.test(refundTo)) fail(`wallets.${role}.refundTo`);
    const wallet = smartWalletOf(w);
    return {
      role,
      policyId: str(w.policyId),
      nftName: str(w.nftName),
      ...(refundTo === "" ? {} : { refundTo }),
      ...(wallet === undefined ? {} : { wallet }),
    };
  });

  const supplier = str(obj(record.demo)?.supplier);
  return {
    settings: ref,
    ...(referenceScript === undefined ? {} : { referenceScript }),
    ...(testToken === undefined ? {} : { testToken }),
    treasuries,
    ...(ADDRESS.test(supplier) ? { supplier } : {}),
  };
}
