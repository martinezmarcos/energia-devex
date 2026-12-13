import { describe, expect, it } from "vitest";

import { dropSent, loadSent, saveSent, SENT_KEY, SENT_WAIT_MS } from "./sentActions";

const memory = (initial?: string) => {
  const map = new Map<string, string>(initial === undefined ? [] : [[SENT_KEY, initial]]);
  return { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v) };
};

describe("sentActions", () => {
  it("survives a reload until it lands or expires", () => {
    const storage = memory();
    const sent = { kind: "deposit", partyIx: 1, txHash: "ab", at: 1_000 } as const;
    saveSent(storage, "x", sent);
    expect(loadSent(storage, "x", 2_000)).toEqual(sent);
    expect(loadSent(storage, "y", 2_000)).toBeNull();
    expect(loadSent(storage, "x", 1_000 + SENT_WAIT_MS)).toBeNull();
    dropSent(storage, "x");
    expect(loadSent(storage, "x", 2_000)).toBeNull();
  });

  it("ignores a broken record", () => {
    for (const bad of ["{", "[]", '{"x":null}', '{"x":{"kind":"deposit","txHash":"ab","at":1}}']) {
      expect(loadSent(memory(bad), "x", 2)).toBeNull();
    }
  });
});
