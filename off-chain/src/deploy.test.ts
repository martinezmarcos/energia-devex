import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { deserializeAddress, type UTxO } from "@meshsdk/core";
import { describe, expect, it, vi } from "vitest";

import {
  assertCompatible,
  type DeployChain,
  type DeploymentRecord,
  type DeployStep,
  deploySecrets,
  missingSteps,
  readDeployment,
  redact,
  referenceLockAddress,
  runDeploy,
  settingsDeploymentOf,
  type SettingsRecord,
  type StepRunner,
  verifyStep,
  writeDeployment,
} from "./deploy.js";
import { settingsRefFor } from "./settings.js";

const DEPLOYER = "addr_test1vpz5w8dkqx8tc6vk7rgrsv0dn94wfzl5tvzqcemk3k7tqqsxhvvzj";
const H = (c: string) => c.repeat(64);
const LOCK = referenceLockAddress(0);

const SETTINGS: SettingsRecord = {
  policyId: "",
  tokenName: "",
  address: "",
  seedUtxo: { txHash: H("1"), outputIndex: 0 },
  authKeyHash: "a".repeat(56),
  applyDelay: 0,
  params: {
    feeBps: 25,
    feeAddress: DEPLOYER,
    maxDurationMs: 7_776_000_000,
    currencies: [{ policy: "", name: "", feeMin: "2000000" }],
  },
  txHash: H("2"),
  submittedAt: "2026-12-10T00:00:00.000Z",
};
const REF = settingsRefFor(settingsDeploymentOf(SETTINGS), 0);
Object.assign(SETTINGS, { policyId: REF.policyId, tokenName: REF.tokenName, address: REF.address });

const COFI = {
  scriptHash: "c".repeat(56),
  address: "addr_test1cofi",
  referenceScript: { txHash: H("3"), outputIndex: 0, address: LOCK },
  submittedAt: "2026-12-10T00:00:00.000Z",
};
const TEST_TOKEN = {
  name: "tUSD" as const,
  policyId: "d".repeat(56),
  assetName: "74555344",
  unit: `${"d".repeat(56)}74555344`,
  decimals: 6,
  script: "8200581c",
  minted: "1000000000000",
  txHash: H("4"),
  submittedAt: "2026-12-10T00:00:00.000Z",
};

const empty = (): DeploymentRecord => ({
  version: 1,
  network: "devnet",
  networkId: 0,
  updatedAt: "2026-12-10T00:00:00.000Z",
  deployer: { address: DEPLOYER, keyHash: "a".repeat(56) },
});
const full = (): DeploymentRecord => ({
  ...empty(),
  settings: SETTINGS,
  cofi: COFI,
  testToken: TEST_TOKEN,
});

const utxo = (txHash: string, outputIndex: number, out: Partial<UTxO["output"]>): UTxO => ({
  input: { txHash, outputIndex },
  output: { address: LOCK, amount: [{ unit: "lovelace", quantity: "1000000" }], ...out },
});

/** A chain holding exactly what `full()` records. */
const fullChain = (): DeployChain => ({
  fetchAddressUTxOs: async (address: string, asset?: string) =>
    address === REF.address && asset === REF.policyId + REF.tokenName
      ? [utxo(H("2"), 0, { address, plutusData: "d87980" })]
      : [],
  fetchUTxOs: async (hash: string) => {
    if (hash === H("3")) return [utxo(hash, 0, { address: LOCK, scriptHash: COFI.scriptHash })];
    if (hash === H("4")) return [utxo(hash, 0, { address: DEPLOYER })];
    return [];
  },
});
const emptyChain = (): DeployChain => ({
  fetchAddressUTxOs: async () => [],
  fetchUTxOs: async () => [],
});

const tmpFile = () => join(mkdtempSync(join(tmpdir(), "cofi-deploy-")), "nested", "devnet.json");
const noWait = async () => {};
const noResubmit = async () => {
  throw new Error("nothing should be sent again");
};

describe("missingSteps", () => {
  it("lists the steps missing from the record, in order", () => {
    expect(missingSteps(empty())).toEqual(["settings", "cofi", "testToken"]);
    expect(missingSteps(full())).toEqual([]);
    expect(missingSteps({ ...empty(), settings: SETTINGS })).toEqual(["cofi", "testToken"]);
  });
});

