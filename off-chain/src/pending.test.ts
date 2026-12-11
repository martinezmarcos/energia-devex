import { describe, expect, it, vi } from "vitest";

import {
  type PendingTx,
  type PendingTxs,
  resumeStep,
  type SignedTx,
  sendStep,
  type StepChain,
  type StepStore,
} from "./pending.js";

type Rec = { pending?: PendingTxs; done?: string; other?: string };

const H = "a".repeat(64);

function memoryStore(initial: Rec, failWhen?: (next: Rec) => boolean) {
  let record = initial;
  const writes: Rec[] = [];
  const store: StepStore<Rec> = {
    current: () => record,
    save: (patch) => {
      const next = { ...record, ...patch };
      if (failWhen?.(next)) throw new Error("disk full");
      writes.push(structuredClone(next));
      record = next;
    },
  };
  return { store, writes };
}

function fakeTx(opts: { until?: number; submit?: () => Promise<void> } = {}): SignedTx {
  return {
    txHash: H,
    signedTx: "84a5cafe",
    validity: opts.until === undefined ? undefined : { until: opts.until },
    submit: vi.fn(opts.submit ?? (async () => {})),
  } as unknown as SignedTx;
}

function fakeChain(over: Partial<StepChain> = {}): StepChain {
  return {
    isOnChain: async () => false,
    resubmit: vi.fn(async () => {}),
    wait: vi.fn(async () => {}),
    now: () => new Date("2026-12-11T12:00:00.000Z"),
    ...over,
  };
}

const rejected = (message = "BadInputsUTxO") => Object.assign(new Error(message), { code: "REJECTED" });

describe("sendStep", () => {
  it("saves the entry before the submit, and the step only once it is on chain", async () => {
    const { store, writes } = memoryStore({ other: "kept" });
    let atSubmit: Rec | undefined;
    const tx = fakeTx({
      submit: async () => {
        atSubmit = structuredClone(store.current());
      },
    });
    await sendStep({ key: "step", tx, patch: { done: "yes" }, landsAt: ["addr1"], store, chain: fakeChain() });

    expect(atSubmit!.done).toBeUndefined();
    expect(atSubmit!.pending!.step).toEqual({
      txHash: H,
      cbor: "84a5cafe",
      savedAt: "2026-12-11T12:00:00.000Z",
      landsAt: ["addr1"],
      patch: { done: "yes" },
    });
    expect(writes).toHaveLength(2);
    expect(store.current()).toEqual({ other: "kept", done: "yes", pending: undefined });
  });

  it("keeps the other pending entries when it confirms its own", async () => {
    const other: PendingTx = { txHash: H, cbor: "00", savedAt: "", patch: {} };
    const { store } = memoryStore({ pending: { other } });
    await sendStep({ key: "step", tx: fakeTx(), patch: { done: "yes" }, store, chain: fakeChain() });
    expect(store.current().pending).toEqual({ other });
  });

  it("records the end of the transaction's validity", async () => {
    const { store, writes } = memoryStore({});
    const until = Date.parse("2026-12-11T12:15:00.000Z");
    await sendStep({ key: "step", tx: fakeTx({ until }), patch: {}, store, chain: fakeChain() });
    expect(writes[0]!.pending!.step!.validUntil).toBe("2026-12-11T12:15:00.000Z");
  });

  it("does not submit when the pending entry cannot be saved", async () => {
    const { store } = memoryStore({}, () => true);
    const tx = fakeTx();
    await expect(sendStep({ key: "step", tx, patch: {}, store, chain: fakeChain() })).rejects.toThrow(
      /disk full/,
    );
    expect(tx.submit).not.toHaveBeenCalled();
  });

  it("drops the entry when the network refuses the first submit, and keeps it when the outcome is unknown", async () => {
    const refused = memoryStore({});
    await expect(
      sendStep({
        key: "step",
        tx: fakeTx({ submit: async () => Promise.reject(rejected()) }),
        patch: { done: "yes" },
        store: refused.store,
        chain: fakeChain(),
      }),
    ).rejects.toThrow(/BadInputsUTxO/);
    expect(refused.store.current().pending).toBeUndefined();

    const unknown = memoryStore({});
    const lost = Object.assign(new Error("socket hang up"), { code: "SUBMIT_FAILED" });
    await expect(
      sendStep({
        key: "step",
        tx: fakeTx({ submit: async () => Promise.reject(lost) }),
        patch: { done: "yes" },
        store: unknown.store,
        chain: fakeChain(),
      }),
    ).rejects.toThrow(/socket hang up/);
    expect(unknown.store.current().pending!.step!.txHash).toBe(H);
  });

  it("keeps the entry, and writes nothing else, when the transaction is not seen in time", async () => {
    const { store } = memoryStore({});
    const chain = fakeChain({ wait: async () => Promise.reject(new Error("timeout")) });
    await expect(sendStep({ key: "step", tx: fakeTx(), patch: { done: "yes" }, store, chain })).rejects.toThrow(
      /timeout/,
    );
    expect(store.current().done).toBeUndefined();
    expect(store.current().pending!.step).toBeDefined();
  });

  it("refuses an unsigned transaction without writing", async () => {
    const { store, writes } = memoryStore({});
    const tx = { ...fakeTx(), signedTx: undefined } as unknown as SignedTx;
    await expect(sendStep({ key: "step", tx, patch: {}, store, chain: fakeChain() })).rejects.toThrow(
      /not signed/,
    );
    expect(writes).toEqual([]);
  });
});

