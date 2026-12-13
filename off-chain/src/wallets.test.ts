import {
  DEFAULT_PROTOCOL_PARAMETERS,
  DEFAULT_V1_COST_MODEL_LIST,
  DEFAULT_V2_COST_MODEL_LIST,
  DEFAULT_V3_COST_MODEL_LIST,
  deserializeAddress,
  mConStr0,
  mConStr1,
  pubKeyAddress,
  resolveScriptHash,
  serializeAddressObj,
  serializeData,
  type UTxO,
} from "@meshsdk/core";
import {
  settingsDatumToData,
  settingsScript,
  type WalletConfig,
  walletConfigToData,
  walletDatumToData,
} from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";

import { cofiParamsToData } from "./cofi.js";
import {
  type SettingsDeployment,
  type SettingsInput,
  settingsParams,
  settingsRefFor,
} from "./settings.js";
import { demoCofiParams } from "./test-token.js";
import { ODD_DELEGATE_DATA, walletDatumWith } from "./testing/wallet-datum.js";
import {
  assertFundAssets,
  decodeWalletConfig,
  decodeWalletDatum,
  DEFAULT_WALLET_TOKEN_NAME,
  launchWalletSettings,
  mintSmartWallet,
  smartWalletParams,
  type SmartWalletDeployment,
  validateWalletConfig,
  walletDatumFor,
  walletIdentity,
  walletSettingsRef,
  walletSettingsScript,
} from "./wallets.js";

// Offline: wallet script derivation, config validation and datum encoding are
// pure. No network and no blueprint.
const ZERO_TX = "0".repeat(64);
const KEY_A = "0".repeat(56);
const KEY_B = "1".repeat(56);
const KEY_C = "2".repeat(56);

const SETTINGS: SettingsDeployment = {
  seedUtxo: { txHash: ZERO_TX, outputIndex: 0 },
  authKeyHash: KEY_A,
  applyDelay: 0,
};

const DEPLOYMENT: SmartWalletDeployment = {
  settings: SETTINGS,
  seedUtxo: { txHash: ZERO_TX, outputIndex: 1 },
  adminKeyHash: KEY_A,
  walletTokenName: DEFAULT_WALLET_TOKEN_NAME,
};

describe("validateWalletConfig", () => {
  it.each<[string, WalletConfig]>([
    ["1-of-1", { members: [KEY_A], threshold: 1 }],
    ["2-of-3", { members: [KEY_A, KEY_B, KEY_C], threshold: 2 }],
  ])("accepts %s", (_, config) => {
    expect(() => validateWalletConfig(config)).not.toThrow();
  });

  it.each<[string, WalletConfig]>([
    ["no members", { members: [], threshold: 1 }],
    ["threshold 0", { members: [KEY_A], threshold: 0 }],
    ["threshold above members", { members: [KEY_A, KEY_B], threshold: 3 }],
    ["fractional threshold", { members: [KEY_A, KEY_B], threshold: 1.5 }],
    ["duplicate member", { members: [KEY_A, KEY_A], threshold: 1 }],
    ["55-char key hash", { members: ["0".repeat(55)], threshold: 1 }],
    ["non-hex key hash", { members: ["z".repeat(56)], threshold: 1 }],
    ["uppercase key hash", { members: ["A".repeat(56)], threshold: 1 }],
  ])("rejects %s", (_, config) => {
    expect(() => validateWalletConfig(config)).toThrow(/WalletConfig/);
  });
});

describe("walletIdentity", () => {
  it("derives the Party fields and a stakeless script address on a test network", () => {
    const id = walletIdentity(DEPLOYMENT, 0);
    expect(id.policyId).toMatch(/^[0-9a-f]{56}$/);
    expect(id.nftName).toBe(DEFAULT_WALLET_TOKEN_NAME);
    expect(id.address.startsWith("addr_test")).toBe(true);
    const parsed = deserializeAddress(id.address);
    expect(parsed.scriptHash).toBe(id.policyId);
    expect(parsed.stakeCredentialHash).toBe("");
  });

  it("uses a mainnet address on network 1 with the same policy id", () => {
    const test = walletIdentity(DEPLOYMENT, 0);
    const main = walletIdentity(DEPLOYMENT, 1);
    expect(main.address.startsWith("addr1")).toBe(true);
    expect(main.policyId).toBe(test.policyId);
  });

  it.each<[string, SmartWalletDeployment]>([
    ["seed output index", { ...DEPLOYMENT, seedUtxo: { txHash: ZERO_TX, outputIndex: 2 } }],
    ["admin key hash", { ...DEPLOYMENT, adminKeyHash: KEY_B }],
    [
      "settings seed",
      { ...DEPLOYMENT, settings: { ...SETTINGS, seedUtxo: { txHash: ZERO_TX, outputIndex: 5 } } },
    ],
    ["wallet token name", { ...DEPLOYMENT, walletTokenName: "4f54484552" }],
  ])("binds the policy id to its %s", (_, other) => {
    expect(walletIdentity(other, 0).policyId).not.toBe(walletIdentity(DEPLOYMENT, 0).policyId);
  });
});

