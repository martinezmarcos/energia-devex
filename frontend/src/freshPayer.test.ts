import type { UTxO } from "@meshsdk/core";
import { describe, expect, it, vi } from "vitest";

import { describeTxError } from "./cofiChain";
import { chainBalance, freshPayer, markSpent, onSpent, WalletBehindError } from "./freshPayer";
import type { WalletApi } from "./wallet";

const utxo = (txHash: string, ada: number, address = "addr_a"): UTxO => ({
  input: { txHash, outputIndex: 0 },
  output: { address, amount: [{ unit: "lovelace", quantity: String(ada * 1_000_000) }] },
});
const wallet = (...answers: UTxO[][]) => {
  const getUtxos = vi.fn(async () => (answers.length > 1 ? answers.shift()! : answers[0]!));
  return { getUtxos, signTx: vi.fn(async () => "witness") } as unknown as WalletApi & { getUtxos: typeof getUtxos };
};
const chain = (...utxos: UTxO[]) => ({
  fetchAddressUTxOs: vi.fn(async (address: string) => utxos.filter((u) => u.output.address === address)),
});
const fast = { timeoutMs: 20, everyMs: 1 };
const hashes = async (api: WalletApi) => (await api.getUtxos()).map((u) => u.input.txHash);

describe("freshPayer", () => {
  it("leaves out what the chain says is spent, without waiting if enough is left", async () => {
    const api = wallet([utxo("f1", 400), utxo("f2", 400)]);
    expect(await hashes(freshPayer(api, chain(utxo("f1", 400), utxo("f3", 390)), fast))).toEqual(["f1"]);
    expect(api.getUtxos).toHaveBeenCalledTimes(1);
  });

  it("does not wait for a wallet that is up to date, however little it has", async () => {
    const api = wallet([utxo("g1", 2)]);
    expect(await hashes(freshPayer(api, chain(utxo("g1", 2)), fast))).toEqual(["g1"]);
    expect(api.getUtxos).toHaveBeenCalledTimes(1);
  });

  it("waits for the wallet to catch up when too little is left", async () => {
    const api = wallet([utxo("h1", 400)], [utxo("h1", 400)], [utxo("h2", 390)]);
    expect(await hashes(freshPayer(api, chain(utxo("h2", 390)), { timeoutMs: 5_000, everyMs: 1 }))).toEqual(["h2"]);
  });

  it("waits for what a deposit needs, then makes do with what there is", async () => {
    const api = wallet([utxo("i1", 30), utxo("i2", 400)]);
    expect(await hashes(freshPayer(api, chain(utxo("i1", 30)), { ...fast, enough: 100_000_000n }))).toEqual(["i1"]);
    expect(api.getUtxos.mock.calls.length).toBeGreaterThan(1);
  });

  it("says so when the wallet never catches up", async () => {
    const error = await freshPayer(wallet([utxo("j1", 400), utxo("j2", 2)]), chain(utxo("j2", 2)), fast).getUtxos().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(WalletBehindError);
    const wrapped = Object.assign(new Error("reading the payer wallet failed", { cause: error }), { code: "WALLET_FAILED" });
    expect(describeTxError(wrapped, "Lace")).toMatch(/Lace todavía no muestra/);
  });

  it("takes the wallet at its word when the chain cannot be read", async () => {
    const down = { fetchAddressUTxOs: async () => Promise.reject(new Error("down")) };
    expect(await hashes(freshPayer(wallet([utxo("k1", 400)]), down, fast))).toEqual(["k1"]);
  });

  it("does not reuse what this page just sent, before its block", async () => {
    const told = vi.fn();
    const stop = onSpent(told);
    markSpent([{ txHash: "l1", outputIndex: 0 }]);
    stop();
    expect(told).toHaveBeenCalledTimes(1);
    const both = [utxo("l1", 400), utxo("l2", 400)];
    expect(await hashes(freshPayer(wallet(both), chain(...both), fast))).toEqual(["l2"]);
  });

  it("releases a held input once its transaction has expired", async () => {
    markSpent([{ txHash: "m1", outputIndex: 0 }], Date.now() - 5 * 60_000);
    expect(await hashes(freshPayer(wallet([utxo("m1", 400)]), chain(utxo("m1", 400)), fast))).toEqual(["m1"]);
  });
});

describe("chainBalance", () => {
  it("adds up the wallet's addresses, each once", async () => {
    const reader = chain(utxo("n1", 5), utxo("n2", 7, "addr_b"));
    expect(await chainBalance(reader, ["addr_a", "addr_b", "addr_a"])).toBe(12_000_000n);
  });

  it("gives up on a wallet with many addresses", async () => {
    expect(await chainBalance(chain(), ["1", "2", "3", "4", "5", "6"])).toBeNull();
  });
});
