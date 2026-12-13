import {
  type Asset,
  type BuiltTx,
  type Data,
  deserializeDatum,
  minCoin,
  networkConfig,
  output,
  type PlutusScript,
  resolveScriptHash,
  serializeData,
  toMeshUtxo,
  TxBuilder,
  type UTxO,
} from "@meshsdk/core";
import { CborReader, HexBlob, PlutusData, PlutusDataKind, type PlutusList, Serialization } from "@meshsdk/core-cst";
import {
  launchParts,
  SETTINGS_TOKEN_NAME,
  settingsDatumToData,
  settingsScript,
  settingsScriptAddress,
  smartWalletScript,
  smartWalletScriptAddress,
  type WalletConfig,
  walletConfigToData,
  type WalletDatum,
  walletDatumToData,
  walletDepositParts,
  walletMintParts,
  type WalletParams,
} from "@contracts-library/meshjs";

import {
  constrIndex,
  findSettingsUtxo,
  paymentKeyHash,
  type SettingsDeployment,
  type SettingsInput,
  settingsParams,
  type SettingsRef,
} from "./settings.js";

// Organization wallets for cofi agreements, driven through
// @contracts-library/meshjs (beta). Each organization that is a party to an
// agreement pays from its own ContractsLibrary Smart Wallet: a script address
// holding a unique wallet NFT, whose M-of-N rule (`WalletConfig { members,
// threshold }`) lives in the wallet's own Settings instance. That instance uses
// the untyped `settings` variant: `WalletConfig` has two fields, and the typed
// variant only accepts values shaped `Constr(0, [_])`.
//
// Creating a wallet takes two transactions. `launchWalletSettings` mints the
// Settings NFT and locks the `WalletConfig`; `mintSmartWallet` then mints the
// wallet NFT. The wallet script is parameterised by the Settings policy, so the
// Settings instance must be on chain before the wallet can ever spend; the mint
// refuses to build until it is.
//
// Like ./settings.ts, this module has no Node-only dependencies.

/** Hex of "WALLET": the default asset name of a wallet's identifying NFT. */
export const DEFAULT_WALLET_TOKEN_NAME = "57414c4c4554";

/** Everything needed to re-derive an organization's Smart Wallet. Public chain data only. */
export type SmartWalletDeployment = {
  /** The wallet's own Settings instance (untyped variant), holding its WalletConfig. */
  settings: SettingsDeployment;
  /** One-shot seed spent by the mint. */
  seedUtxo: { txHash: string; outputIndex: number };
  /** Payment key hash of the admin (mint, UpdatePermissions, Close). */
  adminKeyHash: string;
  /** Hex asset name of the wallet NFT. */
  walletTokenName: string;
};

/** How a cofi agreement names a party's wallet. */
export type WalletIdentity = {
  /** `Party.wallet_policy`: the wallet script hash, which is also the NFT policy. */
  policyId: string;
  /** `Party.wallet_nft`: hex asset name of the wallet NFT. */
  nftName: string;
  /**
   * Bech32 script address, for off-chain lookups only. NEVER use it as
   * `Party.refund_to`: an output without the wallet NFT at this address can
   * never be spent (Smart Wallet spec §5, Spend/Deposit rows).
   */
  address: string;
};

/** A delegated spender script registered at mint (hook for SCRUM-31). */
export type WalletDelegate = { script: PlutusScript; data: Data };
export type WalletDelegates = (wallet: WalletIdentity) => WalletDelegate[];

const KEY_HASH = /^[0-9a-f]{56}$/;
const ASSET_NAME = /^([0-9a-f]{2}){1,32}$/;
const POSITIVE_INT = /^[1-9][0-9]*$/;

/**
 * Reject a `WalletConfig` the wallet could not use as intended: no members, a
 * member that is not a lowercase 28-byte key hash, duplicate members (on-chain
 * they count as a set), or a threshold that is not an integer in
 * `1..members.length`.
 */
