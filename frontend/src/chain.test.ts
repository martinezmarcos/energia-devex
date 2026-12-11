import { describe, expect, it, vi } from "vitest";

import { blockfrostTip, describeChainError, knowsAnyTx, koiosTip } from "./chain";

describe("chain tip", () => {
  it("reads Koios's genesis and tip", () => {
    // As https://preprod.koios.rest/api/v1 answers.
    const genesis = [{ networkmagic: "1", networkid: "Testnet", epochlength: "432000" }];
    const tip = [
      {
        hash: "dfb963f68bd156455994a441acc8a730f090474b7b451f2d607c5195dd4fe92e",
        epoch_no: 330,
        era: "Conway",
        abs_slot: 141257429,
        epoch_slot: 339029,
        block_height: 5514185,
        block_no: 5514185,
        block_time: 1796940629,
      },
    ];
    expect(koiosTip(genesis, tip)).toEqual({
      networkMagic: 1,
      epoch: 330,
      slot: 141257429,
      height: 5514185,
      time: 1796940629000,
    });
  });

  it("reads Blockfrost's genesis and latest block", () => {
    const genesis = { network_magic: 1, epoch_length: 432000, system_start: 1654041600 };
    const block = { time: 1796940629, height: 5514185, slot: 141257429, epoch: 330, epoch_slot: 339029 };
    expect(blockfrostTip(genesis, block)).toEqual({
      networkMagic: 1,
      epoch: 330,
      slot: 141257429,
      height: 5514185,
      time: 1796940629000,
    });
  });

  it("refuses an answer it does not understand", () => {
    expect(() => koiosTip([], [])).toThrow(/Respuesta inesperada/);
    expect(() => blockfrostTip({ network_magic: 1 }, { height: "x" })).toThrow(/Respuesta inesperada/);
  });
});

/** An HTTP error, as Mesh throws it. */
const http = (status: number) => JSON.stringify({ data: "", headers: {}, status });

describe("knowsAnyTx", () => {
  const never = () => Promise.reject(new Error("not this one"));

  it("asks Blockfrost for each transaction until one exists", async () => {
    const get = vi.fn((url: string) => (url === "txs/02" ? Promise.resolve({}) : Promise.reject(http(404))));
    expect(await knowsAnyTx({ get, post: never }, "demeter", ["01", "02", "03"])).toBe(true);
    expect(get).toHaveBeenCalledTimes(2);
    expect(await knowsAnyTx({ get, post: never }, "demeter", ["01", "03"])).toBe(false);
  });

  it("does not take another error for an unknown transaction", async () => {
    const get = () => Promise.reject(http(429));
    await expect(knowsAnyTx({ get, post: never }, "demeter", ["01"])).rejects.toBe(http(429));
  });

  it("reads the confirmations from Koios", async () => {
    const post = (confirmations: (number | null)[]) => async () =>
      confirmations.map((num_confirmations) => ({ tx_hash: "00", num_confirmations }));
    expect(await knowsAnyTx({ get: never, post: post([null, 12]) }, "koios", ["01", "02"])).toBe(true);
    expect(await knowsAnyTx({ get: never, post: post([null]) }, "koios", ["01"])).toBe(false);
  });

  it("cannot tell from an empty wallet", async () => {
    expect(await knowsAnyTx({ get: never, post: never }, "koios", [])).toBeNull();
  });
});

describe("describeChainError", () => {

  it("names a rejected key", () => {
    expect(describeChainError(http(401), "Demeter")).toMatch(/Demeter rechazó la clave \(HTTP 401\)/);
    expect(describeChainError(http(403), "Koios")).toMatch(/Koios rechazó la clave/);
  });

  it("names the rate limit", () => {
    expect(describeChainError(http(429), "Demeter")).toMatch(/HTTP 429/);
  });

  it("falls back to a connection problem", () => {
    expect(describeChainError(JSON.stringify({ code: "ERR_NETWORK" }), "Koios")).toMatch(
      /No se pudo conectar con Koios/,
    );
    expect(describeChainError(new TypeError("fetch failed"), "Koios")).toMatch(/No se pudo conectar/);
  });
});
