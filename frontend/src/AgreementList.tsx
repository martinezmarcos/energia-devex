import { FiatValue } from "./AdaPrice";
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
        : `${Math.round(abs / 86_400_000)} ${t({
          es: "días",
          en: "days",
          pt: "dias",
          fr: "jours",
          it: "giorni",
        })}`;
  return diff >= 0 ? t({
    es: `en ${unit}`,
    en: `in ${unit}`,
    pt: `em ${unit}`,
    fr: `dans ${unit}`,
    it: `tra ${unit}`,
  }) : t({
    es: `hace ${unit}`,
    en: `${unit} ago`,
    pt: `há ${unit}`,
    fr: `il y a ${unit}`,
    it: `${unit} fa`,
  });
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
          <h1 id="agreements-title">{t({
            es: "Acuerdos",
            en: "Agreements",
            pt: "Acordos",
            fr: "Accords",
            it: "Accordi",
          })}</h1>
          <p className="agreements-sub" aria-live="polite">
            {reading.kind === "loading" && t({
              es: "Leyendo los acuerdos de la red…",
              en: "Reading the agreements from the network…",
              pt: "Lendo os acordos da rede…",
              fr: "Lecture des accords sur le réseau…",
              it: "Lettura degli accordi dalla rete…",
            })}
            {reading.kind === "ok" &&
              t({
                es: `${agreements.length === 1 ? "1 acuerdo vivo" : `${agreements.length} acuerdos vivos`}, leídos ${
                  age === undefined || age < 5 ? "recién" : `hace ${age} s`
                }`,
                en: `${agreements.length === 1 ? "1 live agreement" : `${agreements.length} live agreements`}, read ${
                  age === undefined || age < 5 ? "just now" : `${age} s ago`
                }`,
                pt: `${agreements.length === 1 ? "1 acordo ativo" : `${agreements.length} acordos ativos`}, lidos ${age === undefined || age < 5 ? "agora mesmo" : `há ${age} s`}`,
                fr: `${agreements.length === 1 ? "1 accord en cours" : `${agreements.length} accords en cours`}, lus ${age === undefined || age < 5 ? "à l'instant" : `il y a ${age} s`}`,
                it: `${agreements.length === 1 ? "1 accordo attivo" : `${agreements.length} accordi attivi`}, letti ${age === undefined || age < 5 ? "proprio ora" : `${age} s fa`}`,
              })}
          </p>
        </div>
      </div>

      {reading.kind === "error" && <p className="notice notice-error">{reading.message}</p>}
      {reading.kind === "ok" && reading.error !== undefined && (
        <p className="notice notice-warn">
          {t({
            es: "No se pudo actualizar la lista:",
            en: "The list could not be updated:",
            pt: "Não foi possível atualizar a lista:",
            fr: "Impossible de mettre à jour la liste :",
            it: "Impossibile aggiornare l'elenco:",
          })} {reading.error}{" "}
          {t({
            es: "Se muestran los acuerdos de la última lectura.",
            en: "These are the agreements from the last reading.",
            pt: "Estes são os acordos da última leitura.",
            fr: "Voici les accords de la dernière lecture.",
            it: "Questi sono gli accordi dell'ultima lettura.",
          })}
        </p>
      )}

      {waiting && (
        <p className="notice notice-ok" role="status">
          {t({
            es: "Acuerdo creado. Aparece acá cuando la red confirme la transacción (suele tardar menos de un minuto):",
            en: "Agreement created. It shows up here once the network confirms the transaction (usually under a minute):",
            pt: "Acordo criado. Ele aparece aqui quando a rede confirmar a transação (costuma levar menos de um minuto):",
            fr: "Accord créé. Il apparaîtra ici quand le réseau aura confirmé la transaction (moins d'une minute en général) :",
            it: "Accordo creato. Compare qui quando la rete conferma la transazione (di solito meno di un minuto):",
          })}{" "}
          <a href={explorerTxUrl(network, justOpened.txHash)} target="_blank" rel="noreferrer">
            {t({
              es: "ver en el explorador",
              en: "see it in the explorer",
              pt: "ver no explorador",
              fr: "la voir dans l'explorateur",
              it: "vedila nell'explorer",
            })}
          </a>
          .
        </p>
      )}

      {reading.kind === "ok" && agreements.length === 0 && !waiting && (
        <p className="agreements-empty">{t({
          es: "Todavía no hay acuerdos vivos en esta red.",
          en: "There are no live agreements on this network yet.",
          pt: "Ainda não há acordos ativos nesta rede.",
          fr: "Aucun accord en cours sur ce réseau pour l'instant.",
          it: "Non ci sono ancora accordi attivi su questa rete.",
        })}</p>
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
    supplier = t({
      es: "dirección no estándar",
      en: "non-standard address",
      pt: "endereço fora do padrão",
      fr: "adresse non standard",
      it: "indirizzo non standard",
    });
  }

  return (
    <li className={`agreement-card${fresh ? " agreement-card-fresh" : ""}`}>
      <div className="agreement-card-top">
        <span className={`state state-${status.state}`}>{STATE_LABELS[status.state]}</span>
        <a className="agreement-id agreement-link" href={hashOf({ kind: "detail", agreementId: datum.agreementId })} title={datum.agreementId}>
          #{datum.agreementId.slice(0, 8)}
          <span className="visually-hidden">{t({
            es: " (ver el acuerdo)",
            en: " (see the agreement)",
            pt: " (ver o acordo)",
            fr: " (voir l'accord)",
            it: " (vedi l'accordo)",
          })}</span>
        </a>
      </div>
      <p className="agreement-total">{formatAmount(total, info)}</p>
      <FiatValue quantity={total} info={info} block className="agreement-fiat" />
      <dl className="agreement-facts">
        <div>
          <dt>{t({
            es: "Proveedor",
            en: "Supplier",
            pt: "Fornecedor",
            fr: "Fournisseur",
            it: "Fornitore",
          })}</dt>
          <dd title={supplier}>{supplier}</dd>
        </div>
        <div>
          <dt>{t({
            es: "Vence",
            en: "Due",
            pt: "Vence",
            fr: "Échéance",
            it: "Scadenza",
          })}</dt>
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
          label={`${t({
            es: "Reservaron",
            en: "Reserved",
            pt: "Reservaram",
            fr: "Ont réservé",
            it: "Hanno riservato",
          })} ${
            datum.parties.flatMap((p, i) => (p.deposited ? [partyLetter(i)] : [])).join(", ") ||
            t({
              es: "ninguna parte",
              en: "no party",
              pt: "nenhuma parte",
              fr: "aucune partie",
              it: "nessuna parte",
            })
          }`}
        />
        <p className="progress-label">
          {t({
            es: `${status.deposited} de ${datum.parties.length} partes reservadas`,
            en: `${status.deposited} of ${datum.parties.length} shares reserved`,
            pt: `${status.deposited} de ${datum.parties.length} partes reservadas`,
            fr: `${status.deposited} parts sur ${datum.parties.length} réservées`,
            it: `${status.deposited} quote su ${datum.parties.length} riservate`,
          })}
          <span className="progress-parts">
            {datum.parties.map((party, i) => (
              <span
                key={i}
                className={`party-letter party-letter-small party-${i % 5}${party.deposited ? "" : " party-pending"}`}
                title={`${t({
                  es: "Parte",
                  en: "Party",
                  pt: "Parte",
                  fr: "Partie",
                  it: "Parte",
                })} ${partyLetter(i)}: ${formatAmount(party.amount + party.fee, info)} ${
                  party.deposited ? t({
                    es: "reservado",
                    en: "reserved",
                    pt: "reservado",
                    fr: "réservé",
                    it: "riservato",
                  }) : t({
                    es: "pendiente",
                    en: "pending",
                    pt: "pendente",
                    fr: "en attente",
                    it: "in attesa",
                  })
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