export function validateWalletConfig(config: WalletConfig): void {
  const { members, threshold } = config;
  if (members.length === 0) throw new Error("WalletConfig needs at least one member");
  for (const member of members) {
    if (!KEY_HASH.test(member)) {
      throw new Error(`WalletConfig member is not a 56-char lowercase hex key hash: ${member}`);
    }
  }
  if (new Set(members).size !== members.length) {
    throw new Error("WalletConfig members must be unique");
  }
  if (!Number.isInteger(threshold) || threshold < 1 || threshold > members.length) {
    throw new Error(
      `WalletConfig threshold must be an integer between 1 and ${members.length}, got ${threshold}`,
    );
  }
}

/** The wallet's Settings script: the untyped `settings` variant. */
export function walletSettingsScript(settings: SettingsDeployment): PlutusScript {
  return settingsScript(settingsParams(settings));
}

/** The settings NFT and address of a wallet's Settings instance. */
export function walletSettingsRef(settings: SettingsDeployment, networkId: number): SettingsRef {
  const script = walletSettingsScript(settings);
  return {
    policyId: resolveScriptHash(script.code, script.version),
    tokenName: SETTINGS_TOKEN_NAME,
    address: settingsScriptAddress(script, networkId),
  };
}

/** The contracts-library parameters of a Smart Wallet. None depend on the network. */
export function smartWalletParams(deployment: SmartWalletDeployment): WalletParams {
  return {
    seedUtxo: deployment.seedUtxo,
    settingsPolicy: walletSettingsRef(deployment.settings, 0).policyId,
    settingsTokenName: SETTINGS_TOKEN_NAME,
    walletTokenName: deployment.walletTokenName,
    admin: { kind: "key", hash: deployment.adminKeyHash },
  };
}

/** The parameterised Smart Wallet script. */
export function smartWalletScriptFor(deployment: SmartWalletDeployment): PlutusScript {
  return smartWalletScript(smartWalletParams(deployment));
}

/**
 * How a cofi agreement names this wallet: `policyId` feeds
 * `Party.wallet_policy` and `nftName` feeds `Party.wallet_nft`. `address` is
 * for lookups only and must NOT be used as `Party.refund_to`: an output
 * without the wallet NFT there can never be spent.
 */
export function walletIdentity(
  deployment: SmartWalletDeployment,
  networkId: number,
): WalletIdentity {
  const script = smartWalletScriptFor(deployment);
  return {
    policyId: resolveScriptHash(script.code, script.version),
    nftName: deployment.walletTokenName,
    address: smartWalletScriptAddress(script, networkId),
  };
}

/**
 * The initial wallet datum and the scripts to register at mint. Hook for
 * SCRUM-31 (`full_recipient_allow_list`); stateless reference scripts use
 * `data: 0`. Not exercised on-chain yet.
 */
export function walletDatumFor(
  identity: WalletIdentity,
  delegates?: WalletDelegates,
): { datum: WalletDatum; registerScripts: PlutusScript[] } {
  const list = delegates?.(identity) ?? [];
  const spenders = list.map((d) => ({
    scriptHash: resolveScriptHash(d.script.code, d.script.version),
    data: d.data,
  }));
  if (new Set(spenders.map((s) => s.scriptHash)).size !== spenders.length) {
    throw new Error("Delegated spender scripts must be unique");
  }
  return {
    datum: { spenders, depositors: [] },
    registerScripts: list.map((d) => d.script),
  };
}

type PlutusJson = {
  constructor?: number | bigint;
  fields?: PlutusJson[];
  list?: PlutusJson[];
  bytes?: string;
  int?: number | bigint;
};

