import { Fragment, useLayoutEffect, useRef } from "react";

/**
 * A heading that comes into focus word by word: every word starts blurred,
 * and a focusing frame travels from one to the next, stretching to each
 * word's measured box and sharpening it as it lands. The frame bows out at
 * the end. Without motion (or before the fonts are in) the heading is simply
 * there.
 */
export function FocusTitle({ id, className, text }: { id?: string; className?: string; text: string }) {
  const heading = useRef<HTMLHeadingElement>(null);
  const frame = useRef<HTMLSpanElement>(null);
  const words = useRef<(HTMLSpanElement | null)[]>([]);
  const list = text.split(" ");

  useLayoutEffect(() => {
    const h = heading.current;
    const f = frame.current;
    if (h === null || f === null) return;
    const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
    if (reduce || typeof f.animate !== "function") {
      h.classList.remove("is-focusing");
      return;
    }
    const running: Animation[] = [];
    let cancelled = false;
    // Measure only once the face is in, or the boxes are the fallback's.
    void document.fonts.ready.then(() => {
      if (cancelled) return;
      const box = h.getBoundingClientRect();
      const rects = words.current.map((w) => w!.getBoundingClientRect());
      const pad = 0.06 * parseFloat(getComputedStyle(h).fontSize);
      const at = (r: DOMRect) => ({
        transform: `translate(${r.left - box.left - pad}px, ${r.top - box.top - pad * 0.4}px)`,
        width: `${r.width + pad * 2}px`,
        height: `${r.height + pad * 0.8}px`,
      });
      const lead = 260; // before the first word
      const step = 150; // from one word to the next
      const settle = 420; // the last word, then the frame goes
      const total = lead + step * (rects.length - 1) + settle;
      const keyframes: Keyframe[] = [{ offset: 0, opacity: 0, ...at(rects[0]!) }];
      keyframes.push({ offset: lead / total, opacity: 1, ...at(rects[0]!), easing: "cubic-bezier(0.7, 0, 0.25, 1)" });
      rects.slice(1).forEach((r, i) => {
        keyframes.push({ offset: (lead + step * (i + 1)) / total, opacity: 1, ...at(r), easing: "cubic-bezier(0.7, 0, 0.25, 1)" });
      });
      keyframes.push({ offset: (total - 160) / total, opacity: 1, ...at(rects[rects.length - 1]!) });
      keyframes.push({ offset: 1, opacity: 0, ...at(rects[rects.length - 1]!) });
      running.push(f.animate(keyframes, { duration: total, fill: "both" }));
      words.current.forEach((w, i) => {
        running.push(
          w!.animate(
            [
              { filter: "blur(14px)", opacity: 0.18 },
              { filter: "blur(0px)", opacity: 1 },
            ],
            { duration: 420, delay: lead + step * i - 60, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)", fill: "both" },
          ),
        );
      });
      h.classList.remove("is-focusing");
    });
    return () => {
      cancelled = true;
      running.forEach((a) => a.cancel());
    };
  }, [text]);

  return (
    <h1 id={id} ref={heading} className={`${className ?? ""} focus-title is-focusing`} aria-label={text}>
      <span ref={frame} className="focus-frame" aria-hidden="true" />
      {list.map((word, i) => (
        <Fragment key={i}>
          {i > 0 && " "}
          <span
            ref={(el) => {
              words.current[i] = el;
            }}
            className="focus-word"
            aria-hidden="true"
          >
            {word}
          </span>
        </Fragment>
      ))}
    </h1>
  );
}
