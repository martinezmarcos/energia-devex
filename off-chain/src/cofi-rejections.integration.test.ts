import { createHash } from "node:crypto";
import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import {
  type Asset,
  type Budget,
  type BuiltTx,
  type Data,
  type IEvaluator,
  mConStr1,
  mConStr2,
  MeshWallet,
  mint,
  type PartEntry,
  type RedeemerTagType,
  spend,
  TxBuilder,
  TxError,
  validity,
  YaciProvider,
} from "@meshsdk/core";
import { deserializeTx } from "@meshsdk/core-cst";
import { beforeAll, describe, expect, it } from "vitest";

import { type Agreement, type AgreementDatum, plutusAddressFromBech32 } from "./agreements.js";
import {
  ADA,
  CofiContract,
  depositParts,
  launchCofiSettings,
  type Payment,
  payoutOutputs,
  refundPayments,
  settlePayments,
  TX_TTL_MS,
} from "./cofi.js";
import { hasBundledBlueprint, LANGUAGE_VERSION } from "./blueprint.js";
import { resolveNetwork, waitForTx, waitUntil } from "./node.js";
import { chainTime, paymentKeyHash, settingsRefFor } from "./settings.js";
import { launchWalletSettings, mintSmartWallet, OrgWallet } from "./wallets.js";

// End-to-end attack tests of the co-financing protocol on a real local devnet
// (Yaci DevKit), spec/cofi.md §8.2 cases 5, 12, 13 and 16 and SCRUM-34. The
// Aiken suite checks these rules against mock transactions; here a real node
// refuses them:
//
//   • Refund before the deadline, with a lower bound before it (R1) and with
//     no lower bound at all (R2), §5.9.1;
//   • Deposit from the member's personal wallet instead of the organization's
//     Smart Wallet (D1), §5.7.3;
//   • Settle with a missing share (S1), §5.8.1;
//   • Settle that sends the fee to another address (S2), §5.8.5.
//
// The builders of ./cofi.ts refuse these transactions before building them,
// so the test puts them together by hand from the same parts. Each one is
// tried in two layers:
//
//   (a) built with Mesh's default evaluator, which runs the scripts locally:
//       the build fails with the cofi spend as the only failing script;
//   (b) built with a fixed execution budget (no script runs), signed and
//       submitted: the node runs the scripts and refuses the transaction,
//       naming the agreement's spend as the only failing script.
//
// Layer (a) alone would only prove Mesh's evaluator; layer (b) proves the
// ledger. After each rejection the agreement UTxO, its datum and the balances
// involved must be unchanged. The blueprint is built without traces, so the
// node does not say which check failed: a positive control (the same
// hand-built transaction, accepted once the rule holds) shows the rejection
// comes from the rule and not from how the transaction was put together.
//
// Like ./cofi.integration.test.ts it runs ONLY when a devnet is live
// (INDEXER_URL) and the on-chain blueprint was bundled.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();

// When set (by `just test`), a skip is a failure once a devnet is live.
const requireDevnet = (process.env.CARDANO_INIT_REQUIRE_DEVNET ?? "").trim() !== "";
if (requireDevnet && indexerUrl !== "" && !hasBundledBlueprint()) {
  describe("cofi rejections on a Yaci devnet", () => {
    it("must run under CARDANO_INIT_REQUIRE_DEVNET (devnet is live)", () => {
      throw new Error("Devnet is live but no bundled blueprint: build the on-chain component first.");
    });
  });
}

const ADA_1 = 1_000_000n;
const FEE_BPS = 25;
const ADA_FEE_MIN = 2n * ADA_1;
const MAX_DURATION = 90 * 24 * 3_600_000;
// A 100 ADA invoice at 25 bps is 0.25 ADA, below the 2 ADA minimum: the fee is
// 2 ADA, split pro rata 80/20 → 1.6/0.4.
const PARTIES = [
  { org: "A", amount: 80n * ADA_1, fee: 1_600_000n },
  { org: "B", amount: 20n * ADA_1, fee: 400_000n },
] as const;
const TOTAL = 100n * ADA_1;
const FEE = 2n * ADA_1;
/** Agreement Y expires this long after it opens. */
const REFUND_DEADLINE_MS = 60_000;
/** Chain time waited past the deadline before the Refund control, as in SCRUM-33. */
const REFUND_SLACK_MS = 2_000;
/** Chain time waited after a rejection before checking that nothing changed. */
const REJECTION_GRACE_MS = 3_000;
// Spec §5.2.
const SETTLE: Data = mConStr1([]);
const REFUND: Data = mConStr2([]);
const CLOSE: Data = mConStr1([]);

