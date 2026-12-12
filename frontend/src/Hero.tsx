import { useEffect, useRef, useState } from "react";
import { currencyInfo, formatAmount } from "./amounts";
import type { DemoTreasury, TestToken } from "./deployment";
import { agreementView, formatCountdown } from "./detailView";
import { featuredAgreement, heroFigures } from "./heroFigures";
import { FocusTitle } from "./FocusTitle";
import { PartsRing } from "./PartsRing";
import type { Agreement } from "./protocol/agreements";
import { hashOf } from "./routes";
import type { Reading } from "./useCofi";

const whole = new Intl.NumberFormat("es-AR");

/**
 * The opening of the home page: what cofi does, the two ways in, and one live
 * agreement drawn as the ring its parties complete. Then the live figures and
 * how an agreement goes, in the same ring.
 */
export function Hero({
  reading,
  now,
  treasuries,
  testToken,
  onCreate,
  onTreasuries,
}: {
  reading: Reading<Agreement[]>;
  now: number;
  treasuries: DemoTreasury[];
  testToken: TestToken | undefined;
  onCreate: (() => void) | null;
  onTreasuries: () => void;
}) {
  const agreements = reading.kind === "ok" ? reading.value : [];
  const figures = reading.kind === "ok" ? heroFigures(agreements, now) : null;
  const featured = featuredAgreement(agreements, now);
  const stepsRef = useInView<HTMLOListElement>();

  return (
    <>
      <section className="hero" aria-labelledby="hero-title">
        <div className="hero-copy">
          <FocusTitle id="hero-title" className="hero-title" text={TITLE} />
          <p className="hero-lead">
            Cada organización reserva su parte desde su tesorería. Cuando el círculo se completa, el proveedor cobra
            todo; si vence antes, cada una recupera lo suyo. Lo garantiza un contrato en Cardano, no un intermediario.
          </p>
          <div className="hero-actions">
            {onCreate !== null && (
              <button type="button" className="button button-primary button-large" onClick={onCreate}>
                Nuevo acuerdo
              </button>
            )}
            <button type="button" className="button button-large" onClick={onTreasuries}>
              Tus tesorerías
            </button>
          </div>
        </div>
        <FeaturedRing
          agreement={featured}
          now={now}
          treasuries={treasuries}
          testToken={testToken}
          loading={reading.kind === "loading"}
        />
      </section>

      <dl className="figures" aria-live="polite" aria-busy={figures === null}>
        <div>
          <dt>Acuerdos vivos</dt>
          <dd><Counted value={figures?.live} /></dd>
        </div>
        <div>
          <dt>ADA en facturas abiertas</dt>
          <dd><Counted value={figures?.invoiced} /></dd>
        </div>
        <div>
          <dt>ADA ya reservados</dt>
          <dd><Counted value={figures?.reserved} /></dd>
        </div>
        <div>
          <dt>Listos para pagar</dt>
          <dd><Counted value={figures?.ready} /></dd>
        </div>
      </dl>

      <section className="how-band" id="como-funciona" aria-labelledby="how-title">
        <h2 id="how-title" className="visually-hidden">
          Cómo funciona
        </h2>
        <ol className="how" ref={stepsRef}>
          <li>
            <PartsRing size={44} thickness={16} gap={10} parts={STEP_RINGS[0]!} />
            <h3>Abrir</h3>
            <p>Se cargan la factura y la parte de cada tesorería. El PDF no se sube: solo viaja su huella.</p>
          </li>
          <li>
            <PartsRing size={44} thickness={16} gap={10} parts={STEP_RINGS[1]!} />
            <h3>Reservar</h3>
            <p>Cada organización firma su parte. El dinero queda en el contrato, a la vista de todas.</p>
          </li>
          <li>
            <PartsRing size={44} thickness={16} gap={10} parts={STEP_RINGS[2]!} />
            <h3>Pagar o devolver</h3>
            <p>Completo, el proveedor cobra. Vencido, cada una recupera su reserva. Cualquiera puede ejecutarlo.</p>
          </li>
        </ol>
      </section>
    </>
  );
}

const STEP_RINGS = [
  [
    { weight: 6n, done: false },
    { weight: 3n, done: false },
    { weight: 2n, done: false },
  ],
  [
    { weight: 6n, done: true },
    { weight: 3n, done: false },
    { weight: 2n, done: false },
  ],
  [
    { weight: 6n, done: true },
    { weight: 3n, done: true },
    { weight: 2n, done: true },
  ],
];

