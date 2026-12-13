import { describe, expect, it } from "vitest";

import { dropPending, loadPending, PENDING_KEY, type PendingStorage, savePending } from "./pendingSignatures";

// The kept requests' storage. Whether a kept request is still valid needs a
// real transaction: see multisigDeposit.test.ts.

const ID = "9".repeat(56);

function memory(initial?: string): PendingStorage & { data: Map<string, string> } {
  const data = new Map<string, string>(initial === undefined ? [] : [[PENDING_KEY, initial]]);
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v) };
}

describe("pending signing requests in storage", () => {
  it("keeps one request per agreement and party, and drops it", () => {
    const storage = memory();
    expect(loadPending(storage, ID, 0)).toBeUndefined();
    savePending(storage, ID, 0, { payload: "abc", createdAt: 1 });
    savePending(storage, ID, 1, { payload: "def", createdAt: 2 });
    savePending(storage, ID, 0, { payload: "ghi", createdAt: 3 });
    expect(loadPending(storage, ID, 0)).toEqual({ payload: "ghi", createdAt: 3 });
    expect(loadPending(storage, ID, 1)).toEqual({ payload: "def", createdAt: 2 });
    dropPending(storage, ID, 0);
    expect(loadPending(storage, ID, 0)).toBeUndefined();
    expect(loadPending(storage, ID, 1)).toEqual({ payload: "def", createdAt: 2 });
    expect(JSON.parse(storage.data.get(PENDING_KEY)!)).toEqual({ [`${ID}:1`]: { payload: "def", createdAt: 2 } });
  });

  it("reads corrupt storage as empty, and skips malformed entries", () => {
    for (const corrupt of ["not json", "[]", "null", "42", '"text"']) {
      expect(loadPending(memory(corrupt), ID, 0)).toBeUndefined();
    }
    const mixed = memory(
      JSON.stringify({
        [`${ID}:0`]: { payload: 5, createdAt: 1 },
        [`${ID}:1`]: { payload: "", createdAt: 1 },
        [`${ID}:2`]: { payload: "ok", createdAt: "yesterday" },
        [`${ID}:3`]: null,
        [`${ID}:4`]: { payload: "ok", createdAt: 7, extra: true },
      }),
    );
    expect([0, 1, 2, 3].map((ix) => loadPending(mixed, ID, ix))).toEqual([undefined, undefined, undefined, undefined]);
    expect(loadPending(mixed, ID, 4)).toEqual({ payload: "ok", createdAt: 7 });
    // Saving over corrupt storage starts afresh.
    const broken = memory("not json");
    savePending(broken, ID, 0, { payload: "abc", createdAt: 1 });
    expect(loadPending(broken, ID, 0)).toEqual({ payload: "abc", createdAt: 1 });
  });

  it("never throws when the browser refuses storage", () => {
    const refusing: PendingStorage = {
      getItem: () => {
        throw new Error("SecurityError");
      },
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
    };
    expect(loadPending(refusing, ID, 0)).toBeUndefined();
    expect(() => savePending(refusing, ID, 0, { payload: "abc", createdAt: 1 })).not.toThrow();
    expect(() => dropPending(refusing, ID, 0)).not.toThrow();
  });
});
