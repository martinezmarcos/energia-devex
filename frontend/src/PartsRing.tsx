import type { ReactNode } from "react";

import { arcPath, type RingPart, ringArcs } from "./ringGeometry";

/** Each party's colour, in party order (A, B, C, D, E): the same on every screen. */
export const PART_COLORS = ["var(--part-a)", "var(--part-b)", "var(--part-c)", "var(--part-d)", "var(--part-e)"];

/**
 * An invoice as a ring: one arc per party, solid once it has reserved, faint
 * while it has not. `children` sits in the middle. With `animate`, the arcs
 * draw themselves in once, when the ring first appears.
 */
export function PartsRing({
  parts,
  size,
  thickness,
  gap = 3,
  animate = false,
  label,
  children,
  className,
}: {
  parts: readonly RingPart[];
  size: number;
  thickness: number;
  gap?: number;
  animate?: boolean;
  /** What the ring says, for assistive technology. Omit for a decorative ring. */
  label?: string;
  children?: ReactNode;
  className?: string;
}) {
  const r = 50 - thickness / 2;
  const arcs = ringArcs(parts, gap);
  return (
    <div
      className={`ring${animate ? " ring-animate" : ""}${className === undefined ? "" : ` ${className}`}`}
      style={{ width: size, height: size }}
      role={label === undefined ? undefined : "img"}
      aria-label={label}
      aria-hidden={label === undefined ? true : undefined}
    >
      <svg viewBox="0 0 100 100" aria-hidden="true">
        <circle className="ring-track" cx="50" cy="50" r={r} strokeWidth={thickness} />
        {arcs.map((arc, i) => (
          <path
            key={arc.index}
            className={arc.done ? "ring-arc ring-arc-done" : "ring-arc"}
            d={arcPath(50, 50, r, arc.start, arc.end)}
            pathLength={100}
            strokeWidth={thickness}
            style={{ stroke: PART_COLORS[arc.index % PART_COLORS.length], animationDelay: `${i * 140}ms` }}
          />
        ))}
      </svg>
      {children !== undefined && <div className="ring-center">{children}</div>}
    </div>
  );
}

/** The mark: an invoice ring, two shares in and one to go. */
export function BrandMark({ size = 30 }: { size?: number }) {
  return (
    <PartsRing
      className="brand-mark"
      size={size}
      thickness={17}
      gap={8}
      parts={[
        { weight: 55n, done: true },
        { weight: 28n, done: true },
        { weight: 17n, done: false },
      ]}
    />
  );
}