// --- Reading a wallet datum back -------------------------------------------
//
// A delegate's `data` is arbitrary Plutus data, and the wallet's continuation
// must carry it unchanged. Mesh's `Data` loses some of it on the way: a JS
// `Map` keeps one entry per key and a constructor index is a `number`. So it
// is read with the ledger's own `PlutusData`, maps are rebuilt keeping every
// entry in order, and constructor indexes stay `bigint` (Mesh's encoder passes
// them through `BigInt`).

/** A Plutus map for Mesh's encoder that keeps repeated keys, in order. */
class PlutusPairs extends Map<Data, Data> {
  constructor(readonly pairs: [Data, Data][]) {
    super();
  }
  override forEach(callback: (value: Data, key: Data, map: Map<Data, Data>) => void): void {
    for (const [key, value] of this.pairs) callback(value, key, this);
  }
}

/** The entries of a Plutus map, in order, repeated keys included. */
function mapEntries(map: PlutusData): [PlutusData, PlutusData][] {
  const reader = new CborReader(HexBlob(map.toCbor()));
  const entries: [PlutusData, PlutusData][] = [];
  const size = reader.readStartMap();
  const more = () => (size === null ? reader.peekState() !== CborReaderState.EndMap : entries.length < size);
  while (more()) {
    const key = PlutusData.fromCbor(HexBlob.fromBytes(reader.readEncodedValue()));
    entries.push([key, PlutusData.fromCbor(HexBlob.fromBytes(reader.readEncodedValue()))]);
  }
  return entries;
}

function listItems(list: PlutusList): PlutusData[] {
  return Array.from({ length: list.getLength() }, (_, i) => list.get(i));
}

/** Mesh `Data` that encodes back to the same Plutus data. */
function meshDataOf(data: PlutusData): Data {
  switch (data.getKind()) {
    case PlutusDataKind.ConstrPlutusData: {
      const constr = data.asConstrPlutusData()!;
      const alternative = constr.getAlternative() as unknown as number; // a bigint, see above
      return { alternative, fields: listItems(constr.getData()).map(meshDataOf) };
    }
    case PlutusDataKind.Map:
      return new PlutusPairs(mapEntries(data).map(([k, v]) => [meshDataOf(k), meshDataOf(v)]));
    case PlutusDataKind.List:
      return listItems(data.asList()!).map(meshDataOf);
    case PlutusDataKind.Integer:
      return data.asInteger()!;
    case PlutusDataKind.Bytes:
      return Buffer.from(data.asBoundedBytes()!).toString("hex");
  }
  throw new Error("Unknown Plutus data");
}

/** A canonical text of Plutus data: equal data, equal text, whatever the CBOR encoding. */
function shapeOf(data: PlutusData): string {
  switch (data.getKind()) {
    case PlutusDataKind.ConstrPlutusData: {
      const constr = data.asConstrPlutusData()!;
      return `c${constr.getAlternative()}(${listItems(constr.getData()).map(shapeOf).join(",")})`;
    }
    case PlutusDataKind.Map:
      return `m(${mapEntries(data).map(([k, v]) => `${shapeOf(k)}:${shapeOf(v)}`).join(",")})`;
    case PlutusDataKind.List:
      return `l(${listItems(data.asList()!).map(shapeOf).join(",")})`;
    case PlutusDataKind.Integer:
      return `i${data.asInteger()}`;
    case PlutusDataKind.Bytes:
      return `b${Buffer.from(data.asBoundedBytes()!).toString("hex")}`;
  }
  throw new Error("Unknown Plutus data");
}

const { CborReaderState } = Serialization;
const SCRIPT_HASH = /^[0-9a-f]{56}$/;

/**
 * Decode a Smart Wallet's inline datum (`WalletDatum`: its delegated
 * `spenders` and `depositors`). A Deposit or Spend must keep it in the
 * wallet's continuation, so it is read from the chain, never assumed. Throws
 * if it is not a well-formed `WalletDatum`, or if it would not encode back to
 * the same data.
 */