describe("resumeStep", () => {
  const entry: PendingTx = {
    txHash: H,
    cbor: "84a5cafe",
    savedAt: "2026-12-11T11:00:00.000Z",
    validUntil: "2026-12-11T11:15:00.000Z",
    patch: { done: "yes" },
  };
  const start = (): Rec => ({ pending: { step: entry } });

  it("confirms a transaction that is on chain without sending anything", async () => {
    const { store } = memoryStore(start());
    const chain = fakeChain({ isOnChain: async () => true });
    await expect(resumeStep({ key: "step", store, chain })).resolves.toBe("found");
    expect(chain.resubmit).not.toHaveBeenCalled();
    expect(store.current()).toEqual({ done: "yes", pending: undefined });
  });

  it("sends exactly the saved transaction again when it is not on chain", async () => {
    const { store } = memoryStore(start());
    const chain = fakeChain();
    await expect(resumeStep({ key: "step", store, chain })).resolves.toBe("resent");
    expect(vi.mocked(chain.resubmit).mock.calls).toEqual([["84a5cafe"]]);
    expect(store.current().done).toBe("yes");
  });

  it("stops, names the step and the file, and rebuilds nothing when the network refuses it", async () => {
    const { store } = memoryStore(start());
    const chain = fakeChain({
      resubmit: async () => Promise.reject(rejected()),
      wait: async () => Promise.reject(new Error("timeout")),
    });
    const error = await resumeStep({ key: "step", store, chain, file: "deployments/devnet.json" }).catch(
      (e: Error) => e,
    );
    expect((error as Error).message).toMatch(
      new RegExp(
        `step transaction ${H}.*\\(it expired at 2026-12-11T11:15:00.000Z\\): BadInputsUTxO.*` +
          'Nothing was rebuilt.*pending\\["step"\\] from deployments/devnet.json',
      ),
    );
    expect(store.current()).toEqual(start());
  });

  it("confirms a refused transaction that lands anyway", async () => {
    const { store } = memoryStore(start());
    const chain = fakeChain({ resubmit: async () => Promise.reject(rejected()) });
    await expect(resumeStep({ key: "step", store, chain })).resolves.toBe("resent");
    expect(store.current().done).toBe("yes");
  });

  it("passes on any other error and keeps the entry for the next run", async () => {
    const { store } = memoryStore(start());
    const chain = fakeChain({ resubmit: async () => Promise.reject(new Error("503")) });
    await expect(resumeStep({ key: "step", store, chain })).rejects.toThrow(/503/);
    expect(store.current()).toEqual(start());
  });
});
