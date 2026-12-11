import {
  type Asset,
  type BuiltTx,
  type MeshWallet,
  type NetworkInput,
  type UTxO,
} from "@meshsdk/core";

import { agreementStatus, STATE_LABELS } from "./agreements.js";
import { ADA, type AgreementTerms, CofiContract, depositAmounts } from "./cofi.js";
import { DEPLOY_STEPS, type DeploymentRecord, settingsDeploymentOf } from "./deploy.js";
import type { ChainProvider } from "./node.js";
import { paymentKeyHash, type SettingsDeployment, settingsRefFor } from "./settings.js";
import { formatTokenAmount, parseTokenAmount, TUSD_NAME } from "./test-token.js";
import {
  launchWalletSettings,
  mintSmartWallet,
  OrgWallet,
  type SmartWalletDeployment,
  walletIdentity,
  walletSettingsRef,
} from "./wallets.js";

import { type PendingTx, resumeStep, sendStep, type StepStore, txOnChain } from "./pending.js";

// The data of the demo (spec/cofi.md §9.8), on top of the deploy of
// ./deploy.ts: the two treasuries, funded, and two agreements waiting for them.
// It writes to the same deployment file, under `wallets` (which the web app
// reads) and `demo`. Like the deploy, a step in the file is never sent twice,
// and a step saved as `pending` is finished with its saved transaction.
//
// Node only. Not exported from ./index.ts; the entry point is ./demo-cli.ts.

/** The organizations, in the order they are parties of a demo agreement. */
export const DEMO_ROLES = ["sponsor", "community"] as const;
export type DemoRole = (typeof DEMO_ROLES)[number];

/** Who takes part. An organization's address is its member's, and where a refund goes. */
export type DemoAddresses = Record<DemoRole | "supplier", string>;

/** The demo wallets on preprod (SCRUM-17). Test wallets: their ADA has no value. */
export const PREPROD_DEMO_ADDRESSES: DemoAddresses = {
  sponsor:
    "addr_test1qqtggcrut6atatpscmm38kcylzu2v9nz968g23sv2uhn9txxg0srwctl0uzxpwjhjrwlle06dk6fhpe49tj2lv3zftqs4qns5m",
  community:
    "addr_test1qp6d7mnc34paz7f4cqz5xartyarxs34sh2u6w6zcwk930guc4q0g3sv299xlwezt60jykucgv3fc2uq6hljvccs9uc3qs3dwul",
  supplier:
    "addr_test1qqle3n6k99wa6ay2rddw2vgga3edw08pc47hllt0qk4hspqse5j98v58wc603nukavqeuajxck6e0sg9xh9qf65fwhrqq9cgaz",
};

const ada = (amount: string) => parseTokenAmount(amount, 6);

/** What each treasury is topped up to, in lovelace and the smallest tUSD units. */
export const TREASURY_TARGETS: Record<DemoRole, { lovelace: bigint; testToken: bigint }> = {
  sponsor: { lovelace: ada("2500"), testToken: parseTokenAmount("100000") },
  community: { lovelace: ada("800"), testToken: parseTokenAmount("50000") },
};

/**
 * `main` is the agreement the demo reserves and settles. `refund` expires soon,
 * to show the money going back.
 */
export const AGREEMENT_KINDS = ["main", "refund"] as const;
export type AgreementKind = (typeof AGREEMENT_KINDS)[number];

const DAY_MINUTES = 24 * 60;
/** The longest deadline the protocol Settings allow (`demoCofiParams`), less a day of margin. */
const MAX_MINUTES = 89 * DAY_MINUTES;

export const DEMO_AGREEMENTS: Record<
  AgreementKind,
  {
    shares: Record<DemoRole, bigint>;
    /** From the opening to the deadline. */
    minutes: number;
    /** The sample invoice, in deployments/demo/. */
    invoice: { file: string; sha256: string };
  }