export function decodeWalletDatum(walletDatumCbor: string): WalletDatum {
  const fail = (): never => {
    throw new Error("The wallet UTxO's datum is not a WalletDatum");
  };
  let datum: WalletDatum;
  let original: PlutusData;
  try {
    original = PlutusData.fromCbor(HexBlob(walletDatumCbor));
    const constr = original.asConstrPlutusData();
    if (constr === undefined || constr.getAlternative() !== 0n) return fail();
    const fields = listItems(constr.getData());
    if (fields.length !== 2) return fail();
    const delegates = (field: PlutusData) => {
      if (field.getKind() !== PlutusDataKind.Map) fail();
      return mapEntries(field).map(([key, value]) => {
        if (key.getKind() !== PlutusDataKind.Bytes) fail();
        const scriptHash = Buffer.from(key.asBoundedBytes()!).toString("hex");
        if (!SCRIPT_HASH.test(scriptHash)) fail();
        return { scriptHash, data: meshDataOf(value) };
      });
    };
    datum = { spenders: delegates(fields[0]!), depositors: delegates(fields[1]!) };
  } catch {
    return fail();
  }
  // Re-encoded, it must be the same data, or the continuation would change it
  // (two delegates under one script hash, for instance, would collapse).
  const again = PlutusData.fromCbor(HexBlob(serializeData(walletDatumToData(datum))));
  if (shapeOf(again) !== shapeOf(original)) fail();
  return datum;
}

/** Decode the `WalletConfig` held as `current` in a Settings UTxO's inline datum. */
export function decodeWalletConfig(settingsDatumCbor: string): WalletConfig {
  const json = deserializeDatum<PlutusJson>(settingsDatumCbor);
  const current = json.fields?.[0];
  const [members, threshold] = current?.fields ?? [];
  if (
    constrIndex(current) !== 0 ||
    current?.fields?.length !== 2 ||
    !Array.isArray(members?.list) ||
    !members.list.every((m) => typeof m.bytes === "string") ||
    threshold?.int === undefined
  ) {
    throw new Error("Settings value is not a WalletConfig");
  }
  return {
    members: members.list.map((m) => m.bytes as string),
    threshold: Number(threshold.int),
  };
}

function networkIdOf(input: SettingsInput): 0 | 1 {
  return networkConfig(input.network).networkId === 1 ? 1 : 0;
}

/**
 * The lovelace a wallet's Settings needs. The library's default (1.5 ADA)
 * covers one or two members; a longer list does not fit in it. Propose keeps
 * the UTxO's value while it adds the pending rule, so a rule of several
 * members is sized for another one as long, or it could never be changed. One
 * member keeps the default, and so the same transaction as the deployed demo.
 */
async function settingsLovelace(
  builder: TxBuilder,
  script: PlutusScript,
  config: WalletConfig,
): Promise<bigint | undefined> {
  if (config.members.length === 1) return undefined;
  const rule = walletConfigToData(config);
  const pending = output({
    address: settingsScriptAddress(script, 0),
    value: { lovelace: 1n, [resolveScriptHash(script.code, script.version) + SETTINGS_TOKEN_NAME]: 1n },
    datum: {
      type: "inline",
      data: settingsDatumToData({ current: rule, next: rule, nextApply: Number.MAX_SAFE_INTEGER }),
    },
  });
  const { coinsPerUtxoSize } = (await builder.chain()).params;
  return minCoin(pending, { coinsPerUtxoSize });
}

/**
 * Build the transaction that launches a wallet's Settings instance (untyped
 * variant) holding `config`. The paying wallet's key may propose and apply
 * changes to it. Returns the built, UNSIGNED transaction and the deployment to
 * persist once it is submitted.
 */
