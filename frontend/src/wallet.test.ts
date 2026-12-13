import { pubKeyAddress, serializeAddressObj } from "@meshsdk/core";
import { describe, expect, it, vi } from "vitest";

import {
  describeWalletError,
  formatAda,
  type InstalledWallet,
  readAccount,
  shortAddress,
  sortWallets,
  type WalletApi,
  type WalletBrowser,
  walletErrorCode,
  WalletStore,
} from "./wallet";

const KEY_A = "a".repeat(56);
const KEY_B = "b".repeat(56);
const KEY_C = "c".repeat(56);
const STAKE = "d".repeat(56);
const address = (key: string) => serializeAddressObj(pubKeyAddress(key, STAKE), 0);

const ETERNL: InstalledWallet = { id: "eternl", name: "Eternl", icon: "" };
const LACE: InstalledWallet = { id: "lace", name: "Lace", icon: "" };

const utxo = (txHash: string) => ({ input: { txHash, outputIndex: 0 } }) as never;

function fakeApi(overrides: Partial<WalletApi> = {}): WalletApi {
  return {
    getNetworkId: async () => 0,
    getChangeAddress: async () => address(KEY_A),
    getUsedAddresses: async () => [address(KEY_A), address(KEY_B)],
    getUnusedAddresses: async () => [address(KEY_C)],
    getLovelace: async () => "1234567890",
    getUtxos: async () => [utxo("01"), utxo("01"), utxo("02"), utxo("03"), utxo("04")],
    signTx: async () => "",
    ...overrides,
  };
}

function fakeBrowser(overrides: Partial<WalletBrowser> = {}) {
  let remembered: string | null = null;
  const browser = {
    installed: () => [ETERNL, LACE],
    enable: vi.fn(async () => fakeApi()),
    isEnabled: vi.fn(async () => true),
    remembered: { get: () => remembered, set: (id: string | null) => void (remembered = id) },
    ...overrides,
  };
  return browser;
}

/** A promise the test settles by hand. */
function pending<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

describe("readAccount", () => {
  it("reads the address, the balance and every payment key", async () => {
    expect(await readAccount(fakeApi())).toEqual({
      address: address(KEY_A),
      lovelace: 1_234_567_890n,
      addresses: [address(KEY_A), address(KEY_B)],
      keyHashes: [KEY_A, KEY_B, KEY_C],
      fundingTxs: ["01", "02", "03"],
    });
  });

  it("reads nothing else from a wallet on mainnet", async () => {
    const getChangeAddress = vi.fn(async () => address(KEY_A));
    const getLovelace = vi.fn(async () => "1");
    const api = fakeApi({ getNetworkId: async () => 1, getChangeAddress, getLovelace });
    expect(await readAccount(api)).toBeNull();
    expect(getChangeAddress).not.toHaveBeenCalled();
    expect(getLovelace).not.toHaveBeenCalled();
  });
});