describe("readDeployment", () => {
  const write = (text: string) => {
    const path = tmpFile().replace("nested", "");
    writeFileSync(path, text);
    return path;
  };

  it("is null without a file", () => {
    expect(readDeployment(tmpFile())).toBeNull();
  });

  it("refuses another version, an unknown network and broken JSON", () => {
    expect(() => readDeployment(write(JSON.stringify({ ...empty(), version: 2 })))).toThrow(
      /version 2/,
    );
    expect(() => readDeployment(write(JSON.stringify({ ...empty(), network: "mainnet" })))).toThrow(
      /mainnet/,
    );
    expect(() => readDeployment(write("{ not json"))).toThrow(/not valid JSON/);
  });

  it("refuses a malformed pending entry", () => {
    const entry = { txHash: H("5"), cbor: "84a5", savedAt: "", patch: {} };
    const withPending = (e: object) => write(JSON.stringify({ ...empty(), pending: { cofi: e } }));
    expect(readDeployment(withPending(entry))!.pending!.cofi).toEqual(entry);
    expect(() => readDeployment(withPending({ ...entry, cbor: undefined }))).toThrow(
      /malformed pending entry "cofi"/,
    );
    expect(() => readDeployment(withPending({ ...entry, txHash: "abc" }))).toThrow(/malformed/);
  });
});

describe("writeDeployment", () => {
  it("creates the directory, ends in a newline, leaves no .tmp and keeps unknown keys", () => {
    const path = tmpFile();
    const record = { ...full(), demo: { wallets: ["a", "b"] } };
    writeDeployment(path, record);
    const text = readFileSync(path, "utf-8");
    expect(text.endsWith("}\n")).toBe(true);
    expect(existsSync(`${path}.tmp`)).toBe(false);
    expect(readDeployment(path)).toEqual(record);
  });
});

describe("assertCompatible", () => {
  const expected = { network: "devnet" as const, deployerAddress: DEPLOYER };

  it("refuses another network, another deployer and a changed cofi", () => {
    expect(() => assertCompatible(full(), { ...expected, network: "preprod" })).toThrow(
      /for devnet, not preprod/,
    );
    expect(() =>
      assertCompatible(full(), { ...expected, deployerAddress: "addr_test1other" }),
    ).toThrow(/deployer/);
    expect(() =>
      assertCompatible(full(), { ...expected, cofiScriptHash: "e".repeat(56) }),
    ).toThrow(/validator changed after the deploy/);
  });

  it("accepts a matching record", () => {
    expect(() =>
      assertCompatible(full(), { ...expected, cofiScriptHash: COFI.scriptHash }),
    ).not.toThrow();
    expect(() => assertCompatible(empty(), { ...expected, cofiScriptHash: "x" })).not.toThrow();
  });
});

describe("verifyStep", () => {
  it("finds the Settings UTxO holding the NFT and a datum", async () => {
    await expect(verifyStep("settings", full(), fullChain(), noWait)).resolves.toBeUndefined();
  });

  it("waits for the transaction once, then refuses a step missing on chain", async () => {
    const wait = vi.fn(noWait);
    await expect(verifyStep("settings", full(), emptyChain(), wait)).rejects.toThrow(
      /settings step .* is not on devnet/,
    );
    expect(wait).toHaveBeenCalledTimes(1);
    expect(wait).toHaveBeenCalledWith(SETTINGS.txHash);
  });

  it("refuses a reference script with another hash", async () => {
    const record = { ...full(), cofi: { ...COFI, scriptHash: "f".repeat(56) } };
    await expect(verifyStep("cofi", record, fullChain(), noWait)).rejects.toThrow(/cofi step/);
  });

  it("refuses a mint transaction that is not on chain", async () => {
    await expect(verifyStep("testToken", full(), emptyChain(), noWait)).rejects.toThrow(
      /testToken step/,
    );
  });
});

/** A signed transaction whose CBOR is its hash behind a marker. */
function fakeTx(txHash: string, onSubmit: () => void = () => {}) {
  return {
    txHash,
    signedTx: `84a5${txHash}`,
    validity: undefined,
    submit: vi.fn(async function (this: unknown) {
      onSubmit();
      return this;
    }),
  } as unknown as Awaited<ReturnType<StepRunner>>["tx"];
}