> = {
  main: {
    shares: { sponsor: ada("800"), community: ada("200") },
    minutes: 60 * DAY_MINUTES,
    invoice: {
      file: "factura-muestra-001.pdf",
      sha256: "966c0a286845dd47430ee599577c40aa8566a31af201f27f3da25a8075a75514",
    },
  },
  refund: {
    shares: { sponsor: ada("400"), community: ada("100") },
    minutes: 60,
    invoice: {
      file: "factura-muestra-002.pdf",
      sha256: "650e76fd87ae0503040561d36db1de2eafc8ccd9d6d106b940a27e4ac919b58e",
    },
  },
};

// ---------------------------------------------------------------------------
// The record

type Sent = { txHash: string; submittedAt: string };

/** A treasury in the deployment file. The web app reads the first two fields and `settings`. */
export type TreasuryRecord = Sent & {
  policyId: string;
  nftName: string;
  /** For lookups only: an output here without the wallet NFT can never be spent. */
  address: string;
  /** Where the organization gets its share back on Refund. */
  refundTo: string;
  seedUtxo: { txHash: string; outputIndex: number };
  adminKeyHash: string;
  settings: SettingsDeployment & {
    policyId: string;
    tokenName: string;
    address: string;
    txHash: string;
  };
  /** The last top-up. */
  funding?: Sent & { lovelace: string; testToken: string };
};

export type AgreementRecord = Sent & {
  agreementId: string;
  /** cofi policy id + agreement id. */
  unit: string;
  invoice: { file: string; sha256: string };
  /** ISO 8601, UTC. */
  deadline: string;
  /** What each organization reserves, its part of the fee included, in lovelace. */
  deposits: Record<DemoRole, string>;
  /** The sponsor's reservation, when the demo setup made it (`refund` only). */
  sponsorDeposit?: Sent;
};

export type DemoRecord = DeploymentRecord & {
  wallets?: Partial<Record<DemoRole, TreasuryRecord>>;
  demo?: {
    supplier: string;
    /** Treasuries whose Settings are launched but whose wallet is not minted yet. */
    launching?: Partial<Record<DemoRole, Sent & { settings: SettingsDeployment }>>;
    agreements?: Partial<Record<AgreementKind, AgreementRecord>>;
  };
};

/** What re-derives a recorded treasury's Smart Wallet (see `OrgWallet`). */
export function treasuryDeploymentOf(rec: TreasuryRecord): SmartWalletDeployment {
  const { seedUtxo, authKeyHash, applyDelay } = rec.settings;
  return {
    settings: { seedUtxo, authKeyHash, applyDelay },
    seedUtxo: rec.seedUtxo,
    adminKeyHash: rec.adminKeyHash,
    walletTokenName: rec.nftName,
  };
}

/** The record of a treasury minted by `sent`. */
export function treasuryRecordFor(
  deployment: SmartWalletDeployment,
  opts: { networkId: 0 | 1; refundTo: string; settingsTxHash: string; sent: Sent },
): TreasuryRecord {
  return {
    ...walletIdentity(deployment, opts.networkId),
    refundTo: opts.refundTo,
    seedUtxo: deployment.seedUtxo,
    adminKeyHash: deployment.adminKeyHash,
    settings: {
      ...walletSettingsRef(deployment.settings, opts.networkId),
      ...deployment.settings,
      txHash: opts.settingsTxHash,
    },
    ...opts.sent,
  };
}

const quantityOf = (amount: Asset[], unit: string): bigint =>
  BigInt(amount.find((a) => a.unit === unit)?.quantity ?? "0");

/** What is missing for `held` to reach `target`. Empty when nothing is. */
export function topUpAssets(
  held: Asset[],
  target: { lovelace: bigint; testToken: bigint },
  testTokenUnit: string,
): Asset[] {
  return [
    { unit: "lovelace", missing: target.lovelace - quantityOf(held, "lovelace") },
    { unit: testTokenUnit, missing: target.testToken - quantityOf(held, testTokenUnit) },
  ]
    .filter(({ missing }) => missing > 0n)
    .map(({ unit, missing }) => ({ unit, quantity: missing.toString() }));
}

// ---------------------------------------------------------------------------
// The command line

