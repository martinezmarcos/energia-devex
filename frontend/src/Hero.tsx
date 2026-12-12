import type { Network } from "./config";
import { heroFigures } from "./heroFigures";
import type { Agreement } from "./protocol/agreements";
import type { Reading } from "./useCofi";

const whole = new Intl.NumberFormat("es-AR");

/**
 * The opening of the list: what cofi does in one sentence, the two ways in,
 * and the live agreements in four figures read from the chain.
 */
export function Hero({
  reading,
  now,
  network,
  onCreate,
  onTreasuries,
}: {
  reading: Reading<Agreement[]>;
  now: number;
  network: Network;
  onCreate: (() => void) | null;
  onTreasuries: () => void;
}) {
  const figures = reading.kind === "ok" ? heroFigures(reading.value, now) : null;
  const shown = (value: number | bigint | undefined) => (value === undefined ? "–" : whole.format(value));
  return (
    <section className="hero" aria-labelledby="hero-title">
      <p className="hero-live">
        <span className="hero-pulse" aria-hidden="true" />
        En vivo en Cardano {network}
      </p>
      <h1 id="hero-title" className="hero-title">
        <span>Una factura.</span> <span>Varias instituciones.</span> <span>Un solo pago.</span>
      </h1>
      <p className="hero-lead">
        Cada organización reserva su parte desde su tesorería. Cuando están todas, el proveedor cobra la factura
        completa; si vence antes, cada una recupera lo suyo. Lo garantiza un contrato, no un intermediario.
      </p>
      <div className="hero-actions">
        {onCreate !== null && (
          <button type="button" className="button button-primary button-large" onClick={onCreate}>
            Nuevo acuerdo
          </button>
        )}
        <button type="button" className="button button-glass button-large" onClick={onTreasuries}>
          Tus tesorerías
        </button>
      </div>
      <dl className="hero-figures" aria-live="polite" aria-busy={figures === null}>
        <div>
          <dt>Acuerdos vivos</dt>
          <dd>{shown(figures?.live)}</dd>
        </div>
        <div>
          <dt>ADA en facturas abiertas</dt>
          <dd>{shown(figures?.invoiced)}</dd>
        </div>
        <div>
          <dt>ADA ya reservados</dt>
          <dd>{shown(figures?.reserved)}</dd>
        </div>
        <div>
          <dt>Listos para pagar</dt>
          <dd>{shown(figures?.ready)}</dd>
        </div>
      </dl>
    </section>
  );
}
