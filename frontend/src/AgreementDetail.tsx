import { useEffect, useMemo, useState } from "react";
import { PartsRing } from "./PartsRing";

import {
  agreementView,
  formatCountdown,
  historyWanted,
  isContention,
  type PartyView,
  type Receipt,
  receiptOf,
  type ReserveAccess,
  reserveAccess,
} from "./detailView";
import { relativeTime } from "./AgreementList";
import { FiatValue } from "./AdaPrice";
import { currencyInfo, type CurrencyInfo, formatAmount } from "./amounts";
import { type ActionContext, type Phase, prepareMultisigDeposit, runAction, type ScreenAction } from "./cofiActions";
import { describeTxError, explorerTxUrl } from "./cofiChain";
import type { CofiDeployment, DemoTreasury } from "./deployment";
import { type SignatureStatus, signatureStatus } from "./multisig";
import {
  browserStorage,
  dropPending,
  loadPending,
  type PendingSignature,
  pendingState,
  savePending,
  type StaleReason,
} from "./pendingSignatures";
import { hashOf, signingUrl } from "./routes";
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
import { dropSent, loadSent, saveSent, SENT_WAIT_MS, type SentAction } from "./sentActions";
import { SigningHint } from "./WalletHint";
import { downloadCsv, receiptCsv, receiptFileName } from "./reconcile";

export const formatDate = { format: (time: number) => dateFormat({ dateStyle: "medium", timeStyle: "short" }).format(time) };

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

type Busy = { action: ScreenAction; phase: Phase };

const sameAction = (a: ScreenAction, b: ScreenAction) =>
  a.kind === b.kind && (a.kind !== "deposit" || (b.kind === "deposit" && a.partyIx === b.partyIx));

