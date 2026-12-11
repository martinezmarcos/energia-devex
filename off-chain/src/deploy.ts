import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  type IFetcher,
  type MeshWallet,
  type NativeScript,
  type NetworkInput,
  output,
  outputOf,
  serializeNativeScript,
  TxBuilder,
} from "@meshsdk/core";

import { addressToBech32, cofiScript } from "./agreements.js";
import { launchCofiSettings } from "./cofi.js";
import { hasBundledBlueprint, LANGUAGE_VERSION } from "./blueprint.js";
import type { ChainProvider } from "./node.js";
import { findSettingsUtxo, type SettingsDeployment, settingsRefFor } from "./settings.js";
import {
  demoCofiParams,
  mintTestToken,
  parseTokenAmount,
  TUSD_NAME,
  testTokenFor,
} from "./test-token.js";

// The deploy of the cofi protocol to a public network or a devnet
// (spec/cofi.md §9.7): launch the protocol Settings, publish cofi as a
// reference script, mint tUSD, and record each step in
// deployments/<network>.json. The file is the record of what is done and the
// chain is the check: a recorded step is verified, never sent again.
//
// Node only (it writes files). Not exported from ./index.ts; the entry point
// is ./deploy-cli.ts.

export const DEPLOYMENT_VERSION = 1;

export type DeployTarget = "preprod" | "devnet";

export const DEPLOY_STEPS = ["settings", "cofi", "testToken"] as const;
export type DeployStep = (typeof DEPLOY_STEPS)[number];

/** tUSD minted to the deployer by the `testToken` step: 1,000,000 tUSD. */
export const DEPLOY_TUSD_SUPPLY = parseTokenAmount("1000000");

export type SettingsRecord = {
  policyId: string;
  tokenName: string;
  address: string;
  seedUtxo: { txHash: string; outputIndex: number };
  authKeyHash: string;
  applyDelay: number;
  params: {
    feeBps: number;
    feeAddress: string;
    maxDurationMs: number;
    currencies: { policy: string; name: string; feeMin: string }[];
  };
  txHash: string;
  submittedAt: string;
};

export type CofiRecord = {
  scriptHash: string;
  address: string;
  referenceScript: { txHash: string; outputIndex: number; address: string };
  submittedAt: string;
};

export type TestTokenRecord = {
  name: "tUSD";
  policyId: string;
  assetName: string;
  unit: string;
  decimals: number;
  script: string;
  minted: string;
  txHash: string;
  submittedAt: string;
};

export type DeploymentRecord = {
  version: 1;
  network: DeployTarget;
  networkId: 0 | 1;
  updatedAt: string;
  deployer: { address: string; keyHash: string };
  settings?: SettingsRecord;
  cofi?: CofiRecord;
  testToken?: TestTokenRecord;
  /** Keys written by other tools (e.g. the demo setup); kept as they are. */
  [key: string]: unknown;
};

const TARGETS: readonly string[] = ["preprod", "devnet"];

/** deployments/<target>.json, relative to the off-chain component by default. */
export function deploymentPath(target: DeployTarget, dir = "../deployments"): string {
  return join(dir, `${target}.json`);
}

