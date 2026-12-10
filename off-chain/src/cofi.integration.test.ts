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
import { hasBundledBlueprint } from "./contract.js";
import { resolveNetwork, waitForTx } from "./node.js";
import { chainTime, paymentKeyHash, settingsRefFor } from "./settings.js";
import {
  launchWalletSettings,
  mintSmartWallet,
  OrgWallet,
  type SmartWalletDeployment,
} from "./wallets.js";

// End-to-end happy path of the co-financing protocol on a real local devnet
// (Yaci DevKit), spec/cofi.md §5.4-5.8 and SCRUM-32: launch the protocol
// Settings (ADA and a test stablecoin on the allowlist), create and fund the
// organizations' Smart Wallets, open a 1,000 invoice, deposit every share from
// the Smart Wallets (in both orders), settle, and check every balance:
//
//   • each Smart Wallet loses exactly amount + fee_i of the agreement currency;
//   • the supplier receives the invoice total, the fee address the fee;
//   • the opener gets `base` back;
//   • the agreement token is burned.
//
// Variants: ADA, the test stablecoin (tUSD), and three parties.
//
// Like ./contract.integration.test.ts it runs ONLY when a devnet is live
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
  describe("cofi happy path on a Yaci devnet", () => {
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

/** One flow: who takes part, with which share and the fee share we expect. */
type Flow = {
  currency: "ADA" | "tUSD";
  parties: { org: "A" | "B" | "C"; amount: bigint; fee: bigint }[];
  /** The order of the deposits, as party indexes. */
  order: number[];
};

// A 1,000 invoice at 25 bps is a fee of 2.5 (above both fee minimums), split
// pro rata: 800/200 → 2/0.5, and 500/300/200 → 1.25/0.75/0.5. Hardcoded on
// purpose, so the test does not check the fee code against itself.
const TWO_PARTIES = [
  { org: "A", amount: 800n * ADA_1, fee: 2_000_000n },
  { org: "B", amount: 200n * ADA_1, fee: 500_000n },
] as const;
const THREE_PARTIES = [
  { org: "A", amount: 500n * TUSD_1, fee: 1_250_000n },
  { org: "B", amount: 300n * TUSD_1, fee: 750_000n },
  { org: "C", amount: 200n * TUSD_1, fee: 500_000n },
] as const;
const INVOICE_FEE = 2_500_000n;

const FLOWS: Record<string, Flow> = {
  "ADA, 800/200, deposit A then B": { currency: "ADA", parties: [...TWO_PARTIES], order: [0, 1] },
  "ADA, 800/200, deposit B then A": { currency: "ADA", parties: [...TWO_PARTIES], order: [1, 0] },
  "tUSD, 800/200, deposit A then B": { currency: "tUSD", parties: [...TWO_PARTIES], order: [0, 1] },
  "tUSD, 800/200, deposit B then A": { currency: "tUSD", parties: [...TWO_PARTIES], order: [1, 0] },
  "tUSD, three parties 500/300/200, deposit C, A then B": {
    currency: "tUSD",
    parties: [...THREE_PARTIES],
    order: [2, 0, 1],
  },
};

(canRun ? describe : describe.skip)("cofi happy path on a Yaci devnet", () => {
  const provider = new YaciProvider(indexerUrl, adminUrl);

  type Actor = { wallet: MeshWallet; address: string; keyHash: string };
  type Org = {
    label: string;
    member: Actor;
    wallet: OrgWallet;
    deployment: SmartWalletDeployment;
  };

  let network: Awaited<ReturnType<typeof resolveNetwork>>;
  /** Protocol admin, tUSD issuer, opener and keeper (it pays Open and Settle). */
  let admin: Actor;
  /** The organizations' operational wallet: it pays the deposits' network fee and collateral. */
  let ops: Actor;
  let feeAddress: string;
  let tusd: Currency;
  let orgs: Record<"A" | "B" | "C", Org>;
  let opener: CofiContract;
  let operational: CofiContract;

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
        mint.native({ script: policy, assets: { [TUSD_NAME]: 5_000n * TUSD_1 }, label: "tUSD" }),
        output({ address: admin.address, value: { [tusdUnit]: 5_000n * TUSD_1 }, label: "tUSD" }),
      ],
      { payer: admin.wallet },
    );
    await submit(minted, [], admin.address);
    expect(await balanceAt(admin.address, tusdUnit)).toBe(5_000n * TUSD_1);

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
    operational = new CofiContract({ provider, network, wallet: ops.wallet, settings });
    const { params } = await opener.fetchParams();
    expect(params.currencies).toEqual([
      { currency: ADA, feeMin: ADA_FEE_MIN },
      { currency: tusd, feeMin: TUSD_FEE_MIN },
    ]);

    // Three organizations. A pays 802 ADA twice, B 200.5 ADA twice; C only
    // takes part in tUSD.
    orgs = {
      A: await createOrg("A", ["10", "1000", "1000"], 1_650n * ADA_1),
      B: await createOrg("B", ["10", "1000"], 450n * ADA_1),
      C: await createOrg("C", ["10", "100"], 10n * ADA_1),
    };

    // The issuer hands out tUSD through each wallet's Deposit (never a plain
    // output: one without the wallet NFT at its address cannot be spent).
    const tusdFor = { A: 2_200n * TUSD_1, B: 750n * TUSD_1, C: 250n * TUSD_1 };
    for (const [key, quantity] of Object.entries(tusdFor) as [keyof typeof tusdFor, bigint][]) {
      const org = orgs[key];
      const fromIssuer = new OrgWallet({
        provider,
        wallet: admin.wallet,
        network,
        deployment: org.deployment,
      });
      await submit(
        await fromIssuer.fund([{ unit: tusdUnit, quantity: quantity.toString() }]),
        [],
        org.wallet.identity.address,
      );
      expect(await walletHolding(org, tusdUnit), org.label).toBe(quantity);
    }
  }, 900_000);

  async function runFlow(flow: Flow) {
    const currency = flow.currency === "ADA" ? ADA : tusd;
    const unit = currencyUnit(currency);
    const total = flow.parties.reduce((sum, p) => sum + p.amount, 0n);
    expect(total).toBe(1_000n * ADA_1);
    const supplier = (await freshActor()).address;
    const parties = flow.parties.map((p) => ({ ...p, org: orgs[p.org] }));

    // Open: the admin mints the agreement token and locks `base`.
    const opened = await opener.openAgreement({
      invoiceHash: createHash("sha256").update(`invoice ${flow.currency} ${flow.order}`).digest("hex"),
      supplier,
      currency,
      parties: parties.map((p) => ({
        wallet: p.org.wallet.identity,
        amount: p.amount,
        refundTo: p.org.member.address,
      })),
      deadline: (await chainTime(provider)) + 3_600_000,
    });
    await submit(opened.built, [], opener.script.address);
    expect(opened.datum.parties.map((p) => p.fee)).toEqual(parties.map((p) => p.fee));
    expect(opened.datum.feeMin).toBe(flow.currency === "ADA" ? ADA_FEE_MIN : TUSD_FEE_MIN);

    // Deposits, from each Smart Wallet: it loses exactly amount + fee_i of
    // the currency. The operational wallet pays the network fee, so a token
    // deposit leaves the wallet's lovelace untouched.
    for (const ix of flow.order) {
      const { org, amount, fee } = parties[ix]!;
      const before = (await org.wallet.fetch()).walletUtxo.output.amount;
      const built = await operational.deposit(opened.agreementId, ix, {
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
    const ready = await opener.fetchAgreement(opened.agreementId);
    expect(agreementStatus(ready.datum, await chainTime(provider)).state).toBe("ready");

    // Settle: the admin, as keeper, pays the supplier, the fee and the opener.
    const feeBefore = await balanceAt(feeAddress, unit);
    const settled = await opener.settle(opened.agreementId);
    await submit(settled, [], supplier);

    expect(await balanceAt(supplier, unit), "supplier").toBe(total);
    expect((await balanceAt(feeAddress, unit)) - feeBefore, "fee address").toBe(INVOICE_FEE);

    // The receipts: the settle outputs tagged with the agreement id.
    const history = await agreementHistory(
      { fetchUTxOs: (hash) => provider.fetchUTxOs(hash), assetTxs: blockfrostAssetTxs(provider) },
      opener.script.policyId,
      opened.agreementId,
    );
    expect(history.outcome).toBe("paid");
    expect(history.events.map((e) => e.kind)).toEqual([
      "open",
      ...flow.order.map(() => "deposit"),
      "settle",
    ]);
    expect(history.events.flatMap((e) => (e.kind === "deposit" ? [e.partyIx] : []))).toEqual(
      flow.order,
    );
    const close = history.events.at(-1)!;
    if (close.kind !== "settle") throw new Error("expected the settle event last");
    expect(close.txHash).toBe(settled.txHash);
    const paidTo = (address: string, u: string) =>
      close.payouts
        .filter((p) => p.address === address)
        .reduce((sum, p) => sum + quantityOf(p.amount, u), 0n);
    expect(paidTo(supplier, unit), "supplier receipt").toBe(total);
    expect(paidTo(feeAddress, unit), "fee receipt").toBe(INVOICE_FEE);
    expect(paidTo(admin.address, "lovelace"), "opener gets base back").toBe(opened.base);

    // The token is burned: no output of Settle holds it, nothing is left at
    // the cofi address, and the indexer's mint history (Yaci Store's rows)
    // shows +1 at Open and -1 at Settle.
    const settleOutputs = await provider.fetchUTxOs(settled.txHash);
    expect(settleOutputs.some((u) => quantityOf(u.output.amount, opened.unit) > 0n)).toBe(false);
    await expect(opener.fetchAgreement(opened.agreementId)).rejects.toThrow(/is not live/);
    const mints = (await provider.get(`assets/${opened.unit}/history`)) as {
      tx_hash: string;
      quantity: number | string;
    }[];
    expect(Object.fromEntries(mints.map((m) => [m.tx_hash, Number(m.quantity)]))).toEqual({
      [opened.built.txHash]: 1,
      [settled.txHash]: -1,
    });
  }

  for (const [name, flow] of Object.entries(FLOWS)) {
    it(`open → deposits → settle: ${name}`, () => runFlow(flow), 600_000);
  }
});
