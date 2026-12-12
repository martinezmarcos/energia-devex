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
