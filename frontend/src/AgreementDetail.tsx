import { useEffect, useState } from "react";
import { PartsRing } from "./PartsRing";

import {
  agreementView,
  formatCountdown,
  historyWanted,
  isContention,
  type PartyView,
  type Receipt,
  receiptOf,
  reserveAccess,
} from "./detailView";
import { relativeTime } from "./AgreementList";
import { FiatValue } from "./AdaPrice";
import { currencyInfo, type CurrencyInfo, formatAmount } from "./amounts";
import { type ActionContext, type Phase, runAction, type ScreenAction } from "./cofiActions";
import { describeTxError, explorerTxUrl } from "./cofiChain";
import type { CofiDeployment } from "./deployment";
import {
  addressToBech32,
  type Agreement,
  type AgreementDatum,
  type AgreementEvent,
  type HistorySource,
  partyLetter,
  STATE_LABELS,
} from "./protocol/agreements";
import { type Reading, useAgreementHistory, useNow } from "./useCofi";
import type { Treasury } from "./useWallet";
import type { WalletState } from "./wallet";
import { dateFormat, t } from "./i18n";
import { InvoiceCheck } from "./InvoiceCheck";
import { downloadCsv, receiptCsv, receiptFileName } from "./reconcile";

const formatDate = { format: (time: number) => dateFormat({ dateStyle: "medium", timeStyle: "short" }).format(time) };

const bech32 = (address: AgreementDatum["supplier"]): string => {
  try {
    return addressToBech32(address, 0);
  } catch {
    return t({
      es: "dirección no estándar",
      en: "non-standard address",
      pt: "endereço fora do padrão",
      fr: "adresse non standard",
      it: "indirizzo non standard",
    });
  }
};

/** A transaction this screen sent, until the list shows its effect. */
type Sent = { action: ScreenAction; txHash: string };

type Busy = { action: ScreenAction; phase: Phase };

const sameAction = (a: ScreenAction, b: ScreenAction) =>
  a.kind === b.kind && (a.kind !== "deposit" || (b.kind === "deposit" && a.partyIx === b.partyIx));

/** Whether the live agreement already shows a sent transaction's effect. */
function landed(sent: Sent, live: Agreement | undefined): boolean {
  if (sent.action.kind === "deposit") return live === undefined || live.datum.parties[sent.action.partyIx]?.deposited === true;
  return live === undefined;
}

