import type { BuiltTx } from "@meshsdk/core";

import { type Agreement, agreementStatus } from "./agreements.js";
import type { CofiContract } from "./cofi.js";

// The keeper (spec/cofi.md §2, §9.9): a service run by the protocol operator
// that closes agreements as soon as they can be closed. Settle once every
// share is in, Refund once the deadline has passed. Both are permissionless and
// their destinations are fixed in the datum, so the keeper's wallet only pays
// the network fee: it can delay a payout by being down, never divert one.

/**
 * How close to the deadline a ready agreement is still settled. Closer than
 * this, a Settle would likely reach the chain after the deadline and be
 * rejected, so the keeper waits and refunds it instead.
 */
export const SETTLE_MARGIN_MS = 2 * 60_000;

export type KeeperMove =
  | { kind: "settle" | "refund" }
  | { kind: "wait"; reason: string };

/** What the keeper does with `agreement` at `now` (POSIX ms, chain time). Pure. */
export function keeperMove(
  agreement: Pick<Agreement, "datum">,
  now: number,
  marginMs = SETTLE_MARGIN_MS,
): KeeperMove {
  const { datum } = agreement;
  const status = agreementStatus(datum, now);
  switch (status.state) {
    case "expired":
      return { kind: "refund" };
    case "ready":
      return datum.deadline - now >= marginMs
        ? { kind: "settle" }
        : { kind: "wait", reason: "every share is in, but the deadline is too close: refund once it passes" };
    default:
      return {
        kind: "wait",
        reason: `${status.deposited} of ${datum.parties.length} shares reserved, until ${new Date(datum.deadline).toISOString()}`,
      };
  }
}

/** What a round needs of the contract: its payer is the keeper's wallet. */
export type KeeperContract = Pick<CofiContract, "listAgreements" | "fetchAgreement" | "settle" | "refund">;

export type KeeperContext = {
  contract: KeeperContract;
  /** The chain's time, POSIX ms. */
  now: () => Promise<number>;
  /** Sign and submit, then wait until it is on chain. Returns the tx hash. */
  send: (built: BuiltTx) => Promise<string>;
  /** Only report what would be sent. */
  dryRun?: boolean;
  marginMs?: number;
  log?: (line: string) => void;
};

export type KeeperOutcome = { agreementId: string } & (
  | { result: "sent"; kind: "settle" | "refund"; txHash: string }
  | { result: "would-send"; kind: "settle" | "refund" }
  | { result: "waiting"; reason: string }
  /** Someone else closed it first: nothing lost, the payout is the same. */
  | { result: "closed-by-other"; kind: "settle" | "refund" }
  | { result: "failed"; kind: "settle" | "refund"; error: string }
);

const firstLine = (err: unknown) =>
  (err instanceof Error ? err.message : typeof err === "string" ? err : JSON.stringify(err) ?? String(err))
    .split("\n")[0]!
    .slice(0, 300);

/** Whether the agreement is still at the cofi address. Unsure counts as live. */
async function stillLive(contract: KeeperContract, agreementId: string): Promise<boolean> {
  try {
    await contract.fetchAgreement(agreementId);
    return true;
  } catch (err) {
    return !/is not live/.test(firstLine(err));
  }
}

/**
 * One pass over the live agreements: settle the ready ones, refund the
 * expired ones, one transaction at a time, each confirmed before the next so
 * the keeper's wallet never spends an input twice. A failure on one agreement
 * is reported and the round goes on. Throws only if the listing fails.
 */
export async function keeperRound(ctx: KeeperContext): Promise<KeeperOutcome[]> {
  const log = ctx.log ?? (() => {});
  const agreements = await ctx.contract.listAgreements();
  const planned = await ctx.now();
  const outcomes: KeeperOutcome[] = [];

  for (const agreement of agreements) {
    const agreementId = agreement.datum.agreementId;
    const first = keeperMove(agreement, planned, ctx.marginMs);
    if (first.kind === "wait") {
      outcomes.push({ agreementId, result: "waiting", reason: first.reason });
      log(`${agreementId}: waiting, ${first.reason}`);
      continue;
    }
    if (ctx.dryRun) {
      outcomes.push({ agreementId, result: "would-send", kind: first.kind });
      log(`${agreementId}: would ${first.kind}`);
      continue;
    }
    // Earlier transactions of this round took time: look again before sending.
    const now = await ctx.now();
    const move = keeperMove(agreement, now, ctx.marginMs);
    if (move.kind === "wait") {
      outcomes.push({ agreementId, result: "waiting", reason: move.reason });
      log(`${agreementId}: waiting, ${move.reason}`);
      continue;
    }
    const { kind } = move;
    try {
      const built =
        kind === "settle"
          ? await ctx.contract.settle(agreementId, now)
          : await ctx.contract.refund(agreementId, now);
      const txHash = await ctx.send(built);
      outcomes.push({ agreementId, result: "sent", kind, txHash });
      log(`${agreementId}: ${kind === "settle" ? "settled" : "refunded"} in ${txHash}`);
    } catch (err) {
      if (!(await stillLive(ctx.contract, agreementId))) {
        outcomes.push({ agreementId, result: "closed-by-other", kind });
        log(`${agreementId}: closed by someone else first`);
      } else {
        const error = firstLine(err);
        outcomes.push({ agreementId, result: "failed", kind, error });
        log(`${agreementId}: ${kind} failed: ${error}`);
      }
    }
  }
  return outcomes;
}