/** Whether the live agreement already shows a sent transaction's effect. */
function landed(sent: SentAction, live: Agreement | undefined): boolean {
  if (sent.kind === "deposit") return live === undefined || live.datum.parties[sent.partyIx!]?.deposited === true;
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
  const storage = useMemo(browserStorage, []);
  const [sent, setSent] = useState<SentAction | null>(() => loadSent(storage, agreementId, Date.now()));
  const [problem, setProblem] = useState<{ message: string; contention: boolean } | null>(null);

  // A sent transaction is confirmed once the list shows its effect.
  const confirming = sent !== null && list.kind === "ok" && !landed(sent, live) ? sent : null;
  useEffect(() => {
    if (sent === null || confirming !== null || list.kind !== "ok") return;
    setSent(null);
    dropSent(storage, agreementId);
  }, [sent, confirming, list.kind, storage, agreementId]);
  // Never confirmed: say so, and let it be tried again.
  const lost = confirming !== null && now - confirming.at >= SENT_WAIT_MS;
  useEffect(() => {
    if (!lost) return;
    setSent(null);
    dropSent(storage, agreementId);
    setProblem({
      contention: true,
      message: t({
        es: "La red no confirmó la última transacción, y ya venció. No se gastó nada: probá de nuevo.",
        en: "The network did not confirm the last transaction, and it has expired. Nothing was spent: try again.",
        pt: "A rede não confirmou a última transação, e ela já venceu. Nada foi gasto: tente de novo.",
        fr: "Le réseau n'a pas confirmé la dernière transaction, et elle a expiré. Rien n'a été dépensé : réessayez.",
        it: "La rete non ha confermato l'ultima transazione, che ormai è scaduta. Non è stato speso nulla: riprova.",
      }),
    });
  }, [lost, storage, agreementId]);
  // Ask the list again a little after sending: the provider shows a new block within seconds.
  useEffect(() => {
    if (sent === null) return;
    const timers = [8_000, 20_000, 40_000, 70_000].map((ms) => setTimeout(onChanged, ms));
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
      const record: SentAction = {
        kind: action.kind,
        ...(action.kind === "deposit" && { partyIx: action.partyIx }),
        txHash,
        at: Date.now(),
      };
      saveSent(storage, agreementId, record);
      setSent(record);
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
  const accessOf = (party: PartyView): ReserveAccess | null => {
    if (!actions.some((a) => a.kind === "deposit" && a.partyIx === party.index)) return null;
    const rule = party.treasury === undefined ? undefined : treasuries[party.treasury.role];
    return reserveAccess(
      party,
      rule === undefined ? undefined : rule.kind === "ok" ? rule.rule : rule.kind,
      connected?.account.keyHashes ?? null,
    );
  };
  // Parties whose treasury needs several signatures, which the connected member can start.
  const multisigParties = view.parties.flatMap((party) => {
    const access = accessOf(party);
    return access?.ok && access.multisig !== undefined && party.treasury !== undefined
      ? [{ party, treasury: party.treasury, signer: access.signer, ...access.multisig }]
      : [];
  });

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
              live={live !== undefined}
              outcome={receipt !== null && receipt.verified ? receipt.kind : null}
              access={accessOf(party)}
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

      {/* Below the table and above the actions: next to the button that was pressed. */}
      {busy?.phase === "signing" && connected !== null && <SigningHint walletName={connected.wallet.name} />}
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

      {connected !== null &&
        live !== undefined &&
        multisigParties.map((m) => (
          <MultisigReserve
            key={`${m.party.index}:${m.signer}`}
            agreement={live}
            party={m.party}
            info={info}
            treasury={m.treasury}
            signer={m.signer}
            threshold={m.threshold}
            others={m.others}
            context={{ ...actionContext, api: connected.api }}
            walletName={connected.wallet.name}
            disabled={busy !== null}
            now={now}
          />
        ))}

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
  outcome,
  access,
  busy,
  onReserve,
}: {
  party: PartyView;
  info: CurrencyInfo;
  live: boolean;
  /** How the agreement ended, once its payments are verified. */
  outcome: Receipt["kind"] | null;
  /** Null when the party cannot reserve now. */
  access: ReserveAccess | null;
  busy: Busy | null;
  onReserve: (signer: string) => void;
}) {
  return (
    <tr>
      <th scope="row">
        <span className="party-name">
          <span className={`party-letter party-${party.index % 5}`} aria-hidden="true">
            {party.letter}
          </span>
          {party.name}
        </span>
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
          {party.deposited && outcome === "paid" ? t({
            es: "pagado",
            en: "paid",
            pt: "pago",
            fr: "payé",
            it: "pagato",
          }) : party.deposited && outcome !== null ? t({
            es: "devuelto",
            en: "refunded",
            pt: "devolvido",
            fr: "remboursé",
            it: "rimborsato",
          }) : party.deposited ? t({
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
          (access.ok && access.multisig !== undefined ? (
            <span className="cell-note">
              {t({
                es: `Pide ${access.multisig.threshold} firmas: preparalas abajo.`,
                en: `Needs ${access.multisig.threshold} signatures: prepare them below.`,
                pt: `Pede ${access.multisig.threshold} assinaturas: prepare-as abaixo.`,
                fr: `Exige ${access.multisig.threshold} signatures : préparez-les ci-dessous.`,
                it: `Richiede ${access.multisig.threshold} firme: preparale qui sotto.`,
              })}
            </span>
          ) : access.ok ? (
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

/** A key hash as the screen shows it, there being no names: "1a2b3c4d…9f0e". */
export const shortKey = (keyHash: string) => `${keyHash.slice(0, 8)}…${keyHash.slice(-4)}`;

/**
 * Reserving from a treasury that needs N > 1 signatures (SCRUM-57): the
 * connected member chooses the N − 1 others who will sign, signs first
 * without sending, and gets a link to pass on. The request is kept in this
 * browser so that the link can be copied again while it is still valid.
 */
function MultisigReserve({
  agreement: listed,
  party,
  info,
  treasury,
  signer,
  threshold,
  others,
  context,
  walletName,
  disabled,
  now,
}: {
  agreement: Agreement;
  party: PartyView;
  info: CurrencyInfo;
  treasury: DemoTreasury;
  signer: string;
  threshold: number;
  others: string[];
  context: ActionContext;
  walletName: string;
  disabled: boolean;
  now: number;
}) {
  const storage = useMemo(browserStorage, []);
  const agreementId = listed.datum.agreementId;
  // The list is read every 20 s, and a request is built on a fresh read: until
  // the list moves, the request is judged by the agreement it was built on.
  const [built, setBuilt] = useState<{ on: Agreement; listed: Agreement["utxo"]["input"] } | null>(null);
  const { txHash, outputIndex } = listed.utxo.input;
  const agreement = built?.listed.txHash === txHash && built.listed.outputIndex === outputIndex ? built.on : listed;
  const [pending, setPending] = useState<PendingSignature | undefined>(() =>
    loadPending(storage, agreementId, party.index),
  );
  const [chosen, setChosen] = useState<string[]>([]);
  const [phase, setPhase] = useState<Phase | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<SignatureStatus | null>(null);
  const [dropped, setDropped] = useState<StaleReason | null>(null);

  // Decoding the request again only when it or the agreement changes; the
  // clock is compared on every render.
  const state = useMemo(
    () =>
      pending === undefined
        ? null
        : pendingState(pending, { network: context.network, agreement, partyIx: party.index, now: Date.now() }),
    [pending, agreement, context.network, party.index],
  );
  const valid = state?.kind === "valid" && state.validUntil > now ? state : null;
  const staleReason: StaleReason | null =
    state === null ? null : state.kind === "stale" ? state.reason : valid === null ? "expired" : null;

  useEffect(() => {
    if (staleReason === null) return;
    dropPending(storage, agreementId, party.index);
    setPending(undefined);
    setStatus(null);
    setDropped(staleReason);
  }, [staleReason, storage, agreementId, party.index]);

  const tx = valid?.request.tx;
  const memberKey = [signer, ...others].join(",");
  useEffect(() => {
    if (tx === undefined) return;
    let active = true;
    signatureStatus(tx, { members: memberKey.split(","), threshold })
      .then((s) => active && setStatus(s))
      .catch(() => active && setStatus(null));
    return () => {
      active = false;
    };
  }, [tx, memberKey, threshold]);

  const start = async () => {
    if (chosen.length !== threshold - 1 || phase !== null) return;
    setError(null);
    setDropped(null);
    try {
      const result = await prepareMultisigDeposit(
        context,
        agreementId,
        { partyIx: party.index, treasury, signer, coSigners: chosen },
        setPhase,
      );
      const record = { payload: result.payload, createdAt: Date.now() };
      savePending(storage, agreementId, party.index, record);
      setStatus(result.status);
      setBuilt({ on: result.agreement, listed: listed.utxo.input });
      setPending(record);
      setChosen([]);
    } catch (e) {
      setError(
        isContention(e)
          ? t({
            es: "El acuerdo cambió mientras se preparaba (otra parte reservó). Ya se recarga el estado: probá de nuevo.",
            en: "The agreement changed while it was being prepared (another party reserved). The state is being read again: try again.",
            pt: "O acordo mudou enquanto era preparado (outra parte reservou). O estado está sendo lido de novo: tente outra vez.",
            fr: "L'accord a changé pendant la préparation (une autre partie a réservé). L'état est en cours de relecture : réessayez.",
            it: "L'accordo è cambiato durante la preparazione (un'altra parte ha riservato). Lo stato viene riletto: riprova.",
          })
          : describeTxError(e, walletName),
      );
    } finally {
      setPhase(null);
    }
  };

  const discard = () => {
    dropPending(storage, agreementId, party.index);
    setPending(undefined);
    setStatus(null);
  };

  const toggle = (key: string) =>
    setChosen((current) => (current.includes(key) ? current.filter((k) => k !== key) : [...current, key]));

  const titleId = `multisig-${party.index}`;
  const signed = status?.signed.length ?? 1;
  return (
    <section className="detail-actions multisig" aria-labelledby={titleId}>
      <h2 id={titleId} className="multisig-title">
        {t({
          es: `Reservar ${party.letter}: esta tesorería pide ${threshold} firmas`,
          en: `Reserve ${party.letter}: this treasury needs ${threshold} signatures`,
          pt: `Reservar ${party.letter}: esta tesouraria pede ${threshold} assinaturas`,
          fr: `Réserver ${party.letter} : cette trésorerie exige ${threshold} signatures`,
          it: `Riserva ${party.letter}: questa tesoreria richiede ${threshold} firme`,
        })}
      </h2>

      {valid !== null ? (
        <>
          <p className="cell-note">
            {t({
              es: `Firmaste la reserva de ${formatAmount(party.deposit, info)}. Todavía no se envió nada: se envía cuando firme el último. Pasales este link a quienes faltan.`,
              en: `You signed the reserve of ${formatAmount(party.deposit, info)}. Nothing has been sent yet: it is sent when the last one signs. Pass this link on to those still to sign.`,
              pt: `Você assinou a reserva de ${formatAmount(party.deposit, info)}. Ainda não foi enviado nada: ela é enviada quando o último assinar. Passe este link para quem falta.`,
              fr: `Vous avez signé la réserve de ${formatAmount(party.deposit, info)}. Rien n'a encore été envoyé : elle part quand le dernier signe. Transmettez ce lien à ceux qui doivent encore signer.`,
              it: `Hai firmato la riserva di ${formatAmount(party.deposit, info)}. Non è stato ancora inviato nulla: parte quando firma l'ultimo. Passa questo link a chi deve ancora firmare.`,
            })}
          </p>
          {status?.ready && (
            <p className="notice notice-ok" role="status">
              {t({
                es: "Ya están todas las firmas.",
                en: "Every signature is in.",
                pt: "Já estão todas as assinaturas.",
                fr: "Toutes les signatures y sont.",
                it: "Ci sono tutte le firme.",
              })}{" "}
              <a href={hashOf({ kind: "sign", payload: pending!.payload })}>
                {t({
                  es: "Abrí el pedido para enviarla",
                  en: "Open the request to send it",
                  pt: "Abra o pedido para enviá-la",
                  fr: "Ouvrez la demande pour l'envoyer",
                  it: "Apri la richiesta per inviarla",
                })}
              </a>
            </p>
          )}
          <SigningLink id={`${titleId}-link`} url={signingUrl(window.location, pending!.payload)} />
          <p>
            <strong>
              {t({
                es: `${signed} de ${threshold} firmas`,
                en: `${signed} of ${threshold} signatures`,
                pt: `${signed} de ${threshold} assinaturas`,
                fr: `${signed} signatures sur ${threshold}`,
                it: `${signed} firme su ${threshold}`,
              })}
            </strong>
            {status !== null && status.pending.length > 0 && (
              <span className="cell-note">
                {t({
                  es: "Falta que firme:",
                  en: "Still to sign:",
                  pt: "Falta assinar:",
                  fr: "Doit encore signer :",
                  it: "Deve ancora firmare:",
                })}{" "}
                {status.pending.map((k) => (
                  <code key={k} className="multisig-key" title={k}>
                    {shortKey(k)}
                  </code>
                ))}
              </span>
            )}
          </p>
          <p className="cell-note">
            {t({
              es: `Vale hasta ${formatDate.format(valid.validUntil)}, o hasta que el acuerdo cambie: si otra parte reserva antes, hay que generar uno nuevo.`,
              en: `Valid until ${formatDate.format(valid.validUntil)}, or until the agreement changes: if another party reserves first, a new one must be made.`,
              pt: `Vale até ${formatDate.format(valid.validUntil)}, ou até o acordo mudar: se outra parte reservar antes, é preciso gerar um novo.`,
              fr: `Valable jusqu'au ${formatDate.format(valid.validUntil)}, ou jusqu'à ce que l'accord change : si une autre partie réserve avant, il faut en créer un nouveau.`,
              it: `Valido fino al ${formatDate.format(valid.validUntil)}, o finché l'accordo non cambia: se un'altra parte riserva prima, bisogna generarne uno nuovo.`,
            })}
          </p>
          <button type="button" className="button" onClick={discard}>
            {t({
              es: "Descartar y empezar de nuevo",
              en: "Discard and start again",
              pt: "Descartar e começar de novo",
              fr: "Abandonner et recommencer",
              it: "Scarta e ricomincia",
            })}
          </button>
        </>
      ) : (
        <>
          {dropped === "expired" || dropped === "agreement-changed" ? (
            <p className="notice notice-warn" role="status">
              {dropped === "expired"
                ? t({
                  es: "El link anterior venció. Generá uno nuevo.",
                  en: "The previous link expired. Make a new one.",
                  pt: "O link anterior venceu. Gere um novo.",
                  fr: "Le lien précédent a expiré. Créez-en un nouveau.",
                  it: "Il link precedente è scaduto. Generane uno nuovo.",
                })
                : t({
                  es: "El acuerdo cambió desde el link anterior, que ya no sirve. Generá uno nuevo.",
                  en: "The agreement changed since the previous link, which no longer works. Make a new one.",
                  pt: "O acordo mudou desde o link anterior, que já não serve. Gere um novo.",
                  fr: "L'accord a changé depuis le lien précédent, qui ne fonctionne plus. Créez-en un nouveau.",
                  it: "L'accordo è cambiato dal link precedente, che non funziona più. Generane uno nuovo.",
                })}
            </p>
          ) : null}
          <p className="cell-note">
            {t({
              es: `Vos firmás primero. Elegí ${threshold - 1 === 1 ? "al miembro que firma" : `a los ${threshold - 1} miembros que firman`} después con el link: la reserva de ${formatAmount(party.deposit, info)} se envía cuando ${threshold - 1 === 1 ? "firme" : "firmen todos"}.`,
              en: `You sign first. Choose the ${threshold - 1 === 1 ? "member who signs" : `${threshold - 1} members who sign`} next with the link: the reserve of ${formatAmount(party.deposit, info)} is sent when ${threshold - 1 === 1 ? "they sign" : "all of them sign"}.`,
              pt: `Você assina primeiro. Escolha ${threshold - 1 === 1 ? "o membro que assina" : `os ${threshold - 1} membros que assinam`} depois com o link: a reserva de ${formatAmount(party.deposit, info)} é enviada quando ${threshold - 1 === 1 ? "ele assinar" : "todos assinarem"}.`,
              fr: `Vous signez en premier. Choisissez ${threshold - 1 === 1 ? "le membre qui signe" : `les ${threshold - 1} membres qui signent`} ensuite avec le lien : la réserve de ${formatAmount(party.deposit, info)} part quand ${threshold - 1 === 1 ? "il signe" : "tous ont signé"}.`,
              it: `Firmi per primo. Scegli ${threshold - 1 === 1 ? "il membro che firma" : `i ${threshold - 1} membri che firmano`} dopo con il link: la riserva di ${formatAmount(party.deposit, info)} parte quando ${threshold - 1 === 1 ? "firma" : "firmano tutti"}.`,
            })}
          </p>
          <fieldset className="multisig-members">
            <legend className="visually-hidden">
              {t({
                es: "Miembros que firman después",
                en: "Members who sign next",
                pt: "Membros que assinam depois",
                fr: "Membres qui signent ensuite",
                it: "Membri che firmano dopo",
              })}
            </legend>
            {others.map((key) => {
              const checked = chosen.includes(key);
              return (
                <label key={key}>
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={phase !== null || (!checked && chosen.length >= threshold - 1)}
                    onChange={() => toggle(key)}
                  />
                  <code className="multisig-key" title={key}>
                    {shortKey(key)}
                  </code>
                </label>
              );
            })}
          </fieldset>
          <p className="cell-note" aria-live="polite">
            {t({
              es: `Elegiste ${chosen.length} de ${threshold - 1}.`,
              en: `${chosen.length} of ${threshold - 1} chosen.`,
              pt: `Você escolheu ${chosen.length} de ${threshold - 1}.`,
              fr: `${chosen.length} sur ${threshold - 1} choisis.`,
              it: `Scelti ${chosen.length} su ${threshold - 1}.`,
            })}
          </p>
          <button
            type="button"
            className="button button-primary"
            disabled={disabled || phase !== null || chosen.length !== threshold - 1}
            onClick={() => void start()}
          >
            {phase !== null
              ? phases()[phase]
              : t({
                es: "Firmar y generar link",
                en: "Sign and make the link",
                pt: "Assinar e gerar link",
                fr: "Signer et créer le lien",
                it: "Firma e genera il link",
              })}
          </button>
        </>
      )}
      {error !== null && (
        <p className="notice notice-error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}

/** A signing link to copy: the whole of it, with its button. */
export function SigningLink({ id, url }: { id: string; url: string }) {
  return (
    <div className="multisig-link">
      <label className="visually-hidden" htmlFor={id}>
        {t({
          es: "Link para firmar",
          en: "Link to sign",
          pt: "Link para assinar",
          fr: "Lien pour signer",
          it: "Link per firmare",
        })}
      </label>
      <input
        id={id}
        className="input input-mono"
        readOnly
        value={url}
        onFocus={(e) => e.currentTarget.select()}
      />
      <CopyLinkButton text={url} />
    </div>
  );
}

function CopyLinkButton({ text }: { text: string }) {
  const [copied, setCopied] = useState<"yes" | "no" | null>(null);
  useEffect(() => {
    if (copied === null) return;
    const timer = setTimeout(() => setCopied(null), copied === "yes" ? 2_000 : 6_000);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <button
      type="button"
      className="button"
      aria-live="polite"
      onClick={() =>
        navigator.clipboard.writeText(text).then(
          () => setCopied("yes"),
          // The browser refused: the link has to be copied from its field.
          () => setCopied("no"),
        )
      }
    >
      {copied === "no"
        ? t({
          es: "No se pudo: copialo del campo",
          en: "It failed: copy it from the field",
          pt: "Não deu: copie do campo",
          fr: "Échec : copiez-le depuis le champ",
          it: "Non riuscito: copialo dal campo",
        })
        : copied === "yes"
        ? t({
          es: "Link copiado",
          en: "Link copied",
          pt: "Link copiado",
          fr: "Lien copié",
          it: "Link copiato",
        })
        : t({
          es: "Copiar link",
          en: "Copy link",
          pt: "Copiar link",
          fr: "Copier le lien",
          it: "Copia link",
        })}
    </button>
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
          <code className="receipt-tx">{receipt.txHash}</code>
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
