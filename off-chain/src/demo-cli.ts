import { MeshWallet } from "@meshsdk/core";

import { cofiScript } from "./agreements.js";
import { hasBundledBlueprint } from "./blueprint.js";
import {
  DEMO_ROLES,
  DEMO_USAGE,
  type DemoAction,
  type DemoAddresses,
  type DemoRecord,
  describeDemo,
  parseDemoAction,
  PREPROD_DEMO_ADDRESSES,
  runDemo,
} from "./demo.js";
import {
  assertCompatible,
  deploymentPath,
  deploySecrets,
  readDeployment,
  redact,
  settingsDeploymentOf,
  writeDeployment,
} from "./deploy.js";
import { createWalletFromEnv, loadEnv, resolveNetwork, waitForTx } from "./node.js";
import { chainTime, settingsRefFor } from "./settings.js";
import { resubmitter } from "./pending.js";

// Prepare the demo (spec/cofi.md §9.8) on a deployed protocol:
// `npx tsx src/demo-cli.ts <preprod|devnet> [fund | main | refund [minutes]]`.
// Never prints a mnemonic, a key or a provider URL.

const secrets = () => [
  ...deploySecrets(process.env),
  ...deploySecrets({ MNEMONIC: process.env.DEMO_SPONSOR_MNEMONIC }),
];

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

/** The demo wallets: DEMO_<ROLE>_ADDRESS, or the team's test wallets. */
function demoAddresses(): DemoAddresses {
  const of = (role: keyof DemoAddresses) =>
    (process.env[`DEMO_${role.toUpperCase()}_ADDRESS`] ?? "").trim() || PREPROD_DEMO_ADDRESSES[role];
  return { sponsor: of("sponsor"), community: of("community"), supplier: of("supplier") };
}

function actionFrom(args: string[]): DemoAction | undefined {
  try {
    return parseDemoAction(args);
  } catch (err) {
    fail((err as Error).message);
  }
}

async function main([target, ...rest]: string[]): Promise<void> {
  if (target !== "preprod" && target !== "devnet") fail(DEMO_USAGE);
  const action = actionFrom(rest);
  if (!hasBundledBlueprint()) fail("Build the on-chain component first: just build-on-chain");

  const loaded = loadEnv();
  if (!loaded.ok) {
    fail(
      "Missing configuration (set it in off-chain/.env.local, see off-chain/.env.example):\n" +
        loaded.missing.map((name) => `  - ${name}`).join("\n"),
    );
  }
  const { env } = loaded;
  const onDevnet = env.provider.kind === "yaci";
  if (onDevnet !== (target === "devnet")) {
    fail(
      onDevnet
        ? "A local devnet is configured (INDEXER_URL in ../.env). Stop it first: just -f devnet/Justfile clean"
        : "No local devnet is configured (INDEXER_URL in ../.env). Start one: just -f devnet/Justfile dev",
    );
  }
  if (!onDevnet && env.network !== "preprod") {
    fail(`CARDANO_NETWORK is ${env.network}; the demo needs CARDANO_NETWORK=preprod.`);
  }

  const path = deploymentPath(target);
  const record = readDeployment(path) as DemoRecord | null;
  if (record?.settings === undefined) {
    fail(`The protocol is not deployed on ${target}: no Settings in ${path}. Run the deploy first.`);
  }

  const { wallet, provider } = await createWalletFromEnv(env);
  const { networkId } = env;
  const deployerAddress = await wallet.getChangeAddress();
  assertCompatible(record, {
    network: target,
    deployerAddress,
    cofiScriptHash: cofiScript(
      settingsRefFor(settingsDeploymentOf(record.settings), networkId),
      networkId,
    ).policyId,
  });

  const addresses = demoAddresses();
  let sponsorWallet: MeshWallet | undefined;
  const sponsorWords = (process.env.DEMO_SPONSOR_MNEMONIC ?? "").trim();
  if (sponsorWords !== "") {
    sponsorWallet = new MeshWallet({
      networkId,
      fetcher: provider,
      submitter: provider,
      key: { type: "mnemonic", words: sponsorWords.split(/\s+/) },
    });
    await sponsorWallet.init();
    if ((await sponsorWallet.getChangeAddress()) !== addresses.sponsor) {
      fail(`DEMO_SPONSOR_MNEMONIC is not the wallet of the sponsor, ${addresses.sponsor}.`);
    }
  }

  console.log(`Preparing the demo on ${target} as ${deployerAddress}`);
  const network = await resolveNetwork(env, provider);
  const ctx = {
    provider,
    wallet,
    deployerAddress,
    network,
    networkId,
    addresses,
    sponsorWallet,
    wait: (txHash: string, address?: string) => waitForTx(provider, txHash, address),
    // Koios has no `blocks/latest`: use a time the tip has surely passed.
    now: () =>
      env.provider.kind === "koios" ? Promise.resolve(Date.now() - 120_000) : chainTime(provider),
    // A public network's node accepts bounds over a day ahead; a devnet's does not.
    ttlMs: onDevnet ? undefined : 15 * 60_000,
    write: (r: DemoRecord) => writeDeployment(path, r),
    resubmit: resubmitter(provider, network),
    log: (line: string) => console.log(redact(line, secrets())),
  };
  const result = await runDemo(ctx, record, action);

  const link = (p: string) => (onDevnet ? p : `https://preprod.cardanoscan.io/${p}`);
  const lines = await describeDemo(ctx, result.record, link);
  const who = [...DEMO_ROLES, "supplier" as const].map((role) => `${role} wallet: ${addresses[role]}`);
  console.log(redact(["", ...lines, ...who, `Recorded in ${path}`].join("\n"), secrets()));
}

main(process.argv.slice(2)).catch((err: unknown) => {
  const e = err as { stack?: string } | undefined;
  console.error(redact(String(e?.stack ?? err), secrets()));
  process.exit(1);
});