/** Fake runners that return their own block, and record the order they were built and sent in. */
function fakeRunners(fail?: DeployStep) {
  const calls: DeployStep[] = [];
  const submits: DeployStep[] = [];
  const hashes: Record<DeployStep, string> = { settings: H("2"), cofi: H("3"), testToken: H("4") };
  const runner =
    (step: DeployStep, patch: Partial<DeploymentRecord>): StepRunner =>
    async () => {
      calls.push(step);
      if (step === fail) throw new Error(`${step} failed`);
      return { tx: fakeTx(hashes[step], () => submits.push(step)), patch };
    };
  return {
    calls,
    submits,
    runners: {
      settings: runner("settings", { settings: SETTINGS }),
      cofi: runner("cofi", { cofi: COFI }),
      testToken: runner("testToken", { testToken: TEST_TOKEN }),
    },
  };
}

describe("runDeploy", () => {
  const later = () => new Date("2026-12-11T00:00:00.000Z");

  it("runs nothing and leaves the file byte for byte when every step is on chain", async () => {
    const path = tmpFile();
    writeDeployment(path, { ...full(), demo: { kept: true } });
    const before = readFileSync(path);
    const { calls, runners } = fakeRunners();
    const lines: string[] = [];
    const result = await runDeploy({
      path,
      record: readDeployment(path)!,
      runners,
      chain: fullChain(),
      wait: noWait,
      resubmit: noResubmit,
      now: later,
      log: (l) => lines.push(l),
    });
    expect(result.ran).toEqual([]);
    expect(calls).toEqual([]);
    expect(readFileSync(path).equals(before)).toBe(true);
    expect(lines).toContain("Nothing to deploy: every step is recorded and on chain.");
  });

  it("runs every step in order on an empty record and records each one", async () => {
    const path = tmpFile();
    const { calls, runners } = fakeRunners();
    const result = await runDeploy({
      path,
      record: empty(),
      runners,
      chain: emptyChain(),
      wait: noWait,
      resubmit: noResubmit,
      now: later,
    });
    expect(result.ran).toEqual(["settings", "cofi", "testToken"]);
    expect(calls).toEqual(["settings", "cofi", "testToken"]);
    const written = readDeployment(path)!;
    expect(written).toEqual({ ...full(), updatedAt: later().toISOString() });
  });

  it("keeps the steps before a failure and resumes after it", async () => {
    const path = tmpFile();
    const failing = fakeRunners("cofi");
    await expect(
      runDeploy({ path, record: empty(), runners: failing.runners, chain: emptyChain(), wait: noWait, resubmit: noResubmit }),
    ).rejects.toThrow(/cofi failed/);
    const afterFailure = readDeployment(path)!;
    expect(afterFailure.settings).toEqual(SETTINGS);
    expect(afterFailure.cofi).toBeUndefined();

    // The Settings is on chain now; cofi and the mint are not.
    const chain: DeployChain = {
      fetchAddressUTxOs: fullChain().fetchAddressUTxOs,
      fetchUTxOs: async () => [],
    };
    const wait = vi.fn(noWait);
    const healthy = fakeRunners();
    const result = await runDeploy({
      path,
      record: afterFailure,
      runners: healthy.runners,
      chain,
      wait,
      resubmit: noResubmit,
    });
    expect(result.ran).toEqual(["cofi", "testToken"]);
    expect(healthy.calls).toEqual(["cofi", "testToken"]);
    // The Settings was found without waiting; only the two new transactions were waited for.
    expect(wait.mock.calls).toEqual([[H("3")], [H("4")]]);
    expect(readDeployment(path)!.testToken).toEqual(TEST_TOKEN);
  });

  it("changes updatedAt only when a step runs", async () => {
    const path = tmpFile();
    const start = { ...empty(), settings: SETTINGS, cofi: COFI };
    writeDeployment(path, start);
    const ran = await runDeploy({
      path,
      record: start,
      runners: fakeRunners().runners,
      chain: fullChain(),
      wait: noWait,
      resubmit: noResubmit,
      now: later,
    });
    expect(ran.record.updatedAt).toBe(later().toISOString());

    const again = await runDeploy({
      path,
      record: readDeployment(path)!,
      runners: fakeRunners().runners,
      chain: fullChain(),
      wait: noWait,
      resubmit: noResubmit,
      now: () => new Date("2027-01-01T00:00:00.000Z"),
    });
    expect(again.record.updatedAt).toBe(later().toISOString());
    expect(readDeployment(path)!.updatedAt).toBe(later().toISOString());
  });

  it("refuses a recorded step missing on chain and names the file", async () => {
    const path = tmpFile();
    const { calls, runners } = fakeRunners();
    await expect(
      runDeploy({ path, record: full(), runners, chain: emptyChain(), wait: noWait, resubmit: noResubmit }),
    ).rejects.toThrow(path);
    expect(calls).toEqual([]);
    expect(existsSync(path)).toBe(false);
  });

  it("saves each step as pending, with its signed transaction, before submitting it", async () => {
    const path = tmpFile();
    const seen: unknown[] = [];
    const runners = fakeRunners().runners;
    const testToken = runners.testToken;
    runners.testToken = async (record) => {
      const built = await testToken(record);
      const submit = built.tx.submit;
      built.tx.submit = vi.fn(async () => {
        seen.push(readDeployment(path));
        return submit();
      }) as typeof submit;
      return built;
    };
    await runDeploy({ path, record: empty(), runners, chain: emptyChain(), wait: noWait, resubmit: noResubmit });
    const atSubmit = seen[0] as DeploymentRecord;
    expect(atSubmit.testToken).toBeUndefined();
    expect(atSubmit.pending!.testToken).toMatchObject({
      txHash: H("4"),
      cbor: `84a5${H("4")}`,
      patch: { testToken: TEST_TOKEN },
    });
    const done = readFileSync(path, "utf-8");
    expect(done).not.toContain("pending");
  });

  it("does not send a step again when the save after its submit failed", async () => {
    const path = tmpFile();
    const first = fakeRunners();
    // The write that confirms testToken fails; nothing is written then.
    const failingWrite = (p: string, r: DeploymentRecord) => {
      if (r.testToken !== undefined) throw new Error("disk full");
      writeDeployment(p, r);
    };
    await expect(
      runDeploy({
        path,
        record: empty(),
        runners: first.runners,
        chain: emptyChain(),
        wait: noWait,
        resubmit: noResubmit,
        write: failingWrite,
      }),
    ).rejects.toThrow(/disk full/);
    expect(first.submits).toEqual(["settings", "cofi", "testToken"]);
    const halfway = readDeployment(path)!;
    expect(halfway.testToken).toBeUndefined();
    expect(halfway.pending!.testToken!.txHash).toBe(H("4"));

    // The mint is on chain: the next run confirms it without building or sending anything.
    const resubmit = vi.fn(noResubmit);
    const second = fakeRunners();
    const lines: string[] = [];
    const result = await runDeploy({
      path,
      record: halfway,
      runners: second.runners,
      chain: fullChain(),
      wait: noWait,
      resubmit,
      log: (l) => lines.push(l),
    });
    expect(second.calls).toEqual([]);
    expect(second.submits).toEqual([]);
    expect(resubmit).not.toHaveBeenCalled();
    expect(result.ran).toEqual(["testToken"]);
    expect(lines).toContain(`testToken: pending tx ${H("4")} found on chain.`);
    const written = readDeployment(path)!;
    expect(written.testToken).toEqual(TEST_TOKEN);
    expect(written.pending).toBeUndefined();
  });

  it("sends a pending step that never reached the network again, byte for byte", async () => {
    const path = tmpFile();
    const entry = { txHash: H("2"), cbor: "84a5beef", savedAt: "", patch: { settings: SETTINGS } };
    const resubmit = vi.fn(async () => {});
    const { calls, runners } = fakeRunners();
    const result = await runDeploy({
      path,
      record: { ...empty(), pending: { settings: entry } },
      runners,
      chain: emptyChain(),
      wait: noWait,
      resubmit,
    });
    expect(resubmit.mock.calls).toEqual([["84a5beef"]]);
    expect(calls).toEqual(["cofi", "testToken"]);
    expect(result.ran).toEqual(["settings", "cofi", "testToken"]);
    expect(readDeployment(path)).toMatchObject({ ...full(), updatedAt: expect.any(String) });
  });

  it("stops before building anything when the network refuses a pending step", async () => {
    const path = tmpFile();
    const entry = { txHash: H("2"), cbor: "84a5beef", savedAt: "", patch: { settings: SETTINGS } };
    const start = { ...empty(), pending: { settings: entry } };
    writeDeployment(path, start);
    const refused = Object.assign(new Error("BadInputsUTxO"), { code: "REJECTED" });
    const { calls, runners } = fakeRunners();
    await expect(
      runDeploy({
        path,
        record: start,
        runners,
        chain: emptyChain(),
        wait: async () => {
          throw new Error("timeout");
        },
        resubmit: async () => {
          throw refused;
        },
      }),
    ).rejects.toThrow(new RegExp(`settings transaction ${H("2")}.*BadInputsUTxO.*Nothing was rebuilt.*${path.replace(/\\/g, "\\\\")}`));
    expect(calls).toEqual([]);
    expect(readDeployment(path)!.pending!.settings).toEqual(entry);
  });

  it("leaves the demo's pending entries alone", async () => {
    const path = tmpFile();
    const demoEntry = { txHash: H("9"), cbor: "84a5", savedAt: "", patch: { demo: {} } };
    const resubmit = vi.fn(async () => {});
    await runDeploy({
      path,
      record: { ...empty(), pending: { "main agreement": demoEntry } },
      runners: fakeRunners().runners,
      chain: emptyChain(),
      wait: noWait,
      resubmit,
    });
    expect(resubmit).not.toHaveBeenCalled();
    const written = readDeployment(path)!;
    expect(written.pending).toEqual({ "main agreement": demoEntry });
    expect(written.testToken).toEqual(TEST_TOKEN);
  });
});

