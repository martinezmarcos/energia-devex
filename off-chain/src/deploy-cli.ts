import { cofiScript } from "./agreements.js";
import { hasBundledBlueprint } from "./contract.js";
import {
  assertCompatible,
  chainRunners,
  type DeploymentRecord,
  deploymentPath,
  DEPLOY_STEPS,
  type DeployTarget,
  readDeployment,
  redact,
  runDeploy,
  settingsDeploymentOf,
} from "./deploy.js";
import { createWalletFromEnv, loadEnv, resolveNetwork, waitForTx } from "./node.js";
import { paymentKeyHash, settingsRefFor } from "./settings.js";

// Deploy cofi (spec/cofi.md §9.7): `npx tsx src/deploy-cli.ts <preprod|devnet>`.
// Idempotent: a step recorded in ../deployments/<network>.json is verified on
// chain, never sent again. Never prints the mnemonic, a key or a provider URL.

const USAGE = "Usage: npx tsx src/deploy-cli.ts <preprod|devnet>";

/** Every secret the environment holds, for `redact`. */
function secrets(): string[] {
  const mnemonic = (process.env.MNEMONIC ?? "").trim();
  return [
    (process.env.DEMETER_API_KEY ?? "").trim(),
    (process.env.KOIOS_API_KEY ?? "").trim(),
    mnemonic,
    ...mnemonic.split(/\s+/).filter((word) => word.length >= 4),
  ];
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

async function main(args: string[]): Promise<void> {
  if (args.length !== 1 || (args[0] !== "preprod" && args[0] !== "devnet")) fail(USAGE);
  const target = args[0] as DeployTarget;

  if (!hasBundledBlueprint()) fail("Build the on-chain component first: just build-on-chain");

  const loaded = loadEnv();
  if (!loaded.ok) {
    fail(
      "Missing configuration (set it in off-chain/.env.local, see off-chain/.env.example):\n" +
        loaded.missing.map((name) => `  - ${name}`).join("\n"),
    );
  }
  const env = loaded.env;
  if (target === "preprod") {
    if (env.provider.kind === "yaci") {
      fail(
        "A local devnet is configured (INDEXER_URL in ../.env). Stop it with " +
          "just -f devnet/Justfile clean, or deploy to it with: just -f off-chain/Justfile deploy devnet",
      );
    }
    if (env.network !== "preprod") {
      fail(`CARDANO_NETWORK is ${env.network}; the preprod deploy needs CARDANO_NETWORK=preprod.`);
    }
  } else if (env.provider.kind !== "yaci") {
    fail("No local devnet is configured (INDEXER_URL in ../.env). Start one: just -f devnet/Justfile dev");
  }

  const { wallet, provider } = await createWalletFromEnv(env);
  const network = await resolveNetwork(env, provider);
  const networkId = env.networkId;
  const deployerAddress = await wallet.getChangeAddress();
  const path = deploymentPath(target);

  const record: DeploymentRecord = readDeployment(path) ?? {
    version: 1,
    network: target,
    networkId,
    updatedAt: new Date().toISOString(),
    deployer: { address: deployerAddress, keyHash: paymentKeyHash(deployerAddress) },
  };
  const cofiScriptHash = record.settings
    ? cofiScript(settingsRefFor(settingsDeploymentOf(record.settings), networkId), networkId)
        .policyId
    : undefined;
  assertCompatible(record, { network: target, deployerAddress, cofiScriptHash });

  console.log(`Deploying cofi to ${target} as ${deployerAddress}`);
  const wait = (txHash: string) => waitForTx(provider, txHash, deployerAddress);
  const result = await runDeploy({
    path,
    record,
    runners: chainRunners({ provider, wallet, network, networkId, deployerAddress, wait }),
    chain: provider,
    wait,
    log: (line) => console.log(redact(line, secrets())),
  });

  const r = result.record;
  const tx = (hash: string) =>
    target === "preprod" ? `https://preprod.cardanoscan.io/transaction/${hash}` : hash;
  const lines = [
    "",
    `Network:   ${target}`,
    `Deployer:  ${r.deployer.address}`,
  ];
  if (r.settings) {
    lines.push(
      `Settings:  policy ${r.settings.policyId}`,
      `           at ${r.settings.address}`,
      `           tx ${tx(r.settings.txHash)}`,
    );
  }
  if (r.cofi) {
    const ref = r.cofi.referenceScript;
    lines.push(
      `cofi:      hash ${r.cofi.scriptHash}`,
      `           at ${r.cofi.address}`,
      `           reference script ${ref.txHash}#${ref.outputIndex} at ${ref.address}`,
      `           tx ${tx(ref.txHash)}`,
    );
  }
  if (r.testToken) {
    lines.push(
      `tUSD:      policy ${r.testToken.policyId}`,
      `           unit ${r.testToken.unit}`,
      `           tx ${tx(r.testToken.txHash)}`,
    );
  }
  const already = DEPLOY_STEPS.filter((s) => !result.ran.includes(s));
  lines.push(
    `Ran:       ${result.ran.join(", ") || "none"}`,
    `Already deployed: ${already.join(", ") || "none"}`,
    `Recorded in ${path}`,
  );
  console.log(redact(lines.join("\n"), secrets()));
}

main(process.argv.slice(2)).catch((err: unknown) => {
  const e = err as { stack?: string } | undefined;
  console.error(redact(String(e?.stack ?? err), secrets()));
  process.exit(1);
});
