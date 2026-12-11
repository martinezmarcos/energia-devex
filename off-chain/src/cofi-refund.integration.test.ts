import { createHash } from "node:crypto";
import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import {
  type Asset,
  type BuiltTx,
  MeshWallet,
  mint,
  type NativeScript,
  output,
  resolveNativeScriptHash,
  TxBuilder,
  YaciProvider,
} from "@meshsdk/core";
import { beforeAll, describe, expect, it } from "vitest";

import {
  agreementHistory,
  agreementStatus,
  blockfrostAssetTxs,
  type Currency,
  plutusAddressFromBech32,
} from "./agreements.js";
import { ADA, CofiContract, currencyUnit, launchCofiSettings } from "./cofi.js";
import { hasBundledBlueprint } from "./blueprint.js";
import { resolveNetwork, waitForTx, waitUntil } from "./node.js";
import { chainTime, paymentKeyHash, settingsRefFor } from "./settings.js";
import {
  launchWalletSettings,
  mintSmartWallet,
  OrgWallet,
  type SmartWalletDeployment,
} from "./wallets.js";

// End-to-end Refund path of the co-financing protocol on a real local devnet
// (Yaci DevKit), spec/cofi.md §5.9 and SCRUM-33: with the same protocol
// Settings as ./cofi.integration.test.ts, open a 1,000 invoice that expires
// 60 seconds later, deposit only some shares (or all of them and never
// settle), wait for the deadline and let the operational wallet, as keeper,
// run Refund. Then check every balance:
//
//   • each party that deposited gets exactly amount + fee_i back at its
//     refund_to (the fee is not charged); a party that did not deposit gets
//     nothing;
//   • the supplier and the fee address receive nothing;
//   • the opener gets exactly `base` back (the keeper pays the network fee);
//   • the Smart Wallets do not change: the refund goes to refund_to;
//   • the agreement token is burned.
//
// Variants: ADA with only A deposited, ADA with every share in and no Settle,
// and the test stablecoin (tUSD) with only A deposited.
//
// Time: Yaci produces one block per 1-second slot, and the chain's time is the
// latest block's. Each flow sets its deadline 60 s after the chain's time,
// deposits well before it, and then waits (polling the indexer, no fixed
// sleeps) until the chain is past the deadline before it builds Refund, whose
// validity range starts at the deadline.
//
// Like ./cofi.integration.test.ts it runs ONLY when a devnet is live
// (INDEXER_URL, written to ../.env by `just -f devnet/Justfile dev` or exported
// by the devnet component's ephemeral `just test`) and the on-chain blueprint
// was bundled (cofi comes from it). Test files run one at a time
// (../vitest.config.ts) because the integration files share the devnet's faucet.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();

// When set (by `just test`), a skip is a failure once a devnet is live.
const requireDevnet = (process.env.CARDANO_INIT_REQUIRE_DEVNET ?? "").trim() !== "";
if (requireDevnet && indexerUrl !== "" && !hasBundledBlueprint()) {
  describe("cofi refund on a Yaci devnet", () => {
    it("must run under CARDANO_INIT_REQUIRE_DEVNET (devnet is live)", () => {
      throw new Error("Devnet is live but no bundled blueprint: build the on-chain component first.");
    });
  });
}

const ADA_1 = 1_000_000n;
/** 1 tUSD: the test stablecoin has 6 decimals, like ADA. */
const TUSD_1 = 1_000_000n;
/** Asset name of the test stablecoin, "tUSD" in hex. */
const TUSD_NAME = Buffer.from("tUSD").toString("hex");

/** The demo terms of the protocol Settings (spec §9.5). */
const FEE_BPS = 25;
const ADA_FEE_MIN = 2n * ADA_1;
const TUSD_FEE_MIN = 1n * TUSD_1;
const MAX_DURATION = 90 * 24 * 3_600_000;

/**
 * How long after the chain's time each agreement expires. With 1-second
 * blocks it leaves room for Open and two Deposits, and it is also how long
 * each flow waits for Refund.
 */