export async function launchWalletSettings(
  input: SettingsInput & { config: WalletConfig; applyDelay?: number },
): Promise<{ built: BuiltTx; settings: SettingsDeployment }> {
  validateWalletConfig(input.config);
  const builder = new TxBuilder({ network: input.network, provider: input.provider });
  const { utxos, changeAddress } = await builder.readPayer(input.wallet);
  const seed = utxos[0];
  if (seed === undefined) throw new Error("No UTxOs found in wallet");

  const authKeyHash = paymentKeyHash(changeAddress);
  const settings: SettingsDeployment = {
    seedUtxo: { txHash: seed.txHash, outputIndex: seed.outputIndex },
    authKeyHash,
    applyDelay: input.applyDelay ?? 0,
  };

  const script = walletSettingsScript(settings);
  const parts = launchParts({
    script,
    seedUtxo: toMeshUtxo(seed),
    datum: { current: walletConfigToData(input.config), next: null, nextApply: null },
    applyAuth: { kind: "key", hash: authKeyHash },
    networkId: networkIdOf(input),
    minUtxoLovelace: await settingsLovelace(builder, script, input.config),
  });
  const built = await builder.build(parts, { payer: input.wallet });
  return { built, settings };
}

/**
 * Build the transaction that mints an organization's Smart Wallet on an
 * already confirmed Settings instance (see `launchWalletSettings`). The paying
 * wallet's key becomes the wallet admin. Returns the built, UNSIGNED
 * transaction, the deployment to persist and the wallet's initial datum.
 */
export async function mintSmartWallet(
  input: SettingsInput & {
    settings: SettingsDeployment;
    walletTokenName?: string;
    delegates?: WalletDelegates;
  },
): Promise<{ built: BuiltTx; deployment: SmartWalletDeployment; datum: WalletDatum }> {
  const walletTokenName = input.walletTokenName ?? DEFAULT_WALLET_TOKEN_NAME;
  if (!ASSET_NAME.test(walletTokenName)) {
    throw new Error(
      `Wallet token name must be 1 to 32 bytes of lowercase hex, got "${walletTokenName}"`,
    );
  }
  const networkId = networkIdOf(input);

  const settingsRef = walletSettingsRef(input.settings, networkId);
  if ((await findSettingsUtxo(input.provider, settingsRef)) === undefined) {
    throw new Error(
      `Wallet Settings UTxO not found at ${settingsRef.address}. ` +
        "Submit and confirm launchWalletSettings first.",
    );
  }

  const builder = new TxBuilder({ network: input.network, provider: input.provider });
  const { utxos, changeAddress } = await builder.readPayer(input.wallet);
  const seed = utxos[0];
  if (seed === undefined) throw new Error("No UTxOs found in wallet");
  const adminKeyHash = paymentKeyHash(changeAddress);

  const deployment: SmartWalletDeployment = {
    settings: input.settings,
    seedUtxo: { txHash: seed.txHash, outputIndex: seed.outputIndex },
    adminKeyHash,
    walletTokenName,
  };
  const identity = walletIdentity(deployment, networkId);
  const { datum, registerScripts } = walletDatumFor(identity, input.delegates);

  const parts = walletMintParts({
    script: smartWalletScriptFor(deployment),
    walletTokenName,
    seedUtxo: toMeshUtxo(seed),
    datum,
    admin: { kind: "key", hash: adminKeyHash },
    registerScripts,
    networkId,
  });
  const built = await builder.build(parts, { payer: input.wallet });
  return { built, deployment, datum };
}

/**
 * Reject a deposit that is empty, has a quantity that is not a positive
 * decimal integer, or carries the wallet's own NFT.
 */
export function assertFundAssets(assets: Asset[], nftUnit: string): void {
  if (assets.length === 0) throw new Error("Nothing to deposit");
  for (const { unit, quantity } of assets) {
    if (!POSITIVE_INT.test(quantity)) {
      throw new Error(`Deposit quantity must be a positive integer, got "${quantity}" ${unit}`);
    }
    if (unit === nftUnit) throw new Error("Cannot deposit the wallet's own NFT");
  }
}