const TITLE = "Una factura, pagada entre varias instituciones.";

/** Marks the element with `is-in` the first time most of it is on screen. */
function useInView<T extends Element>() {
  const ref = useRef<T>(null);
  useEffect(() => {
    const el = ref.current;
    if (el === null) return;
    if (typeof IntersectionObserver !== "function") {
      el.classList.add("is-in");
      return;
    }
    const seen = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) {
          el.classList.add("is-in");
          seen.disconnect();
        }
      },
      { threshold: 0.6 },
    );
    seen.observe(el);
    return () => seen.disconnect();
  }, []);
  return ref;
}

/**
 * A live figure that counts to its value when it first arrives, and from the
 * old value to the new one when it changes: the chain's numbers, moving.
 */
function Counted({ value }: { value: number | bigint | undefined }) {
  const target = value === undefined ? undefined : Number(value);
  const [shown, setShown] = useState(0);
  const from = useRef(0);
  useEffect(() => {
    if (target === undefined) return;
    const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
    const start = from.current;
    if (reduce || start === target) {
      from.current = target;
      setShown(target);
      return;
    }
    const began = performance.now();
    const duration = 1100;
    let frame = requestAnimationFrame(function step(t) {
      const k = Math.min(1, (t - began) / duration);
      const eased = 1 - (1 - k) ** 4;
      const now = Math.round(start + (target - start) * eased);
      from.current = now;
      setShown(now);
      if (k < 1) frame = requestAnimationFrame(step);
    });
    return () => cancelAnimationFrame(frame);
  }, [target]);
  return <>{target === undefined ? "–" : whole.format(shown)}</>;
}

/** Where each party's label sits around the ring, in party order. */
const CHIP_SPOTS = ["chip-spot-1", "chip-spot-2", "chip-spot-3", "chip-spot-4"];

/** One live agreement as its ring, labelled with its parties and its time left. */
function FeaturedRing({
  agreement,
  now,
  treasuries,
  testToken,
  loading,
}: {
  agreement: Agreement | undefined;
  now: number;
  treasuries: DemoTreasury[];
  testToken: TestToken | undefined;
  loading: boolean;
}) {
  if (agreement === undefined) {
    // While the agreements are being read, only the bare track: the ring draws
    // itself in once, when there is something to draw.
    return (
      <div className="hero-ring">
        <PartsRing size={420} thickness={11} gap={2.5} animate={!loading} parts={loading ? [] : STEP_RINGS[1]!}>
          <span className="ring-figure">{loading ? "…" : "0"}</span>
          <span className="ring-caption">{loading ? "leyendo los acuerdos" : "acuerdos vivos: abrí el primero"}</span>
        </PartsRing>
      </div>
    );
  }
  const { datum } = agreement;
  const view = agreementView(datum, treasuries, now);
  const info = currencyInfo(datum.currency, testToken);
  const live = view.remainingMs > 0;
  return (
    <a
      className="hero-ring"
      href={hashOf({ kind: "detail", agreementId: datum.agreementId })}
      aria-label={`Acuerdo #${datum.agreementId.slice(0, 8)}: ${formatAmount(view.reserved, info)} de ${formatAmount(
        view.total,
        info,
      )} reservados. Ver el acuerdo.`}
    >
      <PartsRing
        size={420}
        thickness={11}
        gap={2.5}
        animate
        parts={view.parties.map((p) => ({ weight: p.amount, done: p.deposited }))}
      >
        <span className="ring-figure">{formatAmount(view.reserved, { ...info, label: "" }).trim()}</span>
        <span className="ring-caption">de {formatAmount(view.total, info)} reservados</span>
      </PartsRing>
      {view.parties.slice(0, CHIP_SPOTS.length).map((party) => (
        <span key={party.index} className={`chip ${CHIP_SPOTS[party.index]}`} aria-hidden="true">
          <i className="swatch" style={{ background: `var(--part-${"abcde"[party.index]})` }} />
          <span>
            <b>{party.name}</b>
            {formatAmount(party.amount, info)}, {party.deposited ? "reservado" : "pendiente"}
          </span>
        </span>
      ))}
      <span className="chip chip-time" aria-hidden="true">
        <span>
          <b className="chip-clock">{live ? formatCountdown(view.remainingMs) : "vencido"}</b>
          {live ? "para el vencimiento" : "se devuelve lo reservado"}
        </span>
      </span>
    </a>
  );
}