describe("referenceLockAddress", () => {
  it("is a stable testnet script address", () => {
    const address = referenceLockAddress(0);
    expect(address).toBe(referenceLockAddress(0));
    expect(address).toBe("addr_test1wpfdc02rkmfyvh5kzzwwwk4kr2l9a8qa3g7feehl3ga022qez7f2d");
    expect(address.startsWith("addr_test1")).toBe(true);
    expect(deserializeAddress(address).scriptHash).not.toBe("");
  });
});

describe("deploySecrets", () => {
  it("lists the keys and the whole mnemonic, as written and normalized, never single words", () => {
    expect(
      deploySecrets({
        DEMETER_API_KEY: " dmtrkey ",
        KOIOS_API_KEY: "koioskey",
        MNEMONIC: "  abandon  ability\nable  ",
      }),
    ).toEqual(["dmtrkey", "koioskey", "abandon  ability\nable", "abandon ability able"]);
  });

  it("drops empty values and repeats", () => {
    expect(deploySecrets({ MNEMONIC: "abandon ability able" })).toEqual(["abandon ability able"]);
    expect(deploySecrets({ DEMETER_API_KEY: "", KOIOS_API_KEY: "  " })).toEqual([]);
  });
});

describe("redact", () => {
  it("hides the key in a Demeter URL and the whole mnemonic, and keeps the rest", () => {
    const key = "dmtr_utxo1abcdef";
    const mnemonic = "abandon ability able about above absent";
    const secrets = deploySecrets({ DEMETER_API_KEY: key, MNEMONIC: mnemonic });
    const text = `GET https://${key}.cardano-preprod.blockfrost-m1.dmtr.host/api/v0 failed; words: ${mnemonic}; also ability`;
    const out = redact(text, secrets);
    expect(out).toBe(
      "GET https://[redacted].cardano-preprod.blockfrost-m1.dmtr.host/api/v0 failed; words: [redacted]; also ability",
    );
    expect(out).not.toContain(key);
  });

  it("leaves the deploy's own text alone when the mnemonic shares words with it", () => {
    const secrets = deploySecrets({ MNEMONIC: "already found abandon ability face fade" });
    const line = "settings: already deployed, found on chain.";
    expect(redact(line, secrets)).toBe(line);
    const hash = "face0fade0decade";
    expect(redact(`tx ${hash}`, secrets)).toBe(`tx ${hash}`);
  });

  it("hides a mnemonic written with line breaks or double spaces in its single-space form", () => {
    const secrets = deploySecrets({ MNEMONIC: "abandon\nability  able\tabout" });
    expect(redact("mnemonic: abandon ability able about.", secrets)).toBe("mnemonic: [redacted].");
  });
});
