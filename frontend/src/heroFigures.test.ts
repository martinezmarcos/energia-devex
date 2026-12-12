import { describe, expect, it } from "vitest";

import { heroFigures } from "./heroFigures";
import type { Agreement } from "./protocol/agreements";

const NOW = 1_800_000_000_000;
const ADA = { policy: "", name: "" };
const TUSD = { policy: "ab".repeat(28), name: "74555344" };

function agreement(currency: typeof ADA, deadline: number, parties: [number, boolean][]): Agreement {
  return {
    datum: {
      currency,
      deadline,
      parties: parties.map(([ada, deposited]) => ({ amount: BigInt(ada) * 1_000_000n, fee: 0n, deposited })),
    },
  } as unknown as Agreement;
}

describe("heroFigures", () => {
  it("counts the live agreements and adds up the ADA ones, in whole ADA", () => {
    const figures = heroFigures(
      [
        agreement(ADA, NOW + 1, [
          [800, true],
          [200, false],
        ]),
        agreement(ADA, NOW + 1, [
          [400, true],
          [100, true],
        ]),
        agreement(TUSD, NOW + 1, [
          [9_000, true],
          [1_000, true],
        ]),
        // Expired with every share in: not ready, its money still counts.
        agreement(ADA, NOW, [
          [50, true],
          [50, true],
        ]),
      ],
      NOW,
    );
    expect(figures).toEqual({ live: 4, ready: 2, invoiced: 1_600n, reserved: 1_400n });
  });

  it("is all zero with no agreements", () => {
    expect(heroFigures([], NOW)).toEqual({ live: 0, ready: 0, invoiced: 0n, reserved: 0n });
  });
});
