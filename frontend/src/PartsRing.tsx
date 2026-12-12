import { useId, type ReactNode } from "react";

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
  const id = useId();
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
        <defs>
          <linearGradient id={id} className="reflection" x1="10" x2="90" y1="90" y2="10" gradientUnits="userSpaceOnUse">
            <stop stopColor="#787b87" />
            <stop offset=".22" stopColor="#edeff7" />
            <stop offset=".53" stopColor="#979ba6" />
            <stop offset=".82" stopColor="#fff" />
            <stop offset="1" stopColor="#babdc7" />
          </linearGradient>
          <linearGradient id={id + "-satin"} x2="80" y2="100" gradientUnits="userSpaceOnUse">
            <stop stopColor="#35373f" />
            <stop offset=".5" stopColor="#565860" />
            <stop offset="1" stopColor="#292a30" />
          </linearGradient>
        </defs>
        <circle className="ring-track" cx="50" cy="50" r={r} strokeWidth={thickness} />
        {arcs.map((arc, i) => {
          const d = arcPath(50, 50, r, arc.start, arc.end);
          const party = arc.index % PART_COLORS.length;
          const delay = animate && arc.done ? 850 + i * 180 : 0;
          return (
            <g key={arc.index} style={{ animationDelay: `${delay}ms` }}>
              <path
                className={arc.done ? "ring-arc ring-arc-done" : "ring-arc"}
                d={d}
                pathLength={100}
                strokeWidth={thickness}
                stroke={`url(#${id}${arc.done ? "" : "-satin"})`}
              />
              {/* An inlaid outer edge keeps the party visible in either state. */}
              <path
                className="ring-inlay"
                d={arcPath(50, 50, 49.3, arc.start, arc.end)}
                fill="none"
                strokeWidth={size >= 100 ? 0.95 : 2.5}
                stroke={PART_COLORS[party]}
                strokeDasharray={["none", "5 1", "2 1", "1 1", "4 1 1 1"][party]}
              />
            </g>
          );
        })}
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
