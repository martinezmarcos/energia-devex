import type { UTxO } from "@meshsdk/core";
import { describe, expect, it, vi } from "vitest";

import { relativeTime } from "./AgreementList";
import { REFRESH_MS } from "./chain";
import {
  checkedFetcher,
  describeTxError,
  explorerTxUrl,
  koiosHolds,
  MAX_BACKOFF_MS,
  nextReadDelay,
} from "./cofiChain";

const UTXO = { input: { txHash: "a".repeat(64), outputIndex: 0 }, output: { address: "x", amount: [] } } as UTxO;
const http = (status: number) => JSON.stringify({ status, data: {} });

function provider(answers: { utxos: UTxO[]; get?: () => unknown; post?: () => unknown }) {
  return {
    fetchAddressUTxOs: vi.fn(async () => answers.utxos),
    get: vi.fn(async () => answers.get?.()),
    post: vi.fn(async () => answers.post?.()),
  };
}

describe("checkedFetcher", () => {
  it("trusts an answer with UTxOs", async () => {
    const p = provider({ utxos: [UTXO] });
    expect(await checkedFetcher(p, "demeter").fetchAddressUTxOs("addr")).toEqual([UTXO]);
    expect(p.get).not.toHaveBeenCalled();
  });

  it("confirms an empty answer, so a failed read is not taken for no agreements", async () => {
    const limited = provider({
      utxos: [],
      get: () => {
        throw http(429);
      },
    });
    await expect(checkedFetcher(limited, "demeter").fetchAddressUTxOs("addr")).rejects.toBe(http(429));

    const empty = provider({ utxos: [], get: () => [] });
    expect(await checkedFetcher(empty, "demeter").fetchAddressUTxOs("addr")).toEqual([]);

    const unused = provider({
      utxos: [],
      get: () => {
        throw http(404);
      },
    });
    expect(await checkedFetcher(unused, "demeter").fetchAddressUTxOs("addr")).toEqual([]);

    // A read of one asset is confirmed for that asset, not for the whole address.
    const asset = provider({ utxos: [], get: () => [] });
    expect(await checkedFetcher(asset, "demeter").fetchAddressUTxOs("addr", "ab01")).toEqual([]);
    expect(asset.get).toHaveBeenCalledWith("addresses/addr/utxos/ab01?count=1&page=1");

    const lost = provider({ utxos: [], get: () => [{ tx_hash: "a" }] });
    await expect(checkedFetcher(lost, "demeter").fetchAddressUTxOs("addr")).rejects.toThrow(/vuelve a probar/);
  });

  it("confirms with Koios's own endpoint", async () => {
    const p = provider({
      utxos: [],
      post: () => {
        throw http(503);
      },
    });
    await expect(checkedFetcher(p, "koios").fetchAddressUTxOs("addr")).rejects.toBe(http(503));
    expect(p.post).toHaveBeenCalledWith("address_info", { _addresses: ["addr"] });

    const empty = provider({ utxos: [], post: () => [{ utxo_set: [] }] });
    expect(await checkedFetcher(empty, "koios").fetchAddressUTxOs("addr")).toEqual([]);
  });

  it("does not take a Koios read that lost UTxOs for an empty address", async () => {
    const rows = [{ utxo_set: [{ asset_list: [{ policy_id: "ab".repeat(28), asset_name: "01" }] }] }];
    const lost = provider({ utxos: [], post: () => rows });
    await expect(checkedFetcher(lost, "koios").fetchAddressUTxOs("addr")).rejects.toThrow(/vuelve a probar/);
    await expect(checkedFetcher(lost, "koios").fetchAddressUTxOs("addr", "ab".repeat(28) + "01")).rejects.toThrow(
      /vuelve a probar/,
    );
    // UTxOs there, but none with the asset asked for: really none.
    expect(await checkedFetcher(lost, "koios").fetchAddressUTxOs("addr", "cd".repeat(28))).toEqual([]);
  });

  it("reads Koios's address_info rows", () => {
    expect(koiosHolds([])).toBe(false);
    expect(koiosHolds([{ utxo_set: [] }, null])).toBe(false);
    expect(koiosHolds([{ utxo_set: [{ asset_list: null }] }])).toBe(true);
    expect(koiosHolds([{ utxo_set: [{ asset_list: null }] }], "ab")).toBe(false);
  });
});

describe("nextReadDelay", () => {
  it("doubles after each failure, up to a ceiling", () => {
    expect(nextReadDelay(0)).toBe(REFRESH_MS);
    expect(nextReadDelay(1)).toBe(2 * REFRESH_MS);
    expect(nextReadDelay(2)).toBe(4 * REFRESH_MS);
    expect(nextReadDelay(10)).toBe(MAX_BACKOFF_MS);
  });
});

describe("describeTxError", () => {
  it("explains why the network did not take it, from the ledger's own reason", () => {
    const rejected = (cause: unknown) =>
      Object.assign(new Error("the ledger refused the transaction", { cause }), { code: "REJECTED" });
    expect(describeTxError(rejected("(BadInputsUTxO (fromList …))"), "Lace")).toMatch(/Lace todavía no se actualizó/);
    expect(describeTxError(rejected(new Error("OutsideValidityIntervalUTxO")), "Lace")).toMatch(/demasiado tiempo/);
    const other = describeTxError(rejected(undefined), "Lace");
    expect(other).toMatch(/no aceptó la transacción/);
    expect(other).not.toMatch(/ledger/);
  });

  it("tells the person what happened", () => {
    expect(describeTxError({ code: "SIGN_DECLINED" }, "Eternl")).toMatch(/Eternl no firmó/);
    expect(describeTxError({ code: 2, info: "user declined" }, "Lace")).toMatch(/Lace no firmó/);
    expect(describeTxError({ code: "INSUFFICIENT_FUNDS" }, "Eternl")).toMatch(/ADA suficiente/);
    expect(describeTxError(new Error("No UTxOs found in wallet"), "Eternl")).toMatch(/faucet/);
    expect(describeTxError(http(429), "Eternl")).toMatch(/429/);
    expect(describeTxError(new Error("boom"), "Eternl")).toBe("No se pudo crear el acuerdo: boom");
  });

  it("speaks of what the screen was doing", () => {
    const context = { failed: "No se pudo completar el paso", lowFunds: "Sin fondos para este paso." };
    expect(describeTxError(new Error("boom"), "Lace", context)).toBe("No se pudo completar el paso: boom");
    expect(describeTxError({ code: "INSUFFICIENT_FUNDS" }, "Lace", context)).toBe("Sin fondos para este paso.");
    expect(describeTxError({ code: "SIGN_DECLINED" }, "Lace", context)).toMatch(/Lace no firmó/);
  });
});

describe("explorerTxUrl and relativeTime", () => {
  it("link and describe times", () => {
    expect(explorerTxUrl("preprod", "ab")).toBe("https://preprod.cardanoscan.io/transaction/ab");
    const now = Date.UTC(2026, 0, 1);
    expect(relativeTime(now + 5 * 60_000, now)).toBe("en 5 min");
    expect(relativeTime(now + 3 * 3_600_000, now)).toBe("en 3 h");
    expect(relativeTime(now - 3 * 86_400_000, now)).toBe("hace 3 días");
  });
});
