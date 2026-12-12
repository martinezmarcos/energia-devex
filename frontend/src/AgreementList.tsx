import { currencyInfo, formatAmount } from "./amounts";
import { explorerTxUrl } from "./cofiChain";
import type { Network } from "./config";
import type { TestToken } from "./deployment";
import { addressToBech32, type Agreement, agreementStatus, partyLetter, STATE_LABELS } from "./protocol/agreements";
import type { Reading } from "./useCofi";
import { hashOf } from "./routes";
import { shortAddress } from "./wallet";

/** An agreement this browser just opened, until the provider lists it. */
export type JustOpened = { agreementId: string; txHash: string };

const formatDate = new Intl.DateTimeFormat("es-AR", { dateStyle: "medium", timeStyle: "short" });

/** "en 3 h", "en 12 min", "hace 2 días". */
export function relativeTime(target: number, now: number): string {
  const diff = target - now;
  const abs = Math.abs(diff);
  const unit =
    abs < 3_600_000
      ? `${Math.max(1, Math.round(abs / 60_000))} min`
      : abs < 172_800_000
        ? `${Math.round(abs / 3_600_000)} h`
        : `${Math.round(abs / 86_400_000)} días`;
  return diff >= 0 ? `en ${unit}` : `hace ${unit}`;
}

export function AgreementList({
  reading,
  network,
  testToken,
  justOpened,
  now,
  onCreate,
  onTreasuries,
}: {
  reading: Reading<Agreement[]>;
  network: Network;
  testToken: TestToken | undefined;
  justOpened: JustOpened | null;
  now: number;
  onCreate: (() => void) | null;
  onTreasuries: () => void;
}) {
  const agreements =
    reading.kind === "ok" ? [...reading.value].sort((a, b) => a.datum.deadline - b.datum.deadline) : [];
  const waiting = justOpened !== null && !agreements.some((a) => a.datum.agreementId === justOpened.agreementId);
  const age = reading.kind === "ok" ? Math.max(0, Math.round((now - reading.readAt) / 1000)) : undefined;

  return (
    <section className="panel agreements" aria-labelledby="agreements-title">
      <div className="agreements-head">
        <div>
          <h1 id="agreements-title">Acuerdos</h1>
          <p className="agreements-sub" aria-live="polite">
            {reading.kind === "loading" && "Leyendo los acuerdos de la red…"}
            {reading.kind === "ok" &&
              `${agreements.length === 1 ? "1 acuerdo vivo" : `${agreements.length} acuerdos vivos`} · leídos ${
                age === undefined || age < 5 ? "recién" : `hace ${age} s`
              }`}
          </p>
        </div>
        <div className="agreements-actions">
          <button type="button" className="button" onClick={onTreasuries}>
            Tus tesorerías
          </button>
          {onCreate !== null && (
            <button type="button" className="button button-primary" onClick={onCreate}>
              Nuevo acuerdo
            </button>
          )}
        </div>
      </div>

      {reading.kind === "error" && <p className="notice notice-error">{reading.message}</p>}
      {reading.kind === "ok" && reading.error !== undefined && (
        <p className="notice notice-warn">
          No se pudo actualizar la lista: {reading.error} Se muestran los acuerdos de la última lectura.
        </p>
      )}

      {waiting && (
        <p className="notice notice-ok" role="status">
          Acuerdo creado. Aparece acá cuando la red confirme la transacción (suele tardar menos de un minuto):{" "}
          <a href={explorerTxUrl(network, justOpened.txHash)} target="_blank" rel="noreferrer">
            ver en el explorador
          </a>
          .
        </p>
      )}

      {reading.kind === "ok" && agreements.length === 0 && !waiting && (
        <p className="agreements-empty">Todavía no hay acuerdos vivos en esta red.</p>
      )}

      {agreements.length > 0 && (
        <ul className="agreement-cards">
          {agreements.map((agreement) => (
            <AgreementCard
              key={agreement.unit}
              agreement={agreement}
              testToken={testToken}
              now={now}
              fresh={justOpened?.agreementId === agreement.datum.agreementId}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

function AgreementCard({
  agreement,
  testToken,
  now,
  fresh,
}: {
  agreement: Agreement;
  testToken: TestToken | undefined;
  now: number;
  fresh: boolean;
}) {
  const { datum } = agreement;
  const info = currencyInfo(datum.currency, testToken);
  const status = agreementStatus(datum, now);
  const total = datum.parties.reduce((sum, p) => sum + p.amount, 0n);
  let supplier: string;
  try {
    supplier = shortAddress(addressToBech32(datum.supplier, 0));
  } catch {
    supplier = "dirección no estándar";
  }

  return (
    <li className={`agreement-card${fresh ? " agreement-card-fresh" : ""}`}>
      <div className="agreement-card-top">
        <span className={`state state-${status.state}`}>{STATE_LABELS[status.state]}</span>
        <a className="agreement-id agreement-link" href={hashOf({ kind: "detail", agreementId: datum.agreementId })} title={datum.agreementId}>
          #{datum.agreementId.slice(0, 8)}
          <span className="visually-hidden"> (ver el acuerdo)</span>
        </a>
      </div>
      <p className="agreement-total">{formatAmount(total, info)}</p>
      <dl className="agreement-facts">
        <div>
          <dt>Proveedor</dt>
          <dd title={supplier}>{supplier}</dd>
        </div>
        <div>
          <dt>Vence</dt>
          <dd>
            {formatDate.format(datum.deadline)}{" "}
            <span className="agreement-relative">({relativeTime(datum.deadline, now)})</span>
          </dd>
        </div>
      </dl>
      <div className="progress">
        <p className="progress-label">
          {status.deposited} de {datum.parties.length} reservados
        </p>
        <ol
          className="progress-bar"
          aria-label={`Reservaron ${datum.parties
            .flatMap((p, i) => (p.deposited ? [partyLetter(i)] : []))
            .join(", ") || "ninguna parte"}`}
        >
          {datum.parties.map((party, i) => (
            <li
              key={i}
              className={party.deposited ? "progress-done" : ""}
              title={`Parte ${partyLetter(i)}: ${formatAmount(party.amount + party.fee, info)}${
                party.deposited ? " reservado" : " pendiente"
              }`}
            >
              {partyLetter(i)}
            </li>
          ))}
        </ol>
      </div>
    </li>
  );
}