/**
 * What to do besides the steps still missing: top the treasuries up again, or
 * open a new agreement of a kind in place of the recorded one.
 */
export type DemoAction = { kind: "fund" } | { kind: AgreementKind; minutes?: number };

export const DEMO_USAGE =
  "Usage: demo-cli.ts <preprod|devnet> [fund | main [minutes] | refund [minutes]]\n" +
  "  (nothing)  do the steps that are missing\n" +
  "  fund       top both treasuries up again\n" +
  "  main       open a new 1,000 ADA agreement\n" +
  "  refund     open a new agreement that expires soon (default: 60 minutes)";

/** The action in the arguments after the network, or undefined for the plain setup. */
export function parseDemoAction(args: string[]): DemoAction | undefined {
  const [kind, minutesText, ...rest] = args;
  if (kind === undefined) return undefined;
  if (kind === "fund" && minutesText === undefined) return { kind };
  if ((kind !== "main" && kind !== "refund") || rest.length > 0) throw new Error(DEMO_USAGE);
  if (minutesText === undefined) return { kind };
  const minutes = Number(minutesText);
  if (!/^\d+$/.test(minutesText) || minutes < 1 || minutes > MAX_MINUTES) {
    throw new Error(`The minutes must be a whole number from 1 to ${MAX_MINUTES}.`);
  }
  return { kind, minutes };
}

// ---------------------------------------------------------------------------
// The setup

export type DemoContext = {
  provider: ChainProvider;
  /** The deployer: it pays for everything, holds the tUSD and opens the agreements. */
  wallet: MeshWallet;
  deployerAddress: string;
  network: NetworkInput;
  networkId: 0 | 1;
  addresses: DemoAddresses;
  /**
   * The sponsor's own wallet. With it, the setup also reserves the sponsor's
   * share of the `refund` agreement, so there is money to give back.
   */
  sponsorWallet?: MeshWallet;
  /** Wait for a transaction to be on chain and, if given, listed at `address`. */
  wait: (txHash: string, address?: string) => Promise<void>;
  /** The chain's time, POSIX ms. */
  now: () => Promise<number>;
  /** How long a transaction stays valid. Default: the builders' own. */
  ttlMs?: number;
  /** Persist the record. Called before each transaction is submitted and after it is confirmed. */
  write: (record: DemoRecord) => void;
  /** Send a saved signed transaction again (see `resubmitter` in ./pending.ts). */
  resubmit: (cbor: string) => Promise<void>;
  log?: (line: string) => void;
};

/** Kept by the deployer on top of the top-ups: fees, min-UTxOs and the agreements' base. */
const SETUP_MARGIN = ada("50");

const formatAda = (lovelace: bigint) => `${formatTokenAmount(lovelace, 6)} ADA`;

/**
 * Do the steps missing from `record` and then `action`. Returns the new record
 * and the transactions sent, by step name.
 */