const DEADLINE_MS = 60_000;
/**
 * Refund is valid from the first slot that starts at or after the deadline.
 * Waiting until the indexer is past deadline + 2 s makes sure the block that
 * includes it is inside that range.
 */
const REFUND_SLACK_MS = 2_000;

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Poll `fn` until `ok(result)` or we run out of tries. */
async function poll<T>(
  fn: () => Promise<T>,
  ok: (v: T) => boolean,
  tries = 60,
  ms = 1000,
): Promise<T> {
  let last!: T;
  for (let i = 0; i < tries; i++) {
    last = await fn();
    if (ok(last)) return last;
    await wait(ms);
  }
  throw new Error("timed out waiting for the devnet to reach the expected state");
}

const quantityOf = (amount: Asset[], unit: string): bigint =>
  BigInt(amount.find((a) => a.unit === unit)?.quantity ?? "0");

// A 1,000 invoice at 25 bps is a fee of 2.5, split pro rata 800/200 → 2/0.5.
// Hardcoded on purpose, so the test does not check the fee code against itself.
const PARTIES = [
  { org: "A", amount: 800n * 1_000_000n, fee: 2_000_000n },
  { org: "B", amount: 200n * 1_000_000n, fee: 500_000n },
] as const;

/** One flow: the agreement currency and which parties deposit, in order. */
type RefundFlow = {
  currency: "ADA" | "tUSD";
  /** The deposits before the deadline, as party indexes. */
  deposits: number[];
};

const FLOWS: Record<string, RefundFlow> = {
  "ADA, only A deposits": { currency: "ADA", deposits: [0] },
  "ADA, every party deposits, nobody settles": { currency: "ADA", deposits: [0, 1] },
  "tUSD, only A deposits": { currency: "tUSD", deposits: [0] },
};

