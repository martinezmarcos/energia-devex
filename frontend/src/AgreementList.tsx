import { currencyInfo, formatAmount } from "./amounts";
import { explorerTxUrl } from "./cofiChain";
import type { Network } from "./config";
import type { TestToken } from "./deployment";
import { addressToBech32, type Agreement, agreementStatus, partyLetter, STATE_LABELS } from "./protocol/agreements";
import type { Reading } from "./useCofi";
import { PartsRing } from "./PartsRing";
import { hashOf } from "./routes";
import { shortAddress } from "./wallet";
import { dateFormat, t } from "./i18n";

/** An agreement this browser just opened, until the provider lists it. */
export type JustOpened = { agreementId: string; txHash: string };

const formatDate = () => dateFormat({ dateStyle: "medium", timeStyle: "short" });

/** "en 3 h", "en 12 min", "hace 2 días". */
export function relativeTime(target: number, now: number): string {
  const diff = target - now;
  const abs = Math.abs(diff);
  const unit =
    abs < 3_600_000
      ? `${Math.max(1, Math.round(abs / 60_000))} min`
      : abs < 172_800_000
        ? `${Math.round(abs / 3_600_000)} h`
        : `${Math.round(abs / 86_400_000)} ${t("días", "days")}`;
  return diff >= 0 ? t(`en ${unit}`, `in ${unit}`) : t(`hace ${unit}`, `${unit} ago`);
}

export function AgreementList({
  reading,
  network,
  testToken,
  justOpened,
  now,
}: {
  reading: Reading<Agreement[]>;
  network: Network;
  testToken: TestToken | undefined;
  justOpened: JustOpened | null;
  now: number;
}) {
  const agreements =
    reading.kind === "ok" ? [...reading.value].sort((a, b) => a.datum.deadline - b.datum.deadline) : [];
  const waiting = justOpened !== null && !agreements.some((a) => a.datum.agreementId === justOpened.agreementId);
  const age = reading.kind === "ok" ? Math.max(0, Math.round((now - reading.readAt) / 1000)) : undefined;

  return (
    <section className="panel agreements" aria-labelledby="agreements-title">
      <div className="agreements-head">
        <div>
          <h1 id="agreements-title">{t("Acuerdos", "Agreements")}</h1>
          <p className="agreements-sub" aria-live="polite">
            {reading.kind === "loading" && t("Leyendo los acuerdos de la red…", "Reading the agreements from the network…")}
            {reading.kind === "ok" &&
              t(
                `${agreements.length === 1 ? "1 acuerdo vivo" : `${agreements.length} acuerdos vivos`}, leídos ${
                  age === undefined || age < 5 ? "recién" : `hace ${age} s`
                }`,
                `${agreements.length === 1 ? "1 live agreement" : `${agreements.length} live agreements`}, read ${
                  age === undefined || age < 5 ? "just now" : `${age} s ago`
                }`,
              )}
          </p>
        </div>
      </div>

      {reading.kind === "error" && <p className="notice notice-error">{reading.message}</p>}
      {reading.kind === "ok" && reading.error !== undefined && (
        <p className="notice notice-warn">
          {t("No se pudo actualizar la lista:", "The list could not be updated:")} {reading.error}{" "}
          {t("Se muestran los acuerdos de la última lectura.", "These are the agreements from the last reading.")}
        </p>
      )}

      {waiting && (
        <p className="notice notice-ok" role="status">
          {t(
            "Acuerdo creado. Aparece acá cuando la red confirme la transacción (suele tardar menos de un minuto):",
            "Agreement created. It shows up here once the network confirms the transaction (usually under a minute):",
          )}{" "}
          <a href={explorerTxUrl(network, justOpened.txHash)} target="_blank" rel="noreferrer">
            {t("ver en el explorador", "see it in the explorer")}
          </a>
          .
        </p>
      )}

      {reading.kind === "ok" && agreements.length === 0 && !waiting && (
        <p className="agreements-empty">{t("Todavía no hay acuerdos vivos en esta red.", "There are no live agreements on this network yet.")}</p>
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
    supplier = t("dirección no estándar", "non-standard address");
  }

  return (
    <li className={`agreement-card${fresh ? " agreement-card-fresh" : ""}`}>
      <div className="agreement-card-top">
        <span className={`state state-${status.state}`}>{STATE_LABELS[status.state]}</span>
        <a className="agreement-id agreement-link" href={hashOf({ kind: "detail", agreementId: datum.agreementId })} title={datum.agreementId}>
          #{datum.agreementId.slice(0, 8)}
          <span className="visually-hidden">{t(" (ver el acuerdo)", " (see the agreement)")}</span>
        </a>
      </div>
      <p className="agreement-total">{formatAmount(total, info)}</p>
      <dl className="agreement-facts">
        <div>
          <dt>{t("Proveedor", "Supplier")}</dt>
          <dd title={supplier}>{supplier}</dd>
        </div>
        <div>
          <dt>{t("Vence", "Due")}</dt>
          <dd>
            {formatDate().format(datum.deadline)}{" "}
            <span className="agreement-relative">({relativeTime(datum.deadline, now)})</span>
          </dd>
        </div>
      </dl>
      <div className="progress">
        <PartsRing
          size={40}
          thickness={16}
          gap={8}
          parts={datum.parties.map((p) => ({ weight: p.amount, done: p.deposited }))}
          label={`${t("Reservaron", "Reserved")} ${
            datum.parties.flatMap((p, i) => (p.deposited ? [partyLetter(i)] : [])).join(", ") ||
            t("ninguna parte", "no party")
          }`}
        />
        <p className="progress-label">
          {t(
            `${status.deposited} de ${datum.parties.length} partes reservadas`,
            `${status.deposited} of ${datum.parties.length} shares reserved`,
          )}
          <span className="progress-parts">
            {datum.parties.map((party, i) => (
              <span
                key={i}
                className={`party-letter party-letter-small party-${i % 5}${party.deposited ? "" : " party-pending"}`}
                title={`${t("Parte", "Party")} ${partyLetter(i)}: ${formatAmount(party.amount + party.fee, info)} ${
                  party.deposited ? t("reservado", "reserved") : t("pendiente", "pending")
                }`}
              >
                {partyLetter(i)}
              </span>
            ))}
          </span>
        </p>
      </div>
    </li>
  );
}
