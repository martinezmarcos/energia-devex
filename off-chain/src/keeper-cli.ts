import { cofiScript } from "./agreements.js";
import { hasBundledBlueprint } from "./blueprint.js";
import { CofiContract } from "./cofi.js";
import { deploymentPath, deploySecrets, readDeployment, redact, settingsDeploymentOf } from "./deploy.js";
import { keeperRound } from "./keeper.js";
import { createWalletFromEnv, loadEnv, resolveNetwork, waitForTx } from "./node.js";
import { chainTime, settingsRefFor } from "./settings.js";

// The keeper (spec/cofi.md §9.9) on a deployed protocol:
// `npx tsx src/keeper-cli.ts <preprod|devnet> [--once] [--dry-run] [--every <seconds>]`.
// Its wallet (MNEMONIC) pays the network fees and nothing else; it need not be
// the deployer's. Never prints a mnemonic, a key or a provider URL.

export const KEEPER_USAGE =
  "Usage: keeper <preprod|devnet> [--once] [--dry-run] [--every <seconds>]\n" +
  "  --once      one round, then exit (non-zero if a transaction failed)\n" +
  "  --dry-run   report what would be sent, send nothing (implies --once)\n" +
  "  --every     seconds between rounds (default 60, at least 20)";

const secrets = () => deploySecrets(process.env);

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

type Options = { target: "preprod" | "devnet"; once: boolean; dryRun: boolean; everyMs: number };

function parse([target, ...rest]: string[]): Options {
  if (target !== "preprod" && target !== "devnet") fail(KEEPER_USAGE);
  const options: Options = { target, once: false, dryRun: false, everyMs: 60_000 };
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === "--once") options.once = true;
    else if (arg === "--dry-run") options.dryRun = options.once = true;
    else if (arg === "--every") {
      const seconds = Number(rest[++i]);
      if (!Number.isInteger(seconds) || seconds < 20) fail(KEEPER_USAGE);
      options.everyMs = seconds * 1000;
    } else fail(KEEPER_USAGE);
  }
  return options;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const stamp = () => new Date().toISOString().slice(0, 19).replace("T", " ");

async function main(args: string[]): Promise<void> {
  const { target, once, dryRun, everyMs } = parse(args);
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
    fail(`CARDANO_NETWORK is ${env.network}; the keeper runs on preprod.`);
  }

  const path = deploymentPath(target);
  const record = readDeployment(path);
  if (record?.settings === undefined || record.cofi === undefined) {
    fail(`The protocol is not deployed on ${target}: no Settings or cofi in ${path}. Run the deploy first.`);
  }

  const { wallet, provider } = await createWalletFromEnv(env);
  const { networkId } = env;
  const settings = settingsRefFor(settingsDeploymentOf(record.settings), networkId);
  if (cofiScript(settings, networkId).policyId !== record.cofi.scriptHash) {
    fail(`The cofi validator changed after the deploy recorded in ${path}: build the deployed version.`);
  }
  const ref = record.cofi.referenceScript;
  const referenceScript = (await provider.fetchUTxOs(ref.txHash, ref.outputIndex)).find(
    (u) => u.output.scriptHash === record.cofi!.scriptHash,
  );
  const network = await resolveNetwork(env, provider);
  const contract = new CofiContract({
    provider,
    network,
    wallet,
    settings,
    referenceScript,
    // A public network's node accepts bounds over a day ahead; a devnet's does not.
    ttlMs: onDevnet ? undefined : 15 * 60_000,
  });
  const keeperAddress = await wallet.getChangeAddress();
  const link = (txHash: string) =>
    onDevnet ? txHash : `https://preprod.cardanoscan.io/transaction/${txHash}`;
  const log = (line: string) => console.log(redact(`${stamp()}  ${line}`, secrets()));

  log(
    `Keeper on ${target}${dryRun ? " (dry run: sends nothing)" : ""}, paying fees from ${keeperAddress}. ` +
      `Agreements at ${contract.script.address}.`,
  );

  for (;;) {
    let failed = false;
    try {
      const outcomes = await keeperRound({
        contract,
        dryRun,
        // Koios has no `blocks/latest`: use a time the tip has surely passed.
        now: () =>
          env.provider.kind === "koios" ? Promise.resolve(Date.now() - 120_000) : chainTime(provider),
        send: async (built) => {
          await built.sign();
          await built.submit();
          // Listed at the keeper's address too, so the next one spends fresh inputs.
          await waitForTx(provider, built.txHash, keeperAddress);
          return built.txHash;
        },
        log: (line) =>
          log(line.replace(/ in ([0-9a-f]{64})$/, (_m, hash: string) => ` in ${link(hash)}`)),
      });
      failed = outcomes.some((o) => o.result === "failed");
      if (outcomes.length === 0) log("No live agreements.");
    } catch (err) {
      failed = true;
      log(`Round failed, will retry: ${String((err as Error)?.message ?? err).split("\n")[0]}`);
    }
    if (once) process.exit(failed ? 1 : 0);
    await sleep(everyMs);
  }
}

main(process.argv.slice(2)).catch((err: unknown) => {
  const e = err as { stack?: string } | undefined;
  console.error(redact(String(e?.stack ?? err), secrets()));
  process.exit(1);
});