export async function runDemo(
  ctx: DemoContext,
  initial: DemoRecord,
  action?: DemoAction,
): Promise<{ record: DemoRecord; sent: Record<string, string> }> {
  const { provider, wallet, network, networkId, addresses, deployerAddress } = ctx;
  const log = ctx.log ?? (() => {});
  const input = { provider, wallet, network };
  const { settings, cofi, testToken } = initial;
  if (settings === undefined || cofi === undefined || testToken === undefined) {
    throw new Error("The protocol is not deployed yet: run the deploy first (just deploy-preprod).");
  }

  let record = initial;
  const sent: Record<string, string> = {};
  const save = (patch: Partial<DemoRecord>) => {
    const next = { ...record, ...patch, updatedAt: new Date().toISOString() };
    ctx.write(next);
    record = next;
  };
  const store: StepStore<DemoRecord> = { current: () => record, save };
  const chain = {
    isOnChain: (txHash: string) => txOnChain(provider, txHash),
    resubmit: ctx.resubmit,
    wait: async ({ txHash, landsAt }: PendingTx) => {
      if (landsAt === undefined || landsAt.length === 0) await ctx.wait(txHash);
      for (const address of landsAt ?? []) await ctx.wait(txHash, address);
    },
  };
  const saveTreasury = (role: DemoRole, entry: TreasuryRecord) =>
    ({ wallets: { ...record.wallets, [role]: entry } }) satisfies Partial<DemoRecord>;
  const saveDemo = (patch: Partial<NonNullable<DemoRecord["demo"]>>) =>
    ({ demo: { ...record.demo, supplier: addresses.supplier, ...patch } }) satisfies Partial<DemoRecord>;

  /**
   * Sign a transaction, save it as pending, submit it, and record the step once
   * every address lists it.
   */
  const send = async (
    step: string,
    built: BuiltTx,
    patch: (sent: Sent) => Partial<DemoRecord>,
    ...landsAt: string[]
  ) => {
    await built.sign();
    await sendStep({
      key: step,
      tx: built,
      patch: patch({ txHash: built.txHash, submittedAt: new Date().toISOString() }),
      landsAt,
      store,
      chain,
    });
    sent[step] = built.txHash;
    log(`${step}: done, tx ${built.txHash}.`);
  };

  /** A recorded transaction that may still be in flight. */
  const settled = async (step: string, txHash: string) => {
    try {
      await ctx.wait(txHash);
    } catch {
      throw new Error(
        `${step} is in the deployment file (tx ${txHash}) but not on ${record.network}. ` +
          "The file belongs to another network, or the devnet was reset.",
      );
    }
  };

  const orgOf = (role: DemoRole, payer = wallet) =>
    new OrgWallet({ ...input, wallet: payer, deployment: treasuryDeploymentOf(record.wallets![role]!) });

  // 0. A step a previous run saved but did not confirm, with its saved
  //    transaction, before anything is built. The deploy's are left to it.
  const deploySteps: readonly string[] = DEPLOY_STEPS;
  for (const [key, { txHash }] of Object.entries(record.pending ?? {})) {
    if (deploySteps.includes(key)) continue;
    const how = await resumeStep({ key, store, chain });
    sent[key] = txHash;
    log(`${key}: pending tx ${txHash} ${how === "found" ? "found on chain" : "sent again"}.`);
  }

  // 1. The treasuries.
  const unfunded = DEMO_ROLES.filter((role) => record.wallets?.[role]?.funding === undefined);
  if (unfunded.length > 0) {
    const needed = unfunded.reduce((sum, r) => sum + TREASURY_TARGETS[r].lovelace, SETUP_MARGIN);
    const held = (await provider.fetchAddressUTxOs(deployerAddress)).reduce(
      (sum, u) => sum + quantityOf(u.output.amount, "lovelace"),
      0n,
    );
    if (held < needed) {
      throw new Error(
        `The deployer holds ${formatAda(held)}; the demo setup needs about ${formatAda(needed)}.`,
      );
    }
  }

  for (const role of DEMO_ROLES) {
    const member = paymentKeyHash(addresses[role]);
    const recorded = record.wallets?.[role];
    if (recorded !== undefined) {
      await settled(`The ${role} treasury`, recorded.txHash);
      const { config } = await orgOf(role).fetch();
      if (!config.members.includes(member)) {
        throw new Error(`The ${role} treasury has other members: ${addresses[role]} cannot sign for it.`);
      }
      log(`${role} treasury: already there.`);
      continue;
    }

    let launching = record.demo?.launching?.[role];
    if (launching === undefined) {
      log(`${role} treasury: launching its Settings...`);
      const launch = await launchWalletSettings({
        ...input,
        config: { members: [member], threshold: 1 },
      });
      await send(
        `${role} settings`,
        launch.built,
        (tx) => {
          launching = { ...tx, settings: launch.settings };
          return saveDemo({ launching: { ...record.demo?.launching, [role]: launching } });
        },
        deployerAddress,
        walletSettingsRef(launch.settings, networkId).address,
      );
    } else {
      await settled(`The ${role} treasury's Settings`, launching.txHash);
    }

    const { settings: walletSettings, txHash: settingsTxHash } = launching!;
    const minted = await mintSmartWallet({ ...input, settings: walletSettings });
    await send(
      `${role} treasury`,
      minted.built,
      (tx) => {
        const { [role]: _done, ...launchingRest } = record.demo?.launching ?? {};
        return {
          ...saveTreasury(
            role,
            treasuryRecordFor(minted.deployment, {
              networkId,
              refundTo: addresses[role],
              settingsTxHash,
              sent: tx,
            }),
          ),
          ...saveDemo({
            launching: Object.keys(launchingRest).length > 0 ? launchingRest : undefined,
          }),
        };
      },
      deployerAddress,
      walletIdentity(minted.deployment, networkId).address,
    );
  }

  // 2. Their funds. The first top-up is a step; later ones only on request.
  for (const role of DEMO_ROLES) {
    const recorded = record.wallets![role]!;
    if (recorded.funding !== undefined) {
      await settled(`The ${role} treasury's top-up`, recorded.funding.txHash);
      if (action?.kind !== "fund") continue;
    }
    const org = orgOf(role);
    const { walletUtxo } = await org.fetch();
    const assets = topUpAssets(walletUtxo.output.amount, TREASURY_TARGETS[role], testToken.unit);
    if (assets.length === 0) {
      log(`${role} funds: already at the target.`);
      continue;
    }
    const added = (unit: string) => quantityOf(assets, unit).toString();
    await send(
      `${role} funds`,
      await org.fund(assets),
      (tx) =>
        saveTreasury(role, {
          ...recorded,
          funding: { lovelace: added("lovelace"), testToken: added(testToken.unit), ...tx },
        }),
      deployerAddress,
      org.identity.address,
    );
  }

  // 3. The agreements.
  const referenceScript = (
    await provider.fetchUTxOs(cofi.referenceScript.txHash, cofi.referenceScript.outputIndex)
  ).find((u) => u.output.scriptHash === cofi.scriptHash);
  const cofiFor = (payer: MeshWallet) =>
    new CofiContract({
      provider,
      network,
      wallet: payer,
      settings: settingsRefFor(settingsDeploymentOf(settings), networkId),
      referenceScript,
      ttlMs: ctx.ttlMs,
    });

  for (const kind of AGREEMENT_KINDS) {
    const recorded = record.demo?.agreements?.[kind];
    if (recorded !== undefined) await settled(`The ${kind} agreement`, recorded.txHash);
    const open = action === undefined ? recorded === undefined : action.kind === kind;
    if (!open) continue;

    const { shares, minutes: defaultMinutes, invoice } = DEMO_AGREEMENTS[kind];
    const minutes = (action !== undefined && "minutes" in action && action.minutes) || defaultMinutes;
    const contract = cofiFor(wallet);
    const now = await ctx.now();
    const terms: AgreementTerms = {
      invoiceHash: invoice.sha256,
      supplier: addresses.supplier,
      currency: ADA,
      parties: DEMO_ROLES.map((role) => ({
        wallet: record.wallets![role]!,
        amount: shares[role],
        refundTo: record.wallets![role]!.refundTo,
      })),
      // On the minute, so it reads well on screen.
      deadline: Math.ceil(now / 60_000 + minutes) * 60_000,
    };
    const opened = await contract.openAgreement(terms, now);
    const deposits = depositAmounts(opened.datum);
    await send(
      `${kind} agreement`,
      opened.built,
      (tx) =>
        saveDemo({
          agreements: {
            ...record.demo?.agreements,
            [kind]: {
              agreementId: opened.agreementId,
              unit: opened.unit,
              invoice,
              deadline: new Date(terms.deadline).toISOString(),
              deposits: { sponsor: deposits[0]!.toString(), community: deposits[1]!.toString() },
              ...tx,
            },
          },
        }),
      deployerAddress,
      contract.script.address,
    );
  }

  // 4. The sponsor's share of the `refund` agreement: a refund with no deposit
  //    in it would only give the opener its base back.
  const refund = record.demo!.agreements?.refund;
  if (refund !== undefined && refund.sponsorDeposit === undefined && (action?.kind ?? "refund") === "refund") {
    const contract = cofiFor(ctx.sponsorWallet ?? wallet);
    const live = (await contract.listAgreements()).find((a) => a.unit === refund.unit);
    const now = await ctx.now();
    if (live === undefined || now >= live.datum.deadline) {
      log("refund agreement: expired or closed. Open a new one with the `refund` argument.");
    } else if (live.datum.parties[0]!.deposited) {
      log("refund agreement: the sponsor has reserved its share.");
    } else if (ctx.sponsorWallet === undefined) {
      log(
        `refund agreement: the sponsor has not reserved its share. Reserve it from the web app ` +
          `before ${refund.deadline}, or run this again with DEMO_SPONSOR_MNEMONIC set.`,
      );
    } else {
      const org = orgOf("sponsor", ctx.sponsorWallet);
      await send(
        "refund agreement, sponsor share",
        await contract.deposit(
          refund.agreementId,
          0,
          { wallet: org, signers: [paymentKeyHash(addresses.sponsor)] },
          now,
        ),
        (tx) =>
          saveDemo({
            agreements: { ...record.demo!.agreements, refund: { ...refund, sponsorDeposit: tx } },
          }),
        contract.script.address,
        org.identity.address,
      );
    }
  }

  if (Object.keys(sent).length === 0) log("Nothing sent: every step is recorded and on chain.");
  return { record, sent };
}