describe("WalletStore", () => {
  it("connects and disconnects, telling its listeners", async () => {
    const browser = fakeBrowser();
    const store = new WalletStore(browser);
    const kinds: string[] = [];
    store.subscribe(() => kinds.push(store.getSnapshot().kind));

    await store.connect(ETERNL);
    expect(store.getSnapshot()).toMatchObject({
      kind: "connected",
      wallet: ETERNL,
      account: { address: address(KEY_A), lovelace: 1_234_567_890n },
      stale: false,
    });
    expect(browser.remembered.get()).toBe("eternl");

    store.disconnect();
    expect(store.getSnapshot()).toEqual({ kind: "disconnected" });
    expect(browser.remembered.get()).toBeNull();
    expect(kinds).toEqual(["connecting", "connected", "disconnected"]);
  });

  it("blocks mainnet, and connects once the wallet moves to a test network", async () => {
    let network = 1;
    const api = fakeApi({ getNetworkId: async () => network });
    const store = new WalletStore(fakeBrowser({ enable: async () => api }));
    await store.connect(LACE);
    expect(store.getSnapshot()).toEqual({ kind: "mainnet", wallet: LACE, api });

    network = 0;
    await store.refresh();
    expect(store.getSnapshot().kind).toBe("connected");

    network = 1;
    await store.refresh();
    expect(store.getSnapshot()).toEqual({ kind: "mainnet", wallet: LACE, api });
  });

  it("says so when the person refuses", async () => {
    // As Mesh rethrows what the wallet threw.
    const refused = new Error(
      '[BrowserWallet] An error occurred during enable: {"code":-3,"info":"user canceled connection"}.',
    );
    const store = new WalletStore(fakeBrowser({ enable: () => Promise.reject(refused) }));
    await store.connect(ETERNL);
    expect(store.getSnapshot()).toEqual({
      kind: "disconnected",
      error: expect.stringMatching(/Eternl no autorizó la conexión/),
    });
  });

  it("ignores an answer that arrives after cancelling", async () => {
    const answer = pending<WalletApi>();
    const browser = fakeBrowser({ enable: () => answer.promise });
    const store = new WalletStore(browser);
    const connecting = store.connect(ETERNL);
    expect(store.getSnapshot()).toEqual({ kind: "connecting", wallet: ETERNL });
    store.disconnect();
    answer.resolve(fakeApi());
    await connecting;
    expect(store.getSnapshot()).toEqual({ kind: "disconnected" });
    expect(browser.remembered.get()).toBeNull();
  });

  it("updates the balance", async () => {
    let lovelace = "5000000";
    const api = fakeApi({ getLovelace: async () => lovelace });
    const store = new WalletStore(fakeBrowser({ enable: async () => api }));
    await store.connect(ETERNL);
    lovelace = "3000000";
    await store.refresh();
    expect(store.getSnapshot()).toMatchObject({ account: { lovelace: 3_000_000n } });
  });

  it("keeps the last account, marked stale, while the wallet does not answer", async () => {
    let locked = false;
    const api = fakeApi({
      getNetworkId: () => (locked ? Promise.reject(new Error("locked")) : Promise.resolve(0)),
    });
    const store = new WalletStore(fakeBrowser({ enable: async () => api }));
    await store.connect(ETERNL);
    locked = true;
    await store.refresh();
    expect(store.getSnapshot()).toMatchObject({ kind: "connected", stale: true });
    locked = false;
    await store.refresh();
    expect(store.getSnapshot()).toMatchObject({ kind: "connected", stale: false });
  });

  describe("when the account changes in the wallet", () => {
    const changed = { code: -4, info: "account changed" };
    const setup = async (isEnabled: boolean) => {
      const old = fakeApi();
      const enable = vi
        .fn<() => Promise<WalletApi>>()
        .mockResolvedValueOnce(old)
        .mockResolvedValueOnce(fakeApi({ getChangeAddress: async () => address(KEY_B) }));
      const store = new WalletStore(fakeBrowser({ enable, isEnabled: async () => isEnabled }));
      await store.connect(ETERNL);
      old.getNetworkId = () => Promise.reject(changed);
      await store.refresh();
      return { store, enable };
    };

    it("follows it if the wallet already allows the site", async () => {
      const { store } = await setup(true);
      expect(store.getSnapshot()).toMatchObject({
        kind: "connected",
        account: { address: address(KEY_B) },
      });
    });

    it("disconnects without prompting if it does not", async () => {
      const { store, enable } = await setup(false);
      expect(enable).toHaveBeenCalledTimes(1);
      expect(store.getSnapshot()).toEqual({
        kind: "disconnected",
        error: expect.stringMatching(/Cambiaste de cuenta en Eternl/),
      });
    });
  });

  describe("resume", () => {
    it("reconnects the wallet of the last visit", async () => {
      const browser = fakeBrowser();
      browser.remembered.set("lace");
      const store = new WalletStore(browser);
      expect(await store.resume()).toBe(true);
      expect(store.getSnapshot()).toMatchObject({ kind: "connected", wallet: LACE });
    });

    it("waits for the extension to show up", async () => {
      const browser = fakeBrowser({ installed: () => [] });
      browser.remembered.set("lace");
      expect(await new WalletStore(browser).resume()).toBe(false);
    });

    it("never prompts", async () => {
      const browser = fakeBrowser({ isEnabled: vi.fn(async () => false) });
      const store = new WalletStore(browser);
      await store.resume();
      browser.remembered.set("lace");
      await store.resume();
      expect(browser.enable).not.toHaveBeenCalled();
      expect(store.getSnapshot()).toEqual({ kind: "disconnected" });
    });
  });
});

describe("wallet errors", () => {
  it("finds the CIP-30 code", () => {
    expect(walletErrorCode({ code: -4, info: "" })).toBe(-4);
    expect(walletErrorCode(new Error('enable: {"code":-3,"info":"no"}.'))).toBe(-3);
    expect(walletErrorCode(new Error("enable: {}."))).toBeUndefined();
    expect(walletErrorCode(null)).toBeUndefined();
  });

  it("falls back to what to check in the wallet", () => {
    expect(describeWalletError(new Error("enable: {}."), "Lace")).toMatch(/No se pudo conectar con Lace/);
  });
});

describe("display", () => {
  it("puts Eternl and Lace first", () => {
    const vespr: InstalledWallet = { id: "vespr", name: "VESPR", icon: "" };
    const begin: InstalledWallet = { id: "begin", name: "Begin", icon: "" };
    expect(sortWallets([vespr, LACE, begin, ETERNL])).toEqual([ETERNL, LACE, begin, vespr]);
  });

  it("formats ADA rounding down", () => {
    expect(formatAda(0n)).toBe("0,00 ADA");
    expect(formatAda(1_234_567_890n)).toBe("1.234,56 ADA");
    expect(formatAda(999_999n)).toBe("0,99 ADA");
  });

  it("shortens an address", () => {
    expect(shortAddress("addr_test1qqqqqqqqqqqqqqqqqqqqxyz123")).toBe("addr_test1qqq…xyz123");
  });
});
