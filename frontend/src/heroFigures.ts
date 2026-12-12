import { type Agreement, agreementStatus } from "./protocol/agreements";

/** What the opening figures say about the live agreements. Pure. */
export type HeroFigures = {
  live: number;
  /** Ready to settle: every share is in and the deadline has not passed. */
  ready: number;
  /** Whole ADA of the invoices of the live ADA agreements. */
  invoiced: bigint;
  /** Whole ADA of their shares already reserved. */
  reserved: bigint;
};

const LOVELACE = 1_000_000n;

export function heroFigures(agreements: readonly Agreement[], now: number): HeroFigures {
  let ready = 0;
  let invoiced = 0n;
  let reserved = 0n;
  for (const { datum } of agreements) {
    if (agreementStatus(datum, now).state === "ready") ready += 1;
    if (datum.currency.policy !== "") continue;
    for (const party of datum.parties) {
      invoiced += party.amount;
      if (party.deposited) reserved += party.amount;
    }
  }
  return { live: agreements.length, ready, invoiced: invoiced / LOVELACE, reserved: reserved / LOVELACE };
}

/**
 * The agreement the opening shows: a live one with some shares in and some to
 * go (the most advanced), else one with all of them in, else the one closest to
 * its deadline. Expired ones only when nothing else is live.
 */
export function featuredAgreement(agreements: readonly Agreement[], now: number): Agreement | undefined {
  const share = ({ datum }: Agreement) => {
    const total = datum.parties.reduce((sum, p) => sum + p.amount, 0n);
    const reserved = datum.parties.reduce((sum, p) => sum + (p.deposited ? p.amount : 0n), 0n);
    return total === 0n ? 0 : Number((reserved * 10_000n) / total);
  };
  const live = agreements.filter((a) => a.datum.deadline > now);
  const pool = live.length > 0 ? live : [...agreements];
  const rank = (a: Agreement) => {
    const s = share(a);
    return s > 0 && s < 10_000 ? 2 : s === 10_000 ? 1 : 0;
  };
  return [...pool].sort(
    (a, b) => rank(b) - rank(a) || share(b) - share(a) || a.datum.deadline - b.datum.deadline,
  )[0];
}