/*
 * M-of-N signing (for SCRUM-29). Mesh evaluates the scripts against the body
 * BEFORE anyone signs, and the Smart Wallet counts `extra_signatories`, so the
 * signing members' key hashes must already be in `required_signers` when
 * `build()` runs. `walletSpendParts({ signers })` does that: each signer
 * becomes a `guard.pubKey`. The order is:
 *
 *   1. pass `signers` with at least `threshold` members (taken from
 *      `OrgWallet.fetch().config`);
 *   2. `build()`;
 *   3. every member signs the built body without modifying it (partial
 *      signatures when M > 1).
 *
 * If the body changes, the scripts are evaluated again and everyone signs again.
 */

/** The datum of a wallet UTxO, which must be inline. */
function walletDatumOf(walletUtxo: UTxO): WalletDatum {
  const cbor = walletUtxo.output.plutusData;
  if (cbor === undefined) {
    throw new Error(`The wallet UTxO ${walletUtxo.input.txHash}#${walletUtxo.input.outputIndex} has no inline datum`);
  }
  return decodeWalletDatum(cbor);
}

/** A minted organization Smart Wallet: read it and fund it. */
export class OrgWallet {
  readonly identity: WalletIdentity;
  readonly settingsRef: SettingsRef;
  readonly script: PlutusScript;
  private readonly input: SettingsInput;
  private readonly builder: TxBuilder;

  constructor(input: SettingsInput & { deployment: SmartWalletDeployment }) {
    const networkId = networkConfig(input.network).networkId;
    this.input = input;
    this.identity = walletIdentity(input.deployment, networkId);
    this.settingsRef = walletSettingsRef(input.deployment.settings, networkId);
    this.script = smartWalletScriptFor(input.deployment);
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
  }

  private get nftUnit(): string {
    return this.identity.policyId + this.identity.nftName;
  }

  /** The single UTxO at the wallet address holding exactly one wallet NFT. */
  private async walletUtxo(): Promise<UTxO> {
    const utxos = (await this.input.provider.fetchAddressUTxOs(this.identity.address)).filter(
      (u) => u.output.amount.some((a) => a.unit === this.nftUnit && a.quantity === "1"),
    );
    if (utxos.length !== 1) {
      throw new Error(
        `Expected exactly one wallet UTxO holding ${this.nftUnit} at ` +
          `${this.identity.address}, found ${utxos.length}`,
      );
    }
    return utxos[0]!;
  }

  /**
   * The wallet UTxO with its datum as it is on chain, its Settings UTxO and
   * the decoded M-of-N config.
   */
  async fetch(): Promise<{ walletUtxo: UTxO; datum: WalletDatum; settingsUtxo: UTxO; config: WalletConfig }> {
    const walletUtxo = await this.walletUtxo();
    const datum = walletDatumOf(walletUtxo);
    const settingsUtxo = await findSettingsUtxo(this.input.provider, this.settingsRef);
    if (settingsUtxo === undefined) {
      throw new Error(`Wallet Settings UTxO not found at ${this.settingsRef.address}`);
    }
    const config = decodeWalletConfig(settingsUtxo.output.plutusData!);
    return { walletUtxo, datum, settingsUtxo, config };
  }

  /**
   * Build the transaction that deposits `assets` into the wallet, paid by the
   * input's wallet. Deposits are open (empty `depositors`): any wallet may
   * fund. Accepted by the library as a DoS surface. Returns the built, UNSIGNED
   * transaction.
   */
  async fund(assets: Asset[]): Promise<BuiltTx> {
    assertFundAssets(assets, this.nftUnit);
    const walletUtxo = await this.walletUtxo();
    const parts = walletDepositParts({
      script: this.script,
      walletUtxo,
      datum: walletDatumOf(walletUtxo),
      deposit: assets,
    });
    return this.builder.build(parts, { payer: this.input.wallet });
  }
}
