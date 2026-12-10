import { describe, expect, it } from "vitest";

import { demeterUrl, readConfig } from "./config";

const KEY = "dmtr_blockfrost1abc123";

describe("readConfig", () => {
  it("defaults to preprod through Demeter and puts the key in the hostname", () => {
    expect(readConfig({ VITE_DEMETER_KEY: KEY })).toEqual({
      ok: true,
      config: {
        network: "preprod",
        provider: {
          kind: "demeter",
          url: `https://${KEY}.cardano-preprod.blockfrost-m1.dmtr.host/api/v0`,
        },
      },
    });
  });

  it("says which variable to fill in when the Demeter key is missing", () => {
    expect(readConfig({ VITE_PROVIDER: "demeter", VITE_DEMETER_KEY: " " })).toEqual({
      ok: false,
      network: "preprod",
      provider: "demeter",
      problems: [{ variable: "VITE_DEMETER_KEY", message: "está vacía." }],
    });
  });

  it("refuses mainnet", () => {
    const result = readConfig({ VITE_NETWORK: "mainnet", VITE_DEMETER_KEY: KEY });
    expect(result.ok).toBe(false);
    expect(!result.ok && result.problems.map((p) => p.variable)).toEqual(["VITE_NETWORK"]);
  });

  it("refuses an unknown network or provider", () => {
    const network = readConfig({ VITE_NETWORK: "sanchonet", VITE_DEMETER_KEY: KEY });
    expect(!network.ok && network.problems[0]?.message).toMatch(/no es una red/);
    const provider = readConfig({ VITE_PROVIDER: "blockfrost" });
    expect(!provider.ok && provider.problems[0]?.message).toMatch(/no es un proveedor/);
  });

  it("refuses a key that cannot be part of a hostname", () => {
    const result = readConfig({ VITE_DEMETER_KEY: "abc def" });
    expect(!result.ok && result.problems[0]?.variable).toBe("VITE_DEMETER_KEY");
  });

  it("reads Koios, public by default and without a token", () => {
    expect(readConfig({ VITE_PROVIDER: "koios" })).toEqual({
      ok: true,
      config: {
        network: "preprod",
        provider: { kind: "koios", upstream: "https://preprod.koios.rest/api/v1", token: "" },
      },
    });
  });

  it("reads a Koios URL of one's own and its token", () => {
    const result = readConfig({
      VITE_PROVIDER: "koios",
      VITE_KOIOS_URL: "https://koios.example.org/api/v1/",
      VITE_KOIOS_TOKEN: " tok ",
    });
    expect(result.ok && result.config.provider).toEqual({
      kind: "koios",
      upstream: "https://koios.example.org/api/v1",
      token: "tok",
    });
  });

  it("refuses a Koios URL that is not one", () => {
    const result = readConfig({ VITE_PROVIDER: "koios", VITE_KOIOS_URL: "preprod.koios.rest" });
    expect(!result.ok && result.problems[0]?.variable).toBe("VITE_KOIOS_URL");
  });

  it("follows the network for the default URLs", () => {
    const result = readConfig({ VITE_NETWORK: "preview", VITE_DEMETER_KEY: KEY });
    expect(result.ok && result.config.provider).toEqual({
      kind: "demeter",
      url: `https://${KEY}.cardano-preview.blockfrost-m1.dmtr.host/api/v0`,
    });
  });
});

describe("URL helpers", () => {
  it("keeps the path and drops a trailing slash", () => {
    expect(demeterUrl("https://cardano-preprod.blockfrost-m1.demeter.run/api/v0/", "k")).toBe(
      "https://k.cardano-preprod.blockfrost-m1.demeter.run/api/v0",
    );
  });
});