describe("wallet Settings instance", () => {
  it("uses the untyped settings variant, not the typed one", () => {
    const ref = walletSettingsRef(SETTINGS, 0);
    expect(ref.policyId).not.toBe(settingsRefFor(SETTINGS, 0).policyId);
    const untyped = settingsScript(settingsParams(SETTINGS));
    expect(ref.policyId).toBe(resolveScriptHash(untyped.code, untyped.version));
  });

  it("parameterises the wallet by its Settings policy", () => {
    expect(smartWalletParams(DEPLOYMENT).settingsPolicy).toBe(
      walletSettingsRef(SETTINGS, 0).policyId,
    );
  });
});

describe("launchWalletSettings", () => {
  const PAYER = serializeAddressObj(pubKeyAddress("3".repeat(56)), 0);
  const utxos = [1, 2, 3].map(
    (i): UTxO => ({
      input: { txHash: String(i).repeat(64), outputIndex: 0 },
      output: { address: PAYER, amount: [{ unit: "lovelace", quantity: "500000000" }] },
    }),
  );
  const provider = {
    fetchAddressUTxOs: async () => utxos,
    fetchUTxOs: async () => utxos,
    fetchProtocolParameters: async () => DEFAULT_PROTOCOL_PARAMETERS,
    fetchCostModels: async () => [DEFAULT_V1_COST_MODEL_LIST, DEFAULT_V2_COST_MODEL_LIST, DEFAULT_V3_COST_MODEL_LIST],
  } as unknown as SettingsInput["provider"];
  const launch = async (members: number, threshold: number) => {
    const config = { members: Array.from({ length: members }, (_, i) => i.toString(16).repeat(56)), threshold };
    const { built, settings } = await launchWalletSettings({ provider, wallet: PAYER, network: "preprod", config });
    const { address } = walletSettingsRef(settings, 0);
    return { built, output: built.outputs.find((o) => o.address === address)! };
  };

  it("builds the same transaction as ever for one member, as the deployed demo's", async () => {
    const { built, output } = await launch(1, 1);
    // The id of the transaction built before rules of several members were sized.
    expect(built.txHash).toBe("6ddd69e31084b74bf4d39c10e731d978e193ab94b579f04d2d4a31ac2491e004");
    expect(output.value.lovelace).toBe(1_500_000n);
  });

  it("gives a longer rule the ADA its datum needs, with room to propose another", async () => {
    const lovelace: bigint[] = [];
    for (const members of [2, 3, 5, 10]) lovelace.push((await launch(members, 2)).output.value.lovelace);
    // The library's default of 1.5 ADA is below the minimum from three members on.
    expect(lovelace).toEqual([1_741_240n, 1_999_840n, 2_521_350n, 3_814_350n]);
  });
});

describe("decodeWalletConfig", () => {
  it("round-trips a 2-of-3 WalletConfig through the Settings datum", () => {
    const config: WalletConfig = { members: [KEY_A, KEY_B, KEY_C], threshold: 2 };
    const cbor = serializeData(
      settingsDatumToData({ current: walletConfigToData(config), next: null, nextApply: null }),
    );
    expect(decodeWalletConfig(cbor)).toEqual(config);
  });

  it("rejects a ProtocolSettings datum", () => {
    // The protocol instance's real value, `ProtocolSettings { params }`; any
    // bech32 address serves as the fee address.
    const feeAddress = settingsRefFor(SETTINGS, 0).address;
    const cbor = serializeData(
      settingsDatumToData({
        current: cofiParamsToData(demoCofiParams({ feeAddress })),
        next: null,
        nextApply: null,
      }),
    );
    expect(() => decodeWalletConfig(cbor)).toThrow("Settings value is not a WalletConfig");
  });
});

