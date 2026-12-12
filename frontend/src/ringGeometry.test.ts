import { describe, expect, it } from "vitest";

import { arcPath, ringArcs } from "./ringGeometry";

describe("ringArcs", () => {
  it("cuts the circle in proportion to each share, with gaps between", () => {
    const arcs = ringArcs(
      [
        { weight: 800n, done: true },
        { weight: 200n, done: false },
      ],
      4,
    );
    expect(arcs).toHaveLength(2);
    expect(arcs[0]).toMatchObject({ index: 0, start: 2, done: true });
    expect(arcs[0]!.end).toBeCloseTo(2 + 0.8 * 352);
    expect(arcs[1]!.start).toBeCloseTo(arcs[0]!.end + 4);
    expect(arcs[1]!.end).toBeCloseTo(358);
    expect(arcs[1]!.done).toBe(false);
  });

  it("keeps the party's index when a share is zero", () => {
    const arcs = ringArcs([
      { weight: 0n, done: false },
      { weight: 5n, done: true },
    ]);
    expect(arcs.map((a) => a.index)).toEqual([1]);
    expect(arcs[0]!.end - arcs[0]!.start).toBeCloseTo(357);
  });

  it("draws nothing without shares", () => {
    expect(ringArcs([])).toEqual([]);
    expect(ringArcs([{ weight: 0n, done: true }])).toEqual([]);
  });
});

describe("arcPath", () => {
  it("starts at 12 o'clock and uses the large arc past half a turn", () => {
    expect(arcPath(10, 10, 5, 0, 90)).toBe("M 10.000 5.000 A 5 5 0 0 1 15.000 10.000");
    expect(arcPath(10, 10, 5, 0, 270)).toContain(" 0 1 1 ");
  });
});