(canRun ? describe : describe.skip)("cofi refund on a Yaci devnet", () => {
  const provider = new YaciProvider(indexerUrl, adminUrl);

  type Actor = { wallet: MeshWallet; address: string; keyHash: string };
  type Org = {
    label: string;
    member: Actor;
    wallet: OrgWallet;
    deployment: SmartWalletDeployment;
  };

  let network: Awaited<ReturnType<typeof resolveNetwork>>;
  /** Protocol admin, tUSD issuer and opener: it pays Open and gets `base` back. */
  let admin: Actor;
  /** The operational wallet: it pays the deposits and, as keeper, Refund. */
  let ops: Actor;
  /** Only this file's Settings use it, and it must never receive anything. */
  let feeAddress: string;
  let tusd: Currency;
  let orgs: Record<"A" | "B", Org>;
  let opener: CofiContract;
  let keeper: CofiContract;

  /** A fresh wallet, funded by the faucet with `topups` (in ADA, one at a time). */
  async function freshActor(topups: string[] = []): Promise<Actor> {
    const brewed = MeshWallet.brew();
    const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
    const wallet = new MeshWallet({
      networkId: 0,
      fetcher: provider,
      submitter: provider,
      key: { type: "mnemonic", words },
    });
    await wallet.init();
    const address = await wallet.getChangeAddress();
    for (const ada of topups) await provider.addressTopup(address, ada);
    if (topups.length > 0) {
      await poll(
        () => provider.fetchAddressUTxOs(address),
        (utxos) => utxos.length >= topups.length,
      );
    }
    return { wallet, address, keyHash: paymentKeyHash(address) };
  }

  /** Sign with the payer (and `signers`), submit, and wait until `address` shows the tx. */
  async function submit(built: BuiltTx, signers: MeshWallet[] = [], address?: string) {
    await built.sign(signers.length > 0 ? { signers } : undefined);
    await built.submit();
    await waitForTx(provider, built.txHash, address);
    return built.txHash;
  }

  /** A 1-of-1 organization: its Settings, its Smart Wallet, funded with `ada` by its member. */
  async function createOrg(label: string, topups: string[], ada: bigint): Promise<Org> {
    const member = await freshActor(topups);
    const input = { provider, wallet: member.wallet, network };
    const launch = await launchWalletSettings({
      ...input,
      config: { members: [member.keyHash], threshold: 1 },
    });
    await submit(launch.built);
    const minted = await mintSmartWallet({ ...input, settings: launch.settings });
    const wallet = new OrgWallet({ ...input, deployment: minted.deployment });
    await submit(minted.built, [], wallet.identity.address);
    await submit(
      await wallet.fund([{ unit: "lovelace", quantity: ada.toString() }]),
      [],
      wallet.identity.address,
    );
    return { label, member, wallet, deployment: minted.deployment };
  }

  const balanceAt = async (address: string, unit: string): Promise<bigint> =>
    (await provider.fetchAddressUTxOs(address)).reduce(
      (sum, u) => sum + quantityOf(u.output.amount, unit),
      0n,
    );

  const walletHolding = async (org: Org, unit: string): Promise<bigint> =>
    quantityOf((await org.wallet.fetch()).walletUtxo.output.amount, unit);

  beforeAll(async () => {
    network = await resolveNetwork(
      {
        network: "preview",
        networkId: 0,
        provider: { kind: "yaci", url: indexerUrl, adminUrl },
        mnemonic: [],
      },
      provider,
    );
    admin = await freshActor(["10", "1000"]);
    ops = await freshActor(["10", "1000"]);
    feeAddress = (await freshActor()).address;

    // The test stablecoin: a native script policy signed by the issuer's key
    // (here the admin), minted to the issuer.
    const policy: NativeScript = { type: "sig", keyHash: admin.keyHash };
    tusd = { policy: resolveNativeScriptHash(policy), name: TUSD_NAME };
    const tusdUnit = currencyUnit(tusd);
    const minted = await new TxBuilder({ network, provider }).build(
      [
        mint.native({ script: policy, assets: { [TUSD_NAME]: 1_000n * TUSD_1 }, label: "tUSD" }),
        output({ address: admin.address, value: { [tusdUnit]: 1_000n * TUSD_1 }, label: "tUSD" }),
      ],
      { payer: admin.wallet },
    );
    await submit(minted, [], admin.address);
    expect(await balanceAt(admin.address, tusdUnit)).toBe(1_000n * TUSD_1);

    // The protocol Settings, with ADA and tUSD on the allowlist.
    const launch = await launchCofiSettings({
      provider,
      wallet: admin.wallet,
      network,
      params: {
        feeBps: FEE_BPS,
        feeAddress: plutusAddressFromBech32(feeAddress),
        maxDuration: MAX_DURATION,
        currencies: [
          { currency: ADA, feeMin: ADA_FEE_MIN },
          { currency: tusd, feeMin: TUSD_FEE_MIN },
        ],
      },
    });
    await submit(launch.built);
    const settings = settingsRefFor(launch.deployment, 0);
    opener = new CofiContract({ provider, network, wallet: admin.wallet, settings });
    keeper = new CofiContract({ provider, network, wallet: ops.wallet, settings });
    const { params } = await opener.fetchParams();
    expect(params.currencies).toEqual([
      { currency: ADA, feeMin: ADA_FEE_MIN },
      { currency: tusd, feeMin: TUSD_FEE_MIN },
    ]);

    // Two organizations. A deposits 802 ADA in two flows; B deposits 200.5
    // ADA in one.
    orgs = {
      A: await createOrg("A", ["10", "1000", "1000"], 1_650n * ADA_1),
      B: await createOrg("B", ["10", "1000"], 250n * ADA_1),
    };

    // The issuer hands A its tUSD through the wallet's Deposit (never a plain
    // output: one without the wallet NFT at its address cannot be spent).
    const fromIssuer = new OrgWallet({
      provider,
      wallet: admin.wallet,
      network,
      deployment: orgs.A.deployment,
    });
    await submit(
      await fromIssuer.fund([{ unit: tusdUnit, quantity: (1_000n * TUSD_1).toString() }]),
      [],
      orgs.A.wallet.identity.address,
    );
    expect(await walletHolding(orgs.A, tusdUnit)).toBe(1_000n * TUSD_1);
  }, 900_000);

  async function runRefundFlow(name: string, flow: RefundFlow) {
    const currency = flow.currency === "ADA" ? ADA : tusd;
    const unit = currencyUnit(currency);
    const supplier = (await freshActor()).address;
    const parties = PARTIES.map((p) => ({ ...p, org: orgs[p.org] }));
    const deadline = (await chainTime(provider)) + DEADLINE_MS;

    // Open: the admin mints the agreement token and locks `base`.
    const opened = await opener.openAgreement({
      invoiceHash: createHash("sha256").update(`refund invoice ${name}`).digest("hex"),
      supplier,
      currency,
      parties: parties.map((p) => ({
        wallet: p.org.wallet.identity,
        amount: p.amount,
        refundTo: p.org.member.address,
      })),
      deadline,
    });
    await submit(opened.built, [], opener.script.address);
    expect(opened.datum.parties.map((p) => p.fee)).toEqual([2_000_000n, 500_000n]);
    expect(opened.datum.deadline).toBe(deadline);
    const id = opened.agreementId;

    // Deposits, from each Smart Wallet, well before the deadline: it loses
    // exactly amount + fee_i of the currency. The operational wallet pays the
    // network fee, so a token deposit leaves the wallet's lovelace untouched.
    for (const ix of flow.deposits) {
      expect(
        await chainTime(provider),
        "devnet too slow: deposit too close to the deadline",
      ).toBeLessThan(deadline - 15_000);
      const { org, amount, fee } = parties[ix]!;
      const before = (await org.wallet.fetch()).walletUtxo.output.amount;
      const built = await keeper.deposit(id, ix, {
        wallet: org.wallet,
        signers: [org.member.keyHash],
      });
      await submit(built, [ops.wallet, org.member.wallet], opener.script.address);
      const after = (await org.wallet.fetch()).walletUtxo.output.amount;
      expect(quantityOf(before, unit) - quantityOf(after, unit), `wallet ${org.label}`).toBe(
        amount + fee,
      );
      if (unit !== "lovelace") {
        expect(quantityOf(after, "lovelace"), `wallet ${org.label} lovelace`).toBe(
          quantityOf(before, "lovelace"),
        );
      }
    }
    const complete = flow.deposits.length === parties.length;

    // Before the deadline: still waiting for deposits (or ready to settle),
    // and the builder refuses Refund.
    const live = await opener.fetchAgreement(id);
    expect(agreementStatus(live.datum, await chainTime(provider)).state).toBe(
      complete ? "ready" : "partial",
    );
    await expect(keeper.refund(id)).rejects.toThrow(/can be refunded from/);

    await waitUntil(provider, deadline + REFUND_SLACK_MS);

    // After the deadline: only Refund is possible.
    const expired = await opener.fetchAgreement(id);
    expect(agreementStatus(expired.datum, await chainTime(provider))).toEqual({
      state: "expired",
      deposited: flow.deposits.length,
      actions: [{ kind: "refund" }],
    });
    if (complete) {
      await expect(opener.settle(id)).rejects.toThrow(/only Refund is possible/);
    } else {
      await expect(
        keeper.deposit(id, 1, { wallet: orgs.B.wallet, signers: [orgs.B.member.keyHash] }),
      ).rejects.toThrow(/only Refund is possible/);
    }

    // Balances right before Refund.
    const snapshot = async () => ({
      members: await Promise.all(
        parties.map(async (p) => ({
          unit: await balanceAt(p.org.member.address, unit),
          lovelace: await balanceAt(p.org.member.address, "lovelace"),
          wallet: await walletHolding(p.org, unit),
        })),
      ),
      opener: await balanceAt(admin.address, "lovelace"),
    });
    const before = await snapshot();

    // Refund: the operational wallet, as keeper, pays the network fee.
    const refunded = await keeper.refund(id);
    await submit(refunded, [], admin.address);
    const after = await snapshot();

    parties.forEach((p, ix) => {
      const label = `party ${p.org.label}`;
      const dUnit = after.members[ix]!.unit - before.members[ix]!.unit;
      const dLovelace = after.members[ix]!.lovelace - before.members[ix]!.lovelace;
      if (flow.deposits.includes(ix)) {
        expect(dUnit, `${label} refund`).toBe(p.amount + p.fee);
        if (unit === "lovelace") {
          expect(dLovelace, `${label} lovelace`).toBe(p.amount + p.fee);
        } else {
          expect(dLovelace, `${label} min-UTxO lovelace`).toBeGreaterThan(0n);
        }
      } else {
        expect(dUnit, `${label} refund`).toBe(0n);
        expect(dLovelace, `${label} lovelace`).toBe(0n);
      }
      expect(after.members[ix]!.wallet, `${label} Smart Wallet`).toBe(before.members[ix]!.wallet);
    });
    expect(after.opener - before.opener, "opener gets base back").toBe(opened.base);
    expect(await provider.fetchAddressUTxOs(supplier), "supplier").toEqual([]);
    expect(await provider.fetchAddressUTxOs(feeAddress), "fee address").toEqual([]);

    // The receipts: the refund outputs tagged with the agreement id.
    const history = await agreementHistory(
      { fetchUTxOs: (hash) => provider.fetchUTxOs(hash), assetTxs: blockfrostAssetTxs(provider) },
      opener.script.policyId,
      id,
    );
    expect(history.outcome).toBe("refunded");
    expect(history.events.map((e) => e.kind)).toEqual([
      "open",
      ...flow.deposits.map(() => "deposit"),
      "refund",
    ]);
    expect(history.events.flatMap((e) => (e.kind === "deposit" ? [e.partyIx] : []))).toEqual(
      flow.deposits,
    );
    const close = history.events.at(-1)!;
    if (close.kind !== "refund") throw new Error("expected the refund event last");
    expect(close.txHash).toBe(refunded.txHash);
    expect(close.payouts.map((p) => p.address).sort()).toEqual(
      [...flow.deposits.map((ix) => parties[ix]!.org.member.address), admin.address].sort(),
    );
    const paidTo = (address: string, u: string) =>
      close.payouts
        .filter((p) => p.address === address)
        .reduce((sum, p) => sum + quantityOf(p.amount, u), 0n);
    for (const ix of flow.deposits) {
      const p = parties[ix]!;
      expect(paidTo(p.org.member.address, unit), `party ${p.org.label} receipt`).toBe(
        p.amount + p.fee,
      );
    }
    expect(paidTo(admin.address, "lovelace"), "opener receipt").toBe(opened.base);

    // The token is burned: no output of Refund holds it, nothing is left at
    // the cofi address, and the indexer's mint history shows +1 at Open and
    // -1 at Refund.
    const refundOutputs = await provider.fetchUTxOs(refunded.txHash);
    expect(refundOutputs.some((u) => quantityOf(u.output.amount, opened.unit) > 0n)).toBe(false);
    await expect(opener.fetchAgreement(id)).rejects.toThrow(/is not live/);
    const mints = (await provider.get(`assets/${opened.unit}/history`)) as {
      tx_hash: string;
      quantity: number | string;
    }[];
    expect(Object.fromEntries(mints.map((m) => [m.tx_hash, Number(m.quantity)]))).toEqual({
      [opened.built.txHash]: 1,
      [refunded.txHash]: -1,
    });
  }

  for (const [name, flow] of Object.entries(FLOWS)) {
    it(`open → deposits → deadline → refund: ${name}`, () => runRefundFlow(name, flow), 600_000);
  }
});
