import type { BuiltTx } from "@meshsdk/core";
import { describe, expect, it, vi } from "vitest";

import type { Agreement } from "./agreements.js";
import { type KeeperContract, keeperMove, keeperRound, SETTLE_MARGIN_MS } from "./keeper.js";

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;

function agreement(id: string, deposited: boolean[], deadline: number): Agreement {
  return {
    datum: { agreementId: id, deadline, parties: deposited.map((d) => ({ deposited: d })) },
  } as unknown as Agreement;
}

const built = (hash: string) => ({ txHash: hash }) as BuiltTx;

describe("keeperMove", () => {
  it("settles a ready agreement and refunds an expired one", () => {
    expect(keeperMove(agreement("a", [true, true], NOW + HOUR), NOW)).toEqual({ kind: "settle" });
    expect(keeperMove(agreement("a", [true, false], NOW), NOW)).toEqual({ kind: "refund" });
    expect(keeperMove(agreement("a", [false, false], NOW - 1), NOW)).toEqual({ kind: "refund" });
    expect(keeperMove(agreement("a", [true, true], NOW), NOW)).toEqual({ kind: "refund" });
  });

  it("waits while shares are missing", () => {
    const move = keeperMove(agreement("a", [true, false, false], NOW + HOUR), NOW);
    expect(move).toMatchObject({ kind: "wait" });
    expect(move.kind === "wait" && move.reason).toMatch(/^1 of 3 shares reserved/);
  });

  it("does not settle too close to the deadline", () => {
    const ready = agreement("a", [true, true], NOW + SETTLE_MARGIN_MS);
    expect(keeperMove(ready, NOW)).toEqual({ kind: "settle" });
    expect(keeperMove(ready, NOW + 1)).toMatchObject({ kind: "wait", reason: expect.stringMatching(/too close/) });
    expect(keeperMove(ready, NOW + 1, 0)).toEqual({ kind: "settle" });
  });
});

function contractOf(agreements: Agreement[], overrides: Partial<KeeperContract> = {}) {
  const live = new Set(agreements.map((a) => a.datum.agreementId));
  const contract = {
    listAgreements: vi.fn(async () => agreements),
    fetchAgreement: vi.fn(async (id: string) => {
      if (!live.has(id)) throw new Error(`Agreement ${id} is not live at addr_test1...`);
      return agreements.find((a) => a.datum.agreementId === id)!;
    }),
    settle: vi.fn(async (id: string) => built(`settle-${id}`)),
    refund: vi.fn(async (id: string) => built(`refund-${id}`)),
    ...overrides,
  };
  return { contract, live };
}

describe("keeperRound", () => {
  const agreements = [
    agreement("ready", [true, true], NOW + HOUR),
    agreement("open", [false, false], NOW + HOUR),
    agreement("expired", [true, false], NOW - HOUR),
  ];

  it("settles and refunds what it can, one confirmed tx at a time", async () => {
    const { contract } = contractOf(agreements);
    const sent: string[] = [];
    const lines: string[] = [];
    const outcomes = await keeperRound({
      contract,
      now: async () => NOW,
      send: async (b) => {
        sent.push(b.txHash);
        return b.txHash;
      },
      log: (l) => lines.push(l),
    });
    expect(sent).toEqual(["settle-ready", "refund-expired"]);
    expect(contract.settle).toHaveBeenCalledWith("ready", NOW);
    expect(contract.refund).toHaveBeenCalledWith("expired", NOW);
    expect(outcomes).toEqual([
      { agreementId: "ready", result: "sent", kind: "settle", txHash: "settle-ready" },
      { agreementId: "open", result: "waiting", reason: expect.stringMatching(/^0 of 2/) },
      { agreementId: "expired", result: "sent", kind: "refund", txHash: "refund-expired" },
    ]);
    expect(lines).toHaveLength(3);
  });

  it("only reports in a dry run", async () => {
    const { contract } = contractOf(agreements);
    const send = vi.fn();
    const outcomes = await keeperRound({ contract, now: async () => NOW, send, dryRun: true });
    expect(send).not.toHaveBeenCalled();
    expect(contract.settle).not.toHaveBeenCalled();
    expect(contract.refund).not.toHaveBeenCalled();
    expect(outcomes.map((o) => o.result)).toEqual(["would-send", "waiting", "would-send"]);
  });

  it("looks at the clock again before each transaction", async () => {
    const { contract } = contractOf([agreement("ready", [true, true], NOW + HOUR)]);
    const times = [NOW, NOW + HOUR - 1];
    const send = vi.fn();
    const outcomes = await keeperRound({ contract, now: async () => times.shift()!, send });
    expect(send).not.toHaveBeenCalled();
    expect(outcomes).toEqual([{ agreementId: "ready", result: "waiting", reason: expect.stringMatching(/too close/) }]);
  });

  it("reports an agreement someone else closed first and goes on", async () => {
    const { contract, live } = contractOf(agreements);
    const outcomes = await keeperRound({
      contract,
      now: async () => NOW,
      send: async (b) => {
        if (b.txHash === "settle-ready") {
          live.delete("ready");
          throw new Error("BadInputsUTxO");
        }
        return b.txHash;
      },
    });
    expect(outcomes[0]).toEqual({ agreementId: "ready", result: "closed-by-other", kind: "settle" });
    expect(outcomes[2]).toMatchObject({ result: "sent", kind: "refund" });
  });

  it("reports a failure on a live agreement and goes on", async () => {
    const { contract } = contractOf(agreements, {
      settle: vi.fn(async () => {
        throw new Error("Insufficient funds\nlong details");
      }),
    });
    const outcomes = await keeperRound({ contract, now: async () => NOW, send: async (b) => b.txHash });
    expect(outcomes[0]).toEqual({ agreementId: "ready", result: "failed", kind: "settle", error: "Insufficient funds" });
    expect(outcomes[2]).toMatchObject({ result: "sent", kind: "refund" });
  });

  it("throws when the listing fails", async () => {
    const { contract } = contractOf([], {
      listAgreements: vi.fn(async () => {
        throw new Error("429");
      }),
    });
    await expect(keeperRound({ contract, now: async () => NOW, send: vi.fn() })).rejects.toThrow("429");
  });
});
