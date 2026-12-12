// The ring cofi draws everywhere (the logo, the opening, each agreement): an
// invoice as a circle, cut into one arc per party, each as long as its share.
// Pure geometry, so it is tested without a browser.

export type RingPart = {
  /** The party's share, in any unit: only the proportions matter. */
  weight: bigint;
  /** Whether the party has reserved its share. */
  done: boolean;
};

export type RingArc = {
  index: number;
  /** Degrees clockwise from 12 o'clock. */
  start: number;
  end: number;
  done: boolean;
};

/**
 * One arc per part, in order from 12 o'clock, each proportional to its weight,
 * with `gap` degrees between neighbours. A single part closes the circle less
 * the gap; parts of zero weight get no arc.
 */
export function ringArcs(parts: readonly RingPart[], gap = 3): RingArc[] {
  const total = parts.reduce((sum, p) => sum + (p.weight > 0n ? p.weight : 0n), 0n);
  if (total === 0n) return [];
  const shown = parts.filter((p) => p.weight > 0n).length;
  const free = 360 - gap * shown;
  const arcs: RingArc[] = [];
  let at = gap / 2;
  parts.forEach((part, index) => {
    if (part.weight <= 0n) return;
    // Thousandths of the circle, so bigint shares become a safe number.
    const sweep = (Number((part.weight * 100_000n) / total) / 100_000) * free;
    arcs.push({ index, start: at, end: at + sweep, done: part.done });
    at += sweep + gap;
  });
  return arcs;
}

const point = (cx: number, cy: number, r: number, degrees: number) => {
  const radians = ((degrees - 90) * Math.PI) / 180;
  return `${(cx + r * Math.cos(radians)).toFixed(3)} ${(cy + r * Math.sin(radians)).toFixed(3)}`;
};

/** The SVG path of an arc of radius `r` around (cx, cy). */
export function arcPath(cx: number, cy: number, r: number, start: number, end: number): string {
  const large = end - start > 180 ? 1 : 0;
  return `M ${point(cx, cy, r, start)} A ${r} ${r} 0 ${large} 1 ${point(cx, cy, r, end)}`;
}