// ---------------------------------------------------------------------------
// The summary

const balanceLine = ({ output: { amount } }: UTxO, testTokenUnit: string) =>
  `${formatAda(quantityOf(amount, "lovelace"))}, ` +
  `${formatTokenAmount(quantityOf(amount, testTokenUnit))} ${TUSD_NAME}`;

/**
 * The demo as it is on chain now: each treasury with its balance, and each
 * agreement with its state. `link` turns an explorer path into a URL.
 */
export async function describeDemo(
  ctx: Pick<DemoContext, "provider" | "wallet" | "network" | "networkId" | "now">,
  record: DemoRecord,
  link: (path: string) => string,
): Promise<string[]> {
  const lines: string[] = [];
  const balances: Partial<Record<DemoRole, bigint>> = {};
  for (const role of DEMO_ROLES) {
    const rec = record.wallets![role]!;
    const { walletUtxo } = await new OrgWallet({
      ...ctx,
      deployment: treasuryDeploymentOf(rec),
    }).fetch();
    balances[role] = quantityOf(walletUtxo.output.amount, "lovelace");
    lines.push(
      `${role} treasury: ${balanceLine(walletUtxo, record.testToken!.unit)}`,
      `  policy ${rec.policyId}`,
      `  ${link(`address/${rec.address}`)}`,
    );
  }

  const contract = new CofiContract({
    ...ctx,
    settings: settingsRefFor(settingsDeploymentOf(record.settings!), ctx.networkId),
  });
  const live = await contract.listAgreements();
  const now = await ctx.now();
  for (const kind of AGREEMENT_KINDS) {
    const rec = record.demo?.agreements?.[kind];
    if (rec === undefined) continue;
    const agreement = live.find((a) => a.unit === rec.unit);
    const status = agreement && agreementStatus(agreement.datum, now);
    lines.push(
      `${kind} agreement: ` +
        (status === undefined
          ? "closed (settled or refunded)"
          : `${STATE_LABELS[status.state]}, ${status.deposited} of ${DEMO_ROLES.length} reserved`),
      `  id ${rec.agreementId}, deadline ${rec.deadline}`,
      `  ${link(`transaction/${rec.txHash}`)}`,
    );
    if (status?.state !== "open" && status?.state !== "partial") continue;
    DEMO_ROLES.forEach((role, i) => {
      if (!agreement!.datum.parties[i]!.deposited && balances[role]! <= BigInt(rec.deposits[role])) {
        lines.push(`  the ${role} treasury cannot cover its share: top it up with \`fund\``);
      }
    });
  }
  return lines;
}