/** The deployment file, or null if there is none. Throws on a file this version cannot read. */
export function readDeployment(path: string): DeploymentRecord | null {
  if (!existsSync(path)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf-8"));
  } catch (err) {
    throw new Error(`${path} is not valid JSON (${(err as Error).message}). Fix or move it.`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${path} is not a deployment record.`);
  }
  const record = parsed as Record<string, unknown>;
  if (record.version !== DEPLOYMENT_VERSION) {
    throw new Error(
      `${path} has version ${JSON.stringify(record.version)}; this deploy reads version ${DEPLOYMENT_VERSION}.`,
    );
  }
  if (typeof record.network !== "string" || !TARGETS.includes(record.network)) {
    throw new Error(
      `${path} is for network ${JSON.stringify(record.network)}; expected one of ${TARGETS.join(", ")}.`,
    );
  }
  return record as DeploymentRecord;
}

/** Write the record atomically: to `<path>.tmp`, then rename. */
export function writeDeployment(path: string, record: DeploymentRecord): void {
  mkdirSync(join(path, ".."), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`);
  renameSync(tmp, path);
}

/** The steps not in the record yet, in deploy order. */
export function pendingSteps(record: DeploymentRecord): DeployStep[] {
  return DEPLOY_STEPS.filter((step) => record[step] === undefined);
}

/**
 * Check, before any transaction, that the record belongs to this deploy: the
 * target network, the deployer's address and, once cofi is recorded, the cofi
 * hash derived from the current blueprint.
 */
export function assertCompatible(
  record: DeploymentRecord,
  expected: { network: DeployTarget; deployerAddress: string; cofiScriptHash?: string },
): void {
  if (record.network !== expected.network) {
    throw new Error(
      `The deployment file is for ${record.network}, not ${expected.network}. ` +
        `Deploy to ${record.network}, or use deployments/${expected.network}.json.`,
    );
  }
  if (record.deployer.address !== expected.deployerAddress) {
    throw new Error(
      `The deployment file was written by deployer ${record.deployer.address}, but MNEMONIC ` +
        `is the wallet of ${expected.deployerAddress}. Use the deployer's MNEMONIC.`,
    );
  }
  if (
    expected.cofiScriptHash !== undefined &&
    record.cofi !== undefined &&
    record.cofi.scriptHash !== expected.cofiScriptHash
  ) {
    throw new Error(
      `The cofi validator changed after the deploy: the file records cofi ${record.cofi.scriptHash}, ` +
        `the current blueprint gives ${expected.cofiScriptHash}. A new cofi is a new address, and ` +
        "live agreements stay at the old one, so the deploy will not replace it. Build the " +
        "blueprint the deploy was made with, or start a new deployment file on purpose.",
    );
  }
}

/**
 * The address of the native script `any []`, which no transaction can
 * satisfy. The cofi reference script sits there forever (spec §11, decision 10).
 */
export function referenceLockAddress(networkId: 0 | 1): string {
  const never: NativeScript = { type: "any", scripts: [] };
  return serializeNativeScript(never, undefined, networkId).address;
}

/** The `SettingsDeployment` that re-derives the recorded Settings instance. */
export function settingsDeploymentOf(rec: SettingsRecord): SettingsDeployment {
  return {
    seedUtxo: { txHash: rec.seedUtxo.txHash, outputIndex: rec.seedUtxo.outputIndex },
    authKeyHash: rec.authKeyHash,
    applyDelay: rec.applyDelay,
  };
}

/** What the deploy reads from the chain to verify a recorded step. */
export type DeployChain = Pick<IFetcher, "fetchUTxOs" | "fetchAddressUTxOs">;

/** Whether the step's record is on chain; a provider error counts as not found. */
async function onChain(
  step: DeployStep,
  record: DeploymentRecord,
  chain: DeployChain,
): Promise<boolean> {
  try {
    if (step === "settings") {
      const ref = settingsRefFor(settingsDeploymentOf(record.settings!), record.networkId);
      return (await findSettingsUtxo(chain as IFetcher, ref)) !== undefined;
    }
    if (step === "cofi") {
      const { scriptHash, referenceScript: ref } = record.cofi!;
      const utxos = await chain.fetchUTxOs(ref.txHash, ref.outputIndex);
      return utxos.some(
        (u) =>
          u.input.outputIndex === ref.outputIndex &&
          u.output.scriptHash === scriptHash &&
          u.output.address === ref.address,
      );
    }
    return (await chain.fetchUTxOs(record.testToken!.txHash)).length > 0;
  } catch {
    return false;
  }
}

/** The transaction that made a recorded step. */
function stepTxHash(step: DeployStep, record: DeploymentRecord): string {
  if (step === "settings") return record.settings!.txHash;
  if (step === "cofi") return record.cofi!.referenceScript.txHash;
  return record.testToken!.txHash;
}

/**
 * Verify that a recorded step is on chain. If it is not found, wait for its
 * transaction (it may still be in flight) and look again. Throws if it is
 * still missing: the file belongs to another network or to a reset devnet.
 */
export async function verifyStep(
  step: DeployStep,
  record: DeploymentRecord,
  chain: DeployChain,
  wait: (txHash: string) => Promise<void>,
): Promise<void> {
  if (record[step] === undefined) throw new Error(`The ${step} step is not recorded`);
  if (await onChain(step, record, chain)) return;
  const txHash = stepTxHash(step, record);
  try {
    await wait(txHash);
  } catch {
    // Not confirmed in time: report it below.
  }
  if (await onChain(step, record, chain)) return;
  throw new Error(
    `The ${step} step recorded in the deployment file (tx ${txHash}) is not on ${record.network}. ` +
      "The file belongs to another network, or the devnet was reset. The deploy never replaces " +
      "a recorded step: point it at the right network, or move the file away to deploy anew.",
  );
}

/** Run one step: submit its transaction, `save` its record, then wait for it. */
export type StepRunner = (
  record: DeploymentRecord,
  save: (patch: Partial<DeploymentRecord>) => void,
) => Promise<void>;

/**
 * Verify the recorded steps, then run the pending ones in order. Each run step
 * is written to `path` as soon as `save` is called. When nothing runs, the
 * file is left untouched.
 */
export async function runDeploy(opts: {
  path: string;
  record: DeploymentRecord;
  runners: Record<DeployStep, StepRunner>;
  chain: DeployChain;
  wait: (txHash: string) => Promise<void>;
  now?: () => Date;
  log?: (line: string) => void;
}): Promise<{ record: DeploymentRecord; ran: DeployStep[] }> {
  const now = opts.now ?? (() => new Date());
  const log = opts.log ?? (() => {});
  let record = opts.record;

  for (const step of DEPLOY_STEPS) {
    if (record[step] === undefined) continue;
    try {
      await verifyStep(step, record, opts.chain, opts.wait);
    } catch (err) {
      throw new Error(`${(err as Error).message} File: ${opts.path}`);
    }
    log(`${step}: already deployed, found on chain.`);
  }

  const pending = pendingSteps(record);
  if (pending.length === 0) {
    log("Nothing to deploy: every step is recorded and on chain.");
    return { record, ran: [] };
  }

  const ran: DeployStep[] = [];
  for (const step of pending) {
    log(`${step}: deploying...`);
    const save = (patch: Partial<DeploymentRecord>) => {
      record = { ...record, ...patch, updatedAt: now().toISOString() };
      writeDeployment(opts.path, record);
    };
    await opts.runners[step](record, save);
    if (record[step] === undefined) throw new Error(`The ${step} step did not record itself`);
    ran.push(step);
    log(`${step}: done, tx ${stepTxHash(step, record)}.`);
  }
  return { record, ran };
}

/** The runners that submit the real transactions, signed and paid by `wallet`. */
export function chainRunners(ctx: {
  provider: ChainProvider;
  wallet: MeshWallet;
  network: NetworkInput;
  networkId: 0 | 1;
  deployerAddress: string;
  wait: (txHash: string) => Promise<void>;
}): Record<DeployStep, StepRunner> {
  const { provider, wallet, network, networkId, deployerAddress } = ctx;
  const input = { provider, wallet, network };
  const submittedAt = () => new Date().toISOString();

  const settings: StepRunner = async (_record, save) => {
    const testToken = testTokenFor(deployerAddress);
    const params = demoCofiParams({ feeAddress: deployerAddress, testToken });
    const { built, deployment } = await launchCofiSettings({ ...input, params, applyDelay: 0 });
    await built.sign();
    await built.submit();
    const ref = settingsRefFor(deployment, networkId);
    save({
      settings: {
        policyId: ref.policyId,
        tokenName: ref.tokenName,
        address: ref.address,
        seedUtxo: deployment.seedUtxo,
        authKeyHash: deployment.authKeyHash,
        applyDelay: deployment.applyDelay,
        params: {
          feeBps: params.feeBps,
          feeAddress: addressToBech32(params.feeAddress, networkId),
          maxDurationMs: params.maxDuration,
          currencies: params.currencies.map(({ currency, feeMin }) => ({
            policy: currency.policy,
            name: currency.name,
            feeMin: feeMin.toString(),
          })),
        },
        txHash: built.txHash,
        submittedAt: submittedAt(),
      },
    });
    await ctx.wait(built.txHash);
  };

  const cofi: StepRunner = async (record, save) => {
    if (!hasBundledBlueprint()) {
      throw new Error(
        "No blueprint was bundled: build the on-chain component (just build-on-chain), " +
          "then run npm run bundle-blueprint in off-chain/.",
      );
    }
    if (record.settings === undefined) throw new Error("Deploy the settings step first");
    const script = cofiScript(
      settingsRefFor(settingsDeploymentOf(record.settings), networkId),
      networkId,
    );
    const lock = referenceLockAddress(networkId);
    const built = await new TxBuilder({ network, provider }).build(
      [
        output({
          address: lock,
          value: {},
          scriptRef: { code: script.code, version: LANGUAGE_VERSION },
          label: "cofi-reference",
        }),
      ],
      { payer: wallet },
    );
    const { outputIndex } = outputOf(built, "cofi-reference");
    await built.sign();
    await built.submit();
    save({
      cofi: {
        scriptHash: script.policyId,
        address: script.address,
        referenceScript: { txHash: built.txHash, outputIndex, address: lock },
        submittedAt: submittedAt(),
      },
    });
    await ctx.wait(built.txHash);
  };

  const testToken: StepRunner = async (_record, save) => {
    const { built, token } = await mintTestToken({ ...input, quantity: DEPLOY_TUSD_SUPPLY });
    await built.sign();
    await built.submit();
    save({
      testToken: {
        name: TUSD_NAME,
        policyId: token.policyId,
        assetName: token.assetName,
        unit: token.unit,
        decimals: token.decimals,
        script: token.script,
        minted: DEPLOY_TUSD_SUPPLY.toString(),
        txHash: built.txHash,
        submittedAt: submittedAt(),
      },
    });
    await ctx.wait(built.txHash);
  };

  return { settings, cofi, testToken };
}

/**
 * The secrets the deploy must never print: the provider keys and the mnemonic,
 * as written and with its whitespace normalized. Only whole secrets: a single
 * mnemonic word also appears in ordinary text (and hex), and redacting it
 * there would reveal that it is in the mnemonic.
 */
export function deploySecrets(env: NodeJS.ProcessEnv): string[] {
  const mnemonic = (env.MNEMONIC ?? "").trim();
  const secrets = [
    (env.DEMETER_API_KEY ?? "").trim(),
    (env.KOIOS_API_KEY ?? "").trim(),
    mnemonic,
    mnemonic.split(/\s+/).join(" "),
  ].filter((s) => s !== "");
  return [...new Set(secrets)];
}

/** Replace every non-empty secret in `text` with [redacted], longest first. */
export function redact(text: string, secrets: string[]): string {
  return secrets
    .filter((s) => s !== "")
    .sort((a, b) => b.length - a.length)
    .reduce((out, secret) => out.split(secret).join("[redacted]"), text);
}