/**
 * What the node answers for a transaction whose script fails (phase 2). Yaci
 * Store passes the node's error on in plain text, with the failing script's
 * bytes, hash, error and `ScriptInfo`:
 *
 *   ConwayUtxowFailure (UtxoFailure (UtxosFailure (ValidationTagMismatch
 *   (IsValid True) (FailedUnexpectedly (PlutusFailure "The PlutusV3 script
 *   failed: ... ScriptInfo: SpendingScript (TxOutRef {txOutRefId = ...,
 *   txOutRefIdx = ...}) ...
 */
const SCRIPT_FAILURE = /ValidationTagMismatch \(IsValid True\) \(FailedUnexpectedly \(PlutusFailure/;

const REDEEMER_TAGS: RedeemerTagType[] = ["SPEND", "MINT", "CERT", "REWARD", "VOTE", "PROPOSE"];

/**
 * Prices every redeemer at an equal share of the transaction's maximum budget
 * without running any script, so a transaction whose script fails still gets
 * built, signed and submitted: the node is then the one that evaluates it.
 */
function fixedBudget(max: Budget): IEvaluator {
  return {
    async evaluateTx(tx: string) {
      const redeemers = deserializeTx(tx).witnessSet().redeemers()?.values() ?? [];
      const n = Math.max(redeemers.length, 1);
      const budget = { mem: Math.floor(max.mem / n), steps: Math.floor(max.steps / n) };
      return redeemers.map((r) => ({ tag: REDEEMER_TAGS[r.tag()]!, index: Number(r.index()), budget }));
    },
  };
}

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

(canRun ? describe : describe.skip)("cofi rejections on a Yaci devnet", () => {
  const provider = new YaciProvider(indexerUrl, adminUrl);

  type Actor = { wallet: MeshWallet; address: string; keyHash: string };
  type Org = { label: string; member: Actor; wallet: OrgWallet };

  let network: Awaited<ReturnType<typeof resolveNetwork>>;
  /** Protocol admin, opener and keeper (it pays Open, Settle and Refund). */
  let admin: Actor;
  let feeAddress: string;
  let orgs: Record<"A" | "B", Org>;
  let opener: CofiContract;
  /** Mesh's default builder: it runs the scripts locally while it builds. */
  let local: TxBuilder;
  /** A builder that runs no script: the node evaluates what it submits. */
  let unevaluated: TxBuilder;
  let coinsPerUtxoSize: number;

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
    return { label, member, wallet };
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
    feeAddress = (await freshActor()).address;

    const launch = await launchCofiSettings({
      provider,
      wallet: admin.wallet,
      network,
      params: {
        feeBps: FEE_BPS,
        feeAddress: plutusAddressFromBech32(feeAddress),
        maxDuration: MAX_DURATION,
        currencies: [{ currency: ADA, feeMin: ADA_FEE_MIN }],
      },
    });
    await submit(launch.built);
    const settings = settingsRefFor(launch.deployment, 0);
    opener = new CofiContract({ provider, network, wallet: admin.wallet, settings });

    orgs = {
      A: await createOrg("A", ["10", "1000"], 200n * ADA_1),
      B: await createOrg("B", ["10", "1000"], 50n * ADA_1),
    };

    local = new TxBuilder({ network, provider });
    const { params } = await local.chain();
    const max = { mem: Number(params.maxTxExMem), steps: Number(params.maxTxExSteps) };
    expect(max.mem > 0 && max.steps > 0).toBe(true);
    unevaluated = new TxBuilder({ network, provider, evaluator: fixedBudget(max) });
    coinsPerUtxoSize = params.coinsPerUtxoSize;
  }, 900_000);

  /**
   * The spend and the burn of Settle and Refund, plus the payouts. A replica of
   * the private `CofiContract.closeParts`: `settle()` and `refund()` check the
   * rules before they build, so they cannot make these transactions. The
   * positive controls show the replica is faithful.
   */
  function closeParts(agreement: Agreement, redeemer: Data, payments: Payment[]): PartEntry[] {
    const script = { code: opener.script.code, version: LANGUAGE_VERSION };
    return [
      spend.plutus({ utxo: agreement.utxo, script, redeemer: { data: redeemer }, label: "agreement" }),
      mint.plutus({
        script,
        redeemer: { data: CLOSE },
        assets: { [agreement.datum.agreementId]: -1n },
        label: "close",
      }),
      ...payoutOutputs(payments, agreement.datum.agreementId, 0, coinsPerUtxoSize),
    ];
  }

  /** What Settle must pay (spec §5.8.5), without the "every share is in" guard; `feeTo` diverts the fee. */
  const settleTo = (d: AgreementDatum, base: bigint, feeTo = d.feeAddress): Payment[] => [
    { address: d.supplier, currency: ADA, quantity: TOTAL },
    { address: feeTo, currency: ADA, quantity: FEE },
    { address: d.openerRefund, currency: ADA, quantity: base },
  ];

  /** Layer (a): Mesh's local evaluator refuses the build, and only the cofi spend fails. */
  async function expectLocalFailure(parts: PartEntry[], payer: MeshWallet) {
    const error = await local.build(parts, { payer }).then(
      () => undefined,
      (e: unknown) => e,
    );
    if (!TxError.is(error, "EVALUATION_FAILED")) throw new Error(`expected EVALUATION_FAILED, got ${String(error)}`);
    expect(error.details.failures.map((f) => [f.part, f.label])).toEqual([["spend", "agreement"]]);
  }

  /**
   * Layer (b): built without running the scripts, signed and submitted, the
   * node refuses it. The only failing script is the spend of `spent`, the
   * agreement UTxO as `txHash#index`.
   */
  async function expectNodeRejection(parts: PartEntry[], payer: MeshWallet, spent: string) {
    const built = await unevaluated.build(parts, { payer });
    await built.sign();
    const error = await built.submit().then(
      () => undefined,
      (e: unknown) => e,
    );
    if (!TxError.is(error, "REJECTED")) throw new Error(`expected REJECTED, got ${String(error)}`);
    const cause = String(error.cause);
    expect(cause).toContain('"status":400');
    expect(cause).toMatch(SCRIPT_FAILURE);
    const [txHash, index] = spent.split("#");
    expect(cause.match(/ScriptInfo: \w+/g)).toEqual(["ScriptInfo: SpendingScript"]);
    expect(cause).toContain(`SpendingScript (TxOutRef {txOutRefId = ${txHash}, txOutRefIdx = ${index}})`);
  }

  /** Where the agreement is, its datum, and the `watched` balances. */
  async function state(agreementId: string, watched: (() => Promise<bigint>)[]) {
    const { utxo } = await opener.fetchAgreement(agreementId);
    return {
      at: `${utxo.input.txHash}#${utxo.input.outputIndex}`,
      datum: utxo.output.plutusData,
      balances: await Promise.all(watched.map((f) => f())),
    };
  }

  /** Both layers refuse the transaction, and nothing has changed a few seconds of chain time later. */
  async function expectRejected(
    id: string,
    parts: PartEntry[],
    payer: MeshWallet,
    watched: (() => Promise<bigint>)[],
  ) {
    const before = await state(id, watched);
    await expectLocalFailure(parts, payer);
    await expectNodeRejection(parts, payer, before.at);
    await waitUntil(provider, (await chainTime(provider)) + REJECTION_GRACE_MS);
    expect(await state(id, watched)).toEqual(before);
  }

  /** Open an agreement between A and B (80/20 ADA) with `deadline`, paid by the admin. */
  async function open(name: string, deadline: number) {
    const supplier = (await freshActor()).address;
    const opened = await opener.openAgreement({
      invoiceHash: createHash("sha256").update(`rejections ${name}`).digest("hex"),
      supplier,
      currency: ADA,
      parties: PARTIES.map((p) => ({
        wallet: orgs[p.org].wallet.identity,
        amount: p.amount,
        refundTo: orgs[p.org].member.address,
      })),
      deadline,
    });
    await submit(opened.built, [], opener.script.address);
    expect(opened.datum.parties.map((p) => p.fee)).toEqual(PARTIES.map((p) => p.fee));
    return { ...opened, supplier };
  }

  /** The official Deposit of party `ix` from its Smart Wallet, paid by the admin. */
  async function deposit(id: string, ix: 0 | 1) {
    const org = orgs[PARTIES[ix].org];
    const built = await opener.deposit(id, ix, {
      wallet: org.wallet,
      signers: [org.member.keyHash],
    });
    await submit(built, [admin.wallet, org.member.wallet], opener.script.address);
  }

  const lovelaceOf = (agreement: Agreement): bigint =>
    quantityOf(agreement.utxo.output.amount, "lovelace");

  it(
    "Refund before the deadline is refused (R1, R2), and accepted once it passes",
    async () => {
      const deadline = (await chainTime(provider)) + REFUND_DEADLINE_MS;
      const { agreementId: id } = await open("Y", deadline);
      expect(await chainTime(provider)).toBeLessThan(deadline - 15_000);
      await deposit(id, 0);

      const agreement = await opener.fetchAgreement(id);
      const payments = refundPayments(agreement.datum, lovelaceOf(agreement));
      const member = orgs.A.member.address;
      const watched = [
        () => balanceAt(admin.address, "lovelace"),
        () => balanceAt(member, "lovelace"),
      ];

      // R1: the range starts before the deadline.
      const now = await chainTime(provider);
      expect(now).toBeLessThan(deadline);
      await expectRejected(
        id,
        [...closeParts(agreement, REFUND, payments), validity({ from: now })],
        admin.wallet,
        watched,
      );

      // R2: no lower bound at all (-infinity).
      await expectRejected(id, closeParts(agreement, REFUND, payments), admin.wallet, watched);

      // Control: the same transaction once the deadline has passed.
      await waitUntil(provider, deadline + REFUND_SLACK_MS);
      const memberBefore = await balanceAt(member, "lovelace");
      const built = await unevaluated.build(
        [...closeParts(agreement, REFUND, payments), validity({ from: deadline })],
        { payer: admin.wallet },
      );
      await submit(built, [], admin.address);
      expect((await balanceAt(member, "lovelace")) - memberBefore, "member A refund").toBe(
        81_600_000n,
      );
      await expect(opener.fetchAgreement(id)).rejects.toThrow(/is not live/);
    },
    600_000,
  );

  it(
    "Settle with a missing share (S1), a Deposit from a personal wallet (D1) and a diverted fee (S2) are refused",
    async () => {
      const opened = await open("X", (await chainTime(provider)) + 3_600_000);
      const id = opened.agreementId;
      const { supplier } = opened;
      await deposit(id, 0);
      const settleWatched = [
        () => balanceAt(admin.address, "lovelace"),
        () => balanceAt(supplier, "lovelace"),
        () => balanceAt(feeAddress, "lovelace"),
      ];
      const untilNow = async (deadline: number) =>
        Math.min((await chainTime(provider)) + TX_TTL_MS, deadline);

      // S1: Settle with only A's share in.
      const ag = await opener.fetchAgreement(id);
      let until = await untilNow(ag.datum.deadline);
      await expectRejected(
        id,
        [...closeParts(ag, SETTLE, settleTo(ag.datum, opened.base)), validity({ until })],
        admin.wallet,
        settleWatched,
      );

      // D1: B's share paid by its member's personal wallet, without spending
      // the Smart Wallet: only the agreement's own spend and continuation.
      const full = depositParts({
        cofi: {
          address: opener.script.address,
          script: { code: opener.script.code, version: LANGUAGE_VERSION },
        },
        agreement: ag,
        partyIx: 1,
        wallet: {
          script: orgs.B.wallet.script,
          datum: orgs.B.wallet.datum,
          ...(await orgs.B.wallet.fetch()),
          signers: [orgs.B.member.keyHash],
        },
        validUntil: until,
        coinsPerUtxoSize,
      });
      const own = full.filter((p) => p.label === "agreement");
      expect(own.map((p) => p.kind)).toEqual(["spend", "output"]);
      await expectRejected(id, [...own, validity({ until })], orgs.B.member.wallet, [
        () => balanceAt(orgs.B.member.address, "lovelace"),
        () => walletHolding(orgs.B, "lovelace"),
      ]);

      // Control of D1: B's official Deposit, from its Smart Wallet.
      const walletBefore = await walletHolding(orgs.B, "lovelace");
      await deposit(id, 1);
      expect(walletBefore - (await walletHolding(orgs.B, "lovelace")), "wallet B").toBe(
        20_400_000n,
      );

      const ready = await opener.fetchAgreement(id);
      expect(settleTo(ready.datum, opened.base)).toEqual(
        settlePayments(ready.datum, lovelaceOf(ready)),
      );

      // S2: every share is in, but the fee goes to the keeper.
      until = await untilNow(ready.datum.deadline);
      await expectRejected(
        id,
        [
          ...closeParts(
            ready,
            SETTLE,
            settleTo(ready.datum, opened.base, plutusAddressFromBech32(admin.address)),
          ),
          validity({ until }),
        ],
        admin.wallet,
        settleWatched,
      );

      // Control of S1 and S2: the honest Settle, built the same way.
      const feeBefore = await balanceAt(feeAddress, "lovelace");
      until = await untilNow(ready.datum.deadline);
      const built = await unevaluated.build(
        [...closeParts(ready, SETTLE, settleTo(ready.datum, opened.base)), validity({ until })],
        { payer: admin.wallet },
      );
      await submit(built, [], supplier);
      expect(await balanceAt(supplier, "lovelace"), "supplier").toBe(TOTAL);
      expect((await balanceAt(feeAddress, "lovelace")) - feeBefore, "fee address").toBe(FEE);
      await expect(opener.fetchAgreement(id)).rejects.toThrow(/is not live/);
    },
    600_000,
  );
});
