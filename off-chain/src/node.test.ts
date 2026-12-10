import { KoiosProvider } from "@meshsdk/core";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  assetTxSourceFor,
  type ChainProvider,
  createProvider,
  demeterUrl,
  loadEnv,
} from "./node.js";

// Which provider the environment selects. loadEnv([]) reads no dotenv file,
// only process.env, which each test sets and the hook restores.
const KEYS = [
  "CARDANO_NETWORK",
  "MNEMONIC",
  "INDEXER_URL",
  "YACI_ADMIN_URL",
  "DEMETER_API_KEY",
  "DEMETER_URL",
  "KOIOS_API_KEY",
] as const;
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));

function setEnv(values: Partial<Record<(typeof KEYS)[number], string>>) {
  for (const k of KEYS) delete process.env[k];
  Object.assign(process.env, { MNEMONIC: "test words", ...values });
}

afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

const providerOf = (values: Parameters<typeof setEnv>[0]) => {
  setEnv(values);
  const env = loadEnv([]);
  if (!env.ok) throw new Error(`missing: ${env.missing.join(", ")}`);
  return env.env.provider;
};

describe("loadEnv provider selection", () => {
  it("prefers a local devnet", () => {
    expect(
      providerOf({ INDEXER_URL: "http://localhost:8080/api/v1", KOIOS_API_KEY: "k" }).kind,
    ).toBe("yaci");
  });

  it("uses Demeter when its key is set, even with a Koios key", () => {
    expect(providerOf({ DEMETER_API_KEY: "d", KOIOS_API_KEY: "k" }).kind).toBe("blockfrost");
  });

  it("uses Koios on the configured network when only its key is set", () => {
    expect(providerOf({ CARDANO_NETWORK: "preprod", KOIOS_API_KEY: "k" })).toEqual({
      kind: "koios",
      network: "preprod",
      apiKey: "k",
    });
    expect(createProvider({ kind: "koios", network: "preprod", apiKey: "k" })).toBeInstanceOf(
      KoiosProvider,
    );
  });

  it("asks for a key when there is no devnet", () => {
    setEnv({});
    const env = loadEnv([]);
    expect(env.ok).toBe(false);
    expect(!env.ok && env.missing).toEqual([
      "DEMETER_API_KEY or KOIOS_API_KEY (or start a local devnet: INDEXER_URL)",
    ]);
  });

  it("reads asset transactions with the provider's own query", async () => {
    const get = vi.fn(async (_url: string) => []);
    const provider = { get } as unknown as ChainProvider;
    await assetTxSourceFor({ kind: "koios", network: "preview", apiKey: "k" }, provider)("aa");
    await assetTxSourceFor({ kind: "yaci", url: "http://localhost" }, provider)("aa");
    expect(get.mock.calls.map(([url]) => url.split("?")[0])).toEqual([
      "asset_txs",
      "assets/aa/transactions",
      "assets/aa/history",
    ]);
  });
});

describe("Demeter URL", () => {
  it("puts the key in the host of the network's dmtr.host port by default", () => {
    expect(providerOf({ CARDANO_NETWORK: "preprod", DEMETER_API_KEY: "dmtrkey" })).toEqual({
      kind: "blockfrost",
      url: "https://dmtrkey.cardano-preprod.blockfrost-m1.dmtr.host/api/v0",
    });
  });

  it("uses DEMETER_URL without its trailing slash", () => {
    expect(
      providerOf({
        CARDANO_NETWORK: "preprod",
        DEMETER_API_KEY: "dmtrkey",
        DEMETER_URL: "https://cardano-preprod.blockfrost-m1.example.run/api/v0/",
      }),
    ).toEqual({
      kind: "blockfrost",
      url: "https://dmtrkey.cardano-preprod.blockfrost-m1.example.run/api/v0",
    });
    expect(demeterUrl("https://host.example/api/v0//", "k")).toBe("https://k.host.example/api/v0");
  });

  it("refuses a DEMETER_URL that is not a URL", () => {
    setEnv({ DEMETER_API_KEY: "dmtrkey", DEMETER_URL: "not a url" });
    const env = loadEnv([]);
    expect(!env.ok && env.missing).toEqual(["DEMETER_URL (an http(s) URL, without the key)"]);
  });
});