export function AgreementDetail({
  agreementId,
  list,
  deployment,
  policyId,
  historySource,
  treasuries,
  wallet,
  actionContext,
  onBack,
  onChanged,
}: {
  agreementId: string;
  list: Reading<Agreement[]>;
  deployment: CofiDeployment;
  policyId: string;
  historySource: HistorySource;
  treasuries: Partial<Record<string, Treasury>>;
  wallet: WalletState;
  actionContext: Omit<ActionContext, "api">;
  onBack: () => void;
  onChanged: () => void;
}) {
  const now = useNow(1_000);
  const live = list.kind === "ok" ? list.value.find((a) => a.datum.agreementId === agreementId) : undefined;
  const wanted = historyWanted(list.kind === "ok", live?.datum);
  const history = useAgreementHistory(historySource, policyId, agreementId, wanted);

  const [busy, setBusy] = useState<Busy | null>(null);
  const [sent, setSent] = useState<Sent | null>(null);
  const [problem, setProblem] = useState<{ message: string; contention: boolean } | null>(null);

  // A sent transaction is confirmed once the list shows its effect.
  const confirming = sent !== null && list.kind === "ok" && !landed(sent, live) ? sent : null;
  useEffect(() => {
    if (sent === null || confirming !== null) return;
    setSent(null);
  }, [sent, confirming]);
  // Ask the list again a little after sending: the provider shows a new block within seconds.
  useEffect(() => {
    if (sent === null) return;
    const timers = [8_000, 20_000].map((ms) => setTimeout(onChanged, ms));
    return () => timers.forEach(clearTimeout);
  }, [sent, onChanged]);

  const connected = wallet.kind === "connected" ? wallet : null;
  const datum = live?.datum ?? (history.kind === "ok" ? history.value.terms : undefined);
  const info = datum === undefined ? undefined : currencyInfo(datum.currency, deployment.testToken);

  const run = async (action: ScreenAction) => {
    if (connected === null || busy !== null) return;
    setProblem(null);
    try {
      const txHash = await runAction({ ...actionContext, api: connected.api }, agreementId, action, (phase) =>
        setBusy({ action, phase }),
      );
      setSent({ action, txHash });
      onChanged();
    } catch (error) {
      const contention = isContention(error);
      setProblem({
        contention,
        message: contention
          ? t({
            es: "Otra persona movió este acuerdo antes que vos (reservó, liquidó o devolvió). Ya se recargó el estado: revisalo y, si todavía corresponde, probá de nuevo.",
            en: "Someone else moved this agreement before you (reserved, settled or refunded). The state has been read again: check it and, if it still applies, try again.",
            pt: "Outra pessoa alterou este acordo antes de você (reservou, liquidou ou devolveu). O estado já foi lido de novo: confira e, se ainda fizer sentido, tente outra vez.",
            fr: "Quelqu'un d'autre a modifié cet accord avant vous (réservé, réglé ou remboursé). L'état a été relu : vérifiez-le et, si c'est toujours pertinent, réessayez.",
            it: "Qualcun altro ha modificato questo accordo prima di te (ha riservato, liquidato o rimborsato). Lo stato è stato riletto: controllalo e, se serve ancora, riprova.",
          })
          : describeTxError(error, connected.wallet.name),
      });
      if (contention) onChanged();
    } finally {
      setBusy(null);
    }
  };

  const header = (
    <div className="agreements-head">
      <button type="button" className="button" onClick={onBack}>
        ← {t({
          es: "Acuerdos",
          en: "Agreements",
          pt: "Acordos",
          fr: "Accords",
          it: "Accordi",
        })}
      </button>
    </div>
  );

  if (datum === undefined || info === undefined) {
    const failed = list.kind === "ok" && history.kind === "error";
    return (
      <section className="panel detail" aria-labelledby="detail-title">
        {header}
        <h1 id="detail-title">
          {t({
            es: "Acuerdo",
            en: "Agreement",
            pt: "Acordo",
            fr: "Accord",
            it: "Accordo",
          })} #{agreementId.slice(0, 8)}
        </h1>
        {failed ? (
          <p className="notice notice-error">
            {t({
              es: "No se encontró este acuerdo en la red:",
              en: "This agreement was not found on the network:",
              pt: "Este acordo não foi encontrado na rede:",
              fr: "Cet accord est introuvable sur le réseau :",
              it: "Questo accordo non è stato trovato sulla rete:",
            })} {history.message}
          </p>
        ) : (
          <p className="agreements-sub">{t({
            es: "Leyendo el acuerdo de la red…",
            en: "Reading the agreement from the network…",
            pt: "Lendo o acordo da rede…",
            fr: "Lecture de l'accord sur le réseau…",
            it: "Lettura dell'accordo dalla rete…",
          })}</p>
        )}
      </section>
    );
  }

  const receipt = live === undefined && history.kind === "ok" ? receiptOf(history.value, 0) : null;
  const view = agreementView(datum, deployment.treasuries, now);
  const closed = live === undefined && receipt !== null;
  const actions = live === undefined || confirming !== null ? [] : view.status.actions;
  const canSettle = actions.some((a) => a.kind === "settle");
  const canRefund = actions.some((a) => a.kind === "refund");
  const percent = view.total === 0n ? 0 : Number((view.reserved * 1000n) / view.total) / 10;

  return (
    <section className="panel detail" aria-labelledby="detail-title">
      {header}
      <div className="detail-title">
        <span
          className={`state state-${
            closed ? (!receipt.verified ? "open" : receipt.kind === "paid" ? "ready" : "expired") : view.status.state
          }`}
        >
          {closed
            ? receipt.lines.length === 0
              ? t({
                es: "Cerrado sin reservas",
                en: "Closed with no reserves",
                pt: "Fechado sem reservas",
                fr: "Clôturé sans réserves",
                it: "Chiuso senza riserve",
              })
              : !receipt.verified
              ? t({
                es: "Cerrado, pagos sin verificar",
                en: "Closed, payments unverified",
                pt: "Fechado, pagamentos não verificados",
                fr: "Clôturé, paiements non vérifiés",
                it: "Chiuso, pagamenti non verificati",
              })
              : receipt.kind === "paid"
                ? t({
                  es: "Liquidado",
                  en: "Settled",
                  pt: "Liquidado",
                  fr: "Réglé",
                  it: "Liquidato",
                })
                : t({
                  es: "Devuelto",
                  en: "Refunded",
                  pt: "Devolvido",
                  fr: "Remboursé",
                  it: "Rimborsato",
                })
            : STATE_LABELS[view.status.state]}
        </span>
        <h1 id="detail-title">
          {t({
            es: "Acuerdo",
            en: "Agreement",
            pt: "Acordo",
            fr: "Accord",
            it: "Accordo",
          })} #{agreementId.slice(0, 8)}
        </h1>
      </div>

      <div className="detail-hero">
        <div className="detail-progress">
          <div
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent}
            aria-label={t({
              es: "Parte de la factura reservada",
              en: "Share of the invoice reserved",
              pt: "Parte da fatura reservada",
              fr: "Part de la facture réservée",
              it: "Quota della fattura riservata",
            })}
          >
            <PartsRing
              size={148}
              thickness={12}
              gap={3}
              animate
              parts={view.parties.map((p) => ({ weight: p.amount, done: p.deposited }))}
            >
              <span className="ring-figure ring-figure-small">{Math.round(percent)}%</span>
            </PartsRing>
          </div>
          <div>
            <p className="detail-progress-figure">
              <strong>{formatAmount(view.reserved, { ...info, label: "" }).trim()}</strong> {t({
                es: "de",
                en: "of",
                pt: "de",
                fr: "sur",
                it: "di",
              })}{" "}
              {formatAmount(view.total, info)} {t({
                es: "reservados",
                en: "reserved",
                pt: "reservados",
                fr: "réservés",
                it: "riservati",
              })}
            </p>
            <FiatValue quantity={view.total} info={info} label={t({ es: "Factura", en: "Invoice", pt: "Fatura", fr: "Facture", it: "Fattura" })} block className="detail-fiat" />
            <p className="agreements-sub">
              {t({
                es: `${view.status.deposited} de ${view.parties.length} partes reservaron. Cada una deposita su monto más su parte de la comisión (${formatAmount(view.fee, info)} en total).`,
                en: `${view.status.deposited} of ${view.parties.length} parties have reserved. Each deposits its amount plus its share of the fee (${formatAmount(view.fee, info)} in all).`,
                pt: `${view.status.deposited} de ${view.parties.length} partes reservaram. Cada uma deposita seu valor mais sua parte da taxa (${formatAmount(view.fee, info)} no total).`,
                fr: `${view.status.deposited} parties sur ${view.parties.length} ont réservé. Chacune dépose son montant plus sa part de la commission (${formatAmount(view.fee, info)} au total).`,
                it: `${view.status.deposited} parti su ${view.parties.length} hanno riservato. Ognuna deposita il proprio importo più la sua quota della commissione (${formatAmount(view.fee, info)} in totale).`,
              })}
            </p>
          </div>
        </div>
        <div className={`countdown${view.remainingMs <= 0 ? " countdown-over" : ""}`} aria-live="off">
          <p className="countdown-label">{view.remainingMs > 0 ? t({
            es: "Vence en",
            en: "Due in",
            pt: "Vence em",
            fr: "Échéance dans",
            it: "Scade tra",
          }) : t({
            es: "Venció",
            en: "Expired",
            pt: "Venceu",
            fr: "Échu",
            it: "Scaduto",
          })}</p>
          <p className="countdown-clock">
            {view.remainingMs > 0 ? formatCountdown(view.remainingMs) : relativeTime(datum.deadline, now)}
          </p>
          <p className="countdown-date">{formatDate.format(datum.deadline)}</p>
        </div>
      </div>

      {confirming !== null && (
        <p className="notice notice-ok" role="status">
          {t({
            es: "Transacción enviada. Confirmando en la red (suele tardar menos de un minuto):",
            en: "Transaction sent. Confirming on the network (usually under a minute):",
            pt: "Transação enviada. Confirmando na rede (costuma levar menos de um minuto):",
            fr: "Transaction envoyée. Confirmation sur le réseau en cours (moins d'une minute en général) :",
            it: "Transazione inviata. Conferma sulla rete in corso (di solito meno di un minuto):",
          })}{" "}
          <a href={explorerTxUrl(actionContext.network, confirming.txHash)} target="_blank" rel="noreferrer">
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
      {problem !== null && (
        <p className={`notice ${problem.contention ? "notice-warn" : "notice-error"}`} role="alert">
          {problem.message}
        </p>
      )}
      {connected === null && !closed && (
        <p className="notice notice-warn">
          {t({
            es: "Conectá tu wallet para reservar, liquidar o devolver.",
            en: "Connect your wallet to reserve, settle or refund.",
            pt: "Conecte sua carteira para reservar, liquidar ou devolver.",
            fr: "Connectez votre portefeuille pour réserver, régler ou rembourser.",
            it: "Collega il tuo wallet per riservare, liquidare o rimborsare.",
          })}
        </p>
      )}

      <h2 className="detail-section">{t({
        es: "Saldos",
        en: "Balances",
        pt: "Saldos",
        fr: "Soldes",
        it: "Saldi",
      })}</h2>
      <table className="parties-table">
        <thead>
          <tr>
            <th scope="col">{t({
              es: "Parte",
              en: "Party",
              pt: "Parte",
              fr: "Partie",
              it: "Parte",
            })}</th>
            <th scope="col">{t({
              es: "Deposita",
              en: "Deposits",
              pt: "Deposita",
              fr: "Dépose",
              it: "Deposita",
            })}</th>
            <th scope="col">{t({
              es: "Saldo en el acuerdo",
              en: "Balance in the agreement",
              pt: "Saldo no acordo",
              fr: "Solde dans l'accord",
              it: "Saldo nell'accordo",
            })}</th>
            <th scope="col">
              <span className="visually-hidden">{t({
                es: "Acción",
                en: "Action",
                pt: "Ação",
                fr: "Action",
                it: "Azione",
              })}</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {view.parties.map((party) => (
            <PartyRowView
              key={party.index}
              party={party}
              info={info}
              live={live !== undefined && confirming === null}
              canDeposit={actions.some((a) => a.kind === "deposit" && a.partyIx === party.index)}
              rule={party.treasury === undefined ? undefined : treasuries[party.treasury.role]}
              keyHashes={connected?.account.keyHashes ?? null}
              busy={busy}
              onReserve={(signer) =>
                party.treasury !== undefined &&
                run({ kind: "deposit", partyIx: party.index, treasury: party.treasury, signer })
              }
            />
          ))}
          <tr className="supplier-row">
            <th scope="row">
              {t({
                es: "Proveedor",
                en: "Supplier",
                pt: "Fornecedor",
                fr: "Fournisseur",
                it: "Fornitore",
              })}
              <span className="party-address" title={bech32(datum.supplier)}>
                {bech32(datum.supplier)}
              </span>
            </th>
            <td>—</td>
            <td>
              <strong>{formatAmount(receipt?.kind === "paid" && receipt.verified ? view.total : 0n, info)}</strong>
              {receipt === null && <span className="cell-note">{t({
                es: "hasta liquidar",
                en: "until settled",
                pt: "até liquidar",
                fr: "jusqu'au règlement",
                it: "fino alla liquidazione",
              })}</span>}
              {receipt !== null && !receipt.verified && (
                <span className="cell-note">{t({
                  es: "pago sin verificar",
                  en: "payment unverified",
                  pt: "pagamento não verificado",
                  fr: "paiement non vérifié",
                  it: "pagamento non verificato",
                })}</span>
              )}
            </td>
            <td />
          </tr>
        </tbody>
      </table>

      {(canSettle || canRefund) && (
        <div className="detail-actions">
          {canSettle && (
            <ActionButton
              action={{ kind: "settle" }}
              busy={busy}
              disabled={connected === null}
              label={t({
                es: `Liquidar: pagar ${formatAmount(view.total, info)} al proveedor`,
                en: `Settle: pay ${formatAmount(view.total, info)} to the supplier`,
                pt: `Liquidar: pagar ${formatAmount(view.total, info)} ao fornecedor`,
                fr: `Régler : payer ${formatAmount(view.total, info)} au fournisseur`,
                it: `Liquida: paga ${formatAmount(view.total, info)} al fornitore`,
              })}
              onRun={run}
            />
          )}
          {canRefund && (
            <ActionButton
              action={{ kind: "refund" }}
              busy={busy}
              disabled={connected === null}
              label={t({
                es: "Devolver las reservas",
                en: "Refund the reserves",
                pt: "Devolver as reservas",
                fr: "Rembourser les réserves",
                it: "Rimborsa le riserve",
              })}
              onRun={run}
            />
          )}
          <p className="cell-note">
            {t({
              es: `Cualquiera puede ${canSettle ? "liquidarlo" : "devolverlo"}: no hace falta ser parte. Los fondos solo van a los destinos fijados en el acuerdo, y quien lo ejecuta paga la comisión de la red. El keeper del protocolo lo hace automáticamente cuando está en servicio.`,
              en: `Anyone can ${canSettle ? "settle" : "refund"} it: you need not be a party. The funds only go where the agreement says, and whoever runs it pays the network fee. The protocol's keeper does it automatically when it is running.`,
              pt: `Qualquer pessoa pode ${canSettle ? "liquidá-lo" : "devolvê-lo"}: não é preciso ser parte. Os fundos só vão para os destinos fixados no acordo, e quem o executa paga a taxa da rede. O keeper do protocolo faz isso automaticamente quando está em serviço.`,
              fr: `N'importe qui peut ${canSettle ? "le régler" : "le rembourser"} : inutile d'être partie. Les fonds ne vont qu'aux destinataires fixés dans l'accord, et celui qui l'exécute paie les frais de réseau. Le keeper du protocole le fait automatiquement lorsqu'il est en service.`,
              it: `Chiunque può ${canSettle ? "liquidarlo" : "rimborsarlo"}: non serve essere una parte. I fondi vanno solo alle destinazioni fissate nell'accordo, e chi lo esegue paga la commissione di rete. Il keeper del protocollo lo fa automaticamente quando è in servizio.`,
            })}
          </p>
        </div>
      )}

      {receipt !== null && (
        <ReceiptView
          receipt={receipt}
          info={info}
          network={actionContext.network}
          onDownload={
            history.kind === "ok"
              ? () =>
                  downloadCsv(
                    receiptCsv({
                      history: history.value,
                      receipt,
                      info,
                      partyName: (index) => view.parties[index]?.name ?? "Smart Wallet",
                      address: bech32,
                      txUrl: (txHash) => explorerTxUrl(actionContext.network, txHash),
                    }),
                    receiptFileName(datum.agreementId),
                  )
              : undefined
          }
        />
      )}

      <InvoiceCheck expected={datum.invoiceHash} />

      <details className="detail-terms">
        <summary>{t({
          es: "Términos e historial",
          en: "Terms and history",
          pt: "Termos e histórico",
          fr: "Conditions et historique",
          it: "Termini e cronologia",
        })}</summary>
        <dl className="agreement-facts">
          <div>
            <dt>{t({
              es: "Huella SHA-256 de la factura",
              en: "SHA-256 fingerprint of the invoice",
              pt: "Impressão digital SHA-256 da fatura",
              fr: "Empreinte SHA-256 de la facture",
              it: "Impronta SHA-256 della fattura",
            })}</dt>
            <dd>
              <code>{datum.invoiceHash}</code>
            </dd>
          </div>
          <div>
            <dt>{t({
              es: "Identificador",
              en: "Identifier",
              pt: "Identificador",
              fr: "Identifiant",
              it: "Identificativo",
            })}</dt>
            <dd>
              <code>{datum.agreementId}</code>
            </dd>
          </div>
        </dl>
        {history.kind === "ok" ? (
          <ol className="history">
            {history.value.events.map((event) => (
              <li key={event.txHash}>
                <span>{eventLabel(event)}</span>
                <span className="cell-note">{formatDate.format(event.blockTime)}</span>
                <a href={explorerTxUrl(actionContext.network, event.txHash)} target="_blank" rel="noreferrer">
                  {event.txHash.slice(0, 10)}…
                </a>
              </li>
            ))}
          </ol>
        ) : (
          <p className="cell-note">
            {history.kind === "loading"
              ? t({
                es: "Leyendo el historial…",
                en: "Reading the history…",
                pt: "Lendo o histórico…",
                fr: "Lecture de l'historique…",
                it: "Lettura della cronologia…",
              })
              : t({
                es: `No se pudo leer el historial: ${history.message}`,
                en: `The history could not be read: ${history.message}`,
                pt: `Não foi possível ler o histórico: ${history.message}`,
                fr: `Impossible de lire l'historique : ${history.message}`,
                it: `Impossibile leggere la cronologia: ${history.message}`,
              })}
          </p>
        )}
      </details>
    </section>
  );
}

function eventLabel(event: AgreementEvent): string {
  switch (event.kind) {
    case "open":
      return t({
        es: "Creado",
        en: "Created",
        pt: "Criado",
        fr: "Créé",
        it: "Creato",
      });
    case "deposit":
      return t({
        es: `Reservó la parte ${partyLetter(event.partyIx)}`,
        en: `Party ${partyLetter(event.partyIx)} reserved`,
        pt: `A parte ${partyLetter(event.partyIx)} reservou`,
        fr: `La partie ${partyLetter(event.partyIx)} a réservé`,
        it: `La parte ${partyLetter(event.partyIx)} ha riservato`,
      });
    case "settle":
      return t({
        es: "Liquidado: se pagó al proveedor",
        en: "Settled: the supplier was paid",
        pt: "Liquidado: o fornecedor foi pago",
        fr: "Réglé : le fournisseur a été payé",
        it: "Liquidato: il fornitore è stato pagato",
      });
    case "refund":
      return t({
        es: "Devuelto a las partes",
        en: "Refunded to the parties",
        pt: "Devolvido às partes",
        fr: "Remboursé aux parties",
        it: "Rimborsato alle parti",
      });
  }
}

function PartyRowView({
  party,
  info,
  live,
  canDeposit,
  rule,
  keyHashes,
  busy,
  onReserve,
}: {
  party: PartyView;
  info: CurrencyInfo;
  live: boolean;
  canDeposit: boolean;
  rule: Treasury | undefined;
  keyHashes: string[] | null;
  busy: Busy | null;
  onReserve: (signer: string) => void;
}) {
  const access = canDeposit
    ? reserveAccess(party, rule === undefined ? undefined : rule.kind === "ok" ? rule.rule : rule.kind, keyHashes)
    : null;
  return (
    <tr>
      <th scope="row">
        <span className={`party-letter party-${party.index % 5}`} aria-hidden="true">
          {party.letter}
        </span>{" "}
        {party.name}
      </th>
      <td>
        {formatAmount(party.deposit, info)}
        <span className="cell-note">
          {formatAmount(party.amount, info)} + {formatAmount(party.fee, info)} {t({
            es: "de comisión",
            en: "fee",
            pt: "de taxa",
            fr: "de commission",
            it: "di commissione",
          })}
        </span>
      </td>
      <td>
        <strong>{formatAmount(party.deposited ? party.deposit : 0n, info)}</strong>
        <span className="cell-note">
          {party.deposited ? t({
            es: "reservado",
            en: "reserved",
            pt: "reservado",
            fr: "réservé",
            it: "riservato",
          }) : live ? t({
            es: "pendiente",
            en: "pending",
            pt: "pendente",
            fr: "en attente",
            it: "in attesa",
          }) : t({
            es: "no reservó",
            en: "did not reserve",
            pt: "não reservou",
            fr: "n'a pas réservé",
            it: "non ha riservato",
          })}
        </span>
      </td>
      <td>
        {access !== null &&
          (access.ok ? (
            <ActionButton
              action={{ kind: "deposit", partyIx: party.index, treasury: party.treasury!, signer: access.signer }}
              busy={busy}
              disabled={false}
              label={`${t({
                es: "Reservar",
                en: "Reserve",
                pt: "Reservar",
                fr: "Réserver",
                it: "Riserva",
              })} ${party.letter}`}
              onRun={() => onReserve(access.signer)}
            />
          ) : (
            <span className="cell-note">{access.reason}</span>
          ))}
      </td>
    </tr>
  );
}

const phases = (): Record<Phase, string> => ({
  building: t({
    es: "Preparando…",
    en: "Preparing…",
    pt: "Preparando…",
    fr: "Préparation…",
    it: "Preparazione…",
  }),
  signing: t({
    es: "Firmá en tu wallet…",
    en: "Sign in your wallet…",
    pt: "Assine na sua carteira…",
    fr: "Signez dans votre portefeuille…",
    it: "Firma nel tuo wallet…",
  }),
  sending: t({
    es: "Enviando…",
    en: "Sending…",
    pt: "Enviando…",
    fr: "Envoi…",
    it: "Invio…",
  }),
});

function ActionButton({
  action,
  busy,
  disabled,
  label,
  onRun,
}: {
  action: ScreenAction;
  busy: Busy | null;
  disabled: boolean;
  label: string;
  onRun: (action: ScreenAction) => void;
}) {
  const mine = busy !== null && sameAction(busy.action, action);
  return (
    <button
      type="button"
      className="button button-primary"
      disabled={disabled || busy !== null}
      onClick={() => onRun(action)}
    >
      {mine ? phases()[busy.phase] : label}
    </button>
  );
}

function ReceiptView({
  receipt,
  info,
  network,
  onDownload,
}: {
  receipt: Receipt;
  info: CurrencyInfo;
  network: ActionContext["network"];
  /** Download the receipt as a CSV for the books; absent until the history is read. */
  onDownload?: () => void;
}) {
  return (
    <section className="receipt" aria-labelledby="receipt-title">
      <h2 id="receipt-title">
        {receipt.lines.length === 0
          ? t({
            es: "Cerrado sin reservas",
            en: "Closed with no reserves",
            pt: "Fechado sem reservas",
            fr: "Clôturé sans réserves",
            it: "Chiuso senza riserve",
          })
          : receipt.verified
          ? receipt.kind === "paid"
            ? t({
              es: "Comprobante: factura pagada",
              en: "Receipt: invoice paid",
              pt: "Comprovante: fatura paga",
              fr: "Reçu : facture payée",
              it: "Ricevuta: fattura pagata",
            })
            : t({
              es: "Comprobante: reservas devueltas",
              en: "Receipt: reserves refunded",
              pt: "Comprovante: reservas devolvidas",
              fr: "Reçu : réserves remboursées",
              it: "Ricevuta: riserve rimborsate",
            })
          : t({
            es: "Cierre sin comprobante verificado",
            en: "Closed without a verified receipt",
            pt: "Fechamento sem comprovante verificado",
            fr: "Clôture sans reçu vérifié",
            it: "Chiusura senza ricevuta verificata",
          })}
      </h2>
      {receipt.lines.length === 0 && (
        <p className="agreements-sub">
          {t({
            es: "Venció sin que ninguna parte reservara: no había nada que pagar ni que devolver.",
            en: "It expired before any party reserved: there was nothing to pay or refund.",
            pt: "Venceu sem que nenhuma parte reservasse: não havia nada a pagar nem a devolver.",
            fr: "Il a expiré sans qu'aucune partie ne réserve : il n'y avait rien à payer ni à rembourser.",
            it: "È scaduto senza che nessuna parte riservasse: non c'era nulla da pagare né da rimborsare.",
          })}
        </p>
      )}
      {!receipt.verified && (
        <p className="notice notice-error" role="alert">
          {t({
            es: "La transacción que cerró el acuerdo no muestra todos los pagos que fijaban sus términos. Las líneas marcadas no se encontraron entre sus salidas: revisá la transacción en el explorador.",
            en: "The transaction that closed the agreement does not show every payment its terms set. The marked lines were not found among its outputs: check the transaction in the explorer.",
            pt: "A transação que fechou o acordo não mostra todos os pagamentos que seus termos fixavam. As linhas marcadas não foram encontradas entre suas saídas: confira a transação no explorador.",
            fr: "La transaction qui a clôturé l'accord ne montre pas tous les paiements prévus par ses conditions. Les lignes marquées sont introuvables parmi ses sorties : vérifiez la transaction dans l'explorateur.",
            it: "La transazione che ha chiuso l'accordo non mostra tutti i pagamenti previsti dai suoi termini. Le righe segnate non sono state trovate tra i suoi output: controlla la transazione nell'explorer.",
          })}
        </p>
      )}
      <p className="cell-note">
        {formatDate.format(receipt.blockTime)} · {t({
          es: "transacción",
          en: "transaction",
          pt: "transação",
          fr: "transaction",
          it: "transazione",
        })}{" "}
        <a href={explorerTxUrl(network, receipt.txHash)} target="_blank" rel="noreferrer">
          <code>{receipt.txHash}</code>
        </a>
      </p>
      {receipt.lines.length > 0 && <table className="preview-table">
        <tbody>
          {receipt.lines.map((line) => (
            <tr key={line.label}>
              <th scope="row">
                {line.label}
                <span className="party-address">{bech32(line.address)}</span>
              </th>
              <td>
                <strong>{formatAmount(line.quantity, info)}</strong>
                {!line.verified && (
                  <span className="cell-note cell-note-error">
                    {t({
                      es: "no se encontró este pago en la transacción",
                      en: "this payment was not found in the transaction",
                      pt: "este pagamento não foi encontrado na transação",
                      fr: "ce paiement est introuvable dans la transaction",
                      it: "questo pagamento non è stato trovato nella transazione",
                    })}
                  </span>
                )}
                {line.fee !== undefined && (
                  <span className="cell-note">
                    {t({
                      es: `incluye ${formatAmount(line.fee, info)} de comisión`,
                      en: `includes ${formatAmount(line.fee, info)} fee`,
                      pt: `inclui ${formatAmount(line.fee, info)} de taxa`,
                      fr: `dont ${formatAmount(line.fee, info)} de commission`,
                      it: `include ${formatAmount(line.fee, info)} di commissione`,
                    })}
                  </span>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>}
      {onDownload !== undefined && (
        <div className="receipt-actions">
          <button type="button" className="button" onClick={onDownload}>
            {t({
              es: "Descargar comprobante (CSV)",
              en: "Download receipt (CSV)",
              pt: "Baixar comprovante (CSV)",
              fr: "Télécharger le reçu (CSV)",
              it: "Scarica la ricevuta (CSV)",
            })}
          </button>
          <span className="cell-note">
            {t({
              es: "Cada movimiento con su fecha, monto y transacción, para conciliar con la contabilidad.",
              en: "Every movement with its date, amount and transaction, to reconcile with the books.",
              pt: "Cada movimento com data, valor e transação, para conciliar com a contabilidade.",
              fr: "Chaque mouvement avec sa date, son montant et sa transaction, pour le rapprochement comptable.",
              it: "Ogni movimento con data, importo e transazione, per la riconciliazione contabile.",
            })}
          </span>
        </div>
      )}
    </section>
  );
}