describe("walletDatumFor", () => {
  const identity = walletIdentity(DEPLOYMENT, 0);
  const script = walletSettingsScript(SETTINGS);

  it("gives empty maps without delegates", () => {
    expect(walletDatumFor(identity)).toEqual({
      datum: { spenders: [], depositors: [] },
      registerScripts: [],
    });
    expect(walletDatumFor(identity, () => [])).toEqual({
      datum: { spenders: [], depositors: [] },
      registerScripts: [],
    });
  });

  it("registers one delegated spender", () => {
    const { datum, registerScripts } = walletDatumFor(identity, () => [{ script, data: 0 }]);
    expect(datum.spenders).toHaveLength(1);
    expect(datum.spenders[0]!.scriptHash).toBe(resolveScriptHash(script.code, script.version));
    expect(datum.spenders[0]!.data).toBe(0);
    expect(datum.depositors).toEqual([]);
    expect(registerScripts).toHaveLength(1);
  });

  it("rejects the same delegated script twice", () => {
    expect(() =>
      walletDatumFor(identity, () => [
        { script, data: 0 },
        { script, data: 1 },
      ]),
    ).toThrow(/unique/);
  });
});

describe("assertFundAssets", () => {
  const nftUnit = walletIdentity(DEPLOYMENT, 0).policyId + DEFAULT_WALLET_TOKEN_NAME;

  it.each([
    ["an empty deposit", []],
    ["a zero quantity", [{ unit: "lovelace", quantity: "0" }]],
    ["a negative quantity", [{ unit: "lovelace", quantity: "-1" }]],
    ["a fractional quantity", [{ unit: "lovelace", quantity: "1.5" }]],
    ["the wallet's own NFT", [{ unit: nftUnit, quantity: "1" }]],
  ])("rejects %s", (_, assets) => {
    expect(() => assertFundAssets(assets, nftUnit)).toThrow();
  });

  it("accepts a lovelace deposit", () => {
    expect(() =>
      assertFundAssets([{ unit: "lovelace", quantity: "2000000" }], nftUnit),
    ).not.toThrow();
  });
});

describe("mintSmartWallet", () => {
  it.each(["zz", "ab".repeat(33)])(
    "rejects wallet token name %s before touching the network",
    async (walletTokenName) => {
      await expect(
        mintSmartWallet({
          // The name is validated first; these are never used.
          provider: undefined as never,
          wallet: undefined as never,
          network: "preview",
          settings: SETTINGS,
          walletTokenName,
        }),
      ).rejects.toThrow(/Wallet token name/);
    },
  );
});

describe("decodeWalletDatum", () => {
  const hash = (c: string) => c.repeat(56);
  const datum = {
    spenders: [
      { scriptHash: hash("a"), data: mConStr0([42n, "cafe", [1n, mConStr1([])], new Map([["00", 7n]])]) },
      { scriptHash: hash("b"), data: 0n },
    ],
    depositors: [{ scriptHash: hash("c"), data: "beef" }],
  };

  it("reads back what the wallet was minted with, delegates and their data included", () => {
    const cbor = serializeData(walletDatumToData(datum));
    const decoded = decodeWalletDatum(cbor);
    expect(decoded.spenders.map((s) => s.scriptHash)).toEqual([hash("a"), hash("b")]);
    expect(decoded.depositors.map((s) => s.scriptHash)).toEqual([hash("c")]);
    expect(serializeData(walletDatumToData(decoded))).toBe(cbor);
    expect(decodeWalletDatum(serializeData(walletDatumToData({ spenders: [], depositors: [] })))).toEqual({
      spenders: [],
      depositors: [],
    });
  });

  it("keeps data Mesh's Data would lose: repeated map keys and huge constructor indexes", () => {
    for (const [label, data] of Object.entries(ODD_DELEGATE_DATA)) {
      const cbor = walletDatumWith(data);
      const datum = decodeWalletDatum(cbor);
      const again = serializeData(walletDatumToData(datum));
      expect(again, label).toContain(data);
      expect(() => decodeWalletDatum(again), label).not.toThrow();
    }
  });

  it("refuses two delegates under one script hash, which would collapse", () => {
    const entry = "581c" + hash("a") + "00";
    expect(() => decodeWalletDatum("d87982a2" + entry + entry + "a0")).toThrow("not a WalletDatum");
  });

  it("refuses anything that is not a WalletDatum", () => {
    for (const data of [
      42n,
      mConStr1([new Map(), new Map()]),
      mConStr0([new Map()]),
      mConStr0([[], new Map()]),
      mConStr0([new Map([["ab", 0n]]), new Map()]),
      mConStr0([new Map([[1n, 0n]]), new Map()]),
    ]) {
      expect(() => decodeWalletDatum(serializeData(data))).toThrow("not a WalletDatum");
    }
    expect(() => decodeWalletDatum("zz")).toThrow("not a WalletDatum");
  });
});

