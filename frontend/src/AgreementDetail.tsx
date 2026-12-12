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

const formatDate = { format: (time: number) => dateFormat({ dateStyle: "medium", timeStyle: "short" }).format(time) };

const bech32 = (address: AgreementDatum["supplier"]): string => {
  try {
    return addressToBech32(address, 0);
  } catch {
    return t("dirección no estándar", "non-standard address");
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
          ? t(
              "Otra persona movió este acuerdo antes que vos (reservó, liquidó o devolvió). Ya se recargó el estado: revisalo y, si todavía corresponde, probá de nuevo.",
              "Someone else moved this agreement before you (reserved, settled or refunded). The state has been read again: check it and, if it still applies, try again.",
            )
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
        ← {t("Acuerdos", "Agreements")}
      </button>
    </div>
  );

  if (datum === undefined || info === undefined) {
    const failed = list.kind === "ok" && history.kind === "error";
    return (
      <section className="panel detail" aria-labelledby="detail-title">
        {header}
        <h1 id="detail-title">
          {t("Acuerdo", "Agreement")} #{agreementId.slice(0, 8)}
        </h1>
        {failed ? (
          <p className="notice notice-error">
            {t("No se encontró este acuerdo en la red:", "This agreement was not found on the network:")} {history.message}
          </p>
        ) : (
          <p className="agreements-sub">{t("Leyendo el acuerdo de la red…", "Reading the agreement from the network…")}</p>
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
            ? !receipt.verified
              ? t("Cerrado, pagos sin verificar", "Closed, payments unverified")
              : receipt.kind === "paid"
                ? t("Liquidado", "Settled")
                : t("Devuelto", "Refunded")
            : STATE_LABELS[view.status.state]}
        </span>
        <h1 id="detail-title">
          {t("Acuerdo", "Agreement")} #{agreementId.slice(0, 8)}
        </h1>
      </div>

      <div className="detail-hero">
        <div className="detail-progress">
          <div
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent}
            aria-label={t("Parte de la factura reservada", "Share of the invoice reserved")}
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
              <strong>{formatAmount(view.reserved, { ...info, label: "" }).trim()}</strong> {t("de", "of")}{" "}
              {formatAmount(view.total, info)} {t("reservados", "reserved")}
            </p>
            <p className="agreements-sub">
              {t(
                `${view.status.deposited} de ${view.parties.length} partes reservaron. Cada una deposita su monto más su parte de la comisión (${formatAmount(view.fee, info)} en total).`,
                `${view.status.deposited} of ${view.parties.length} parties have reserved. Each deposits its amount plus its share of the fee (${formatAmount(view.fee, info)} in all).`,
              )}
            </p>
          </div>
        </div>
        <div className={`countdown${view.remainingMs <= 0 ? " countdown-over" : ""}`} aria-live="off">
          <p className="countdown-label">{view.remainingMs > 0 ? t("Vence en", "Due in") : t("Venció", "Expired")}</p>
          <p className="countdown-clock">
            {view.remainingMs > 0 ? formatCountdown(view.remainingMs) : relativeTime(datum.deadline, now)}
          </p>
          <p className="countdown-date">{formatDate.format(datum.deadline)}</p>
        </div>
      </div>

      {confirming !== null && (
        <p className="notice notice-ok" role="status">
          {t(
            "Transacción enviada. Confirmando en la red (suele tardar menos de un minuto):",
            "Transaction sent. Confirming on the network (usually under a minute):",
          )}{" "}
          <a href={explorerTxUrl(actionContext.network, confirming.txHash)} target="_blank" rel="noreferrer">
            {t("ver en el explorador", "see it in the explorer")}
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
          {t("Conectá tu wallet para reservar, liquidar o devolver.", "Connect your wallet to reserve, settle or refund.")}
        </p>
      )}

      <h2 className="detail-section">{t("Saldos", "Balances")}</h2>
      <table className="parties-table">
        <thead>
          <tr>
            <th scope="col">{t("Parte", "Party")}</th>
            <th scope="col">{t("Deposita", "Deposits")}</th>
            <th scope="col">{t("Saldo en el acuerdo", "Balance in the agreement")}</th>
            <th scope="col">
              <span className="visually-hidden">{t("Acción", "Action")}</span>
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
              {t("Proveedor", "Supplier")}
              <span className="party-address" title={bech32(datum.supplier)}>
                {bech32(datum.supplier)}
              </span>
            </th>
            <td>—</td>
            <td>
              <strong>{formatAmount(receipt?.kind === "paid" && receipt.verified ? view.total : 0n, info)}</strong>
              {receipt === null && <span className="cell-note">{t("hasta liquidar", "until settled")}</span>}
              {receipt !== null && !receipt.verified && (
                <span className="cell-note">{t("pago sin verificar", "payment unverified")}</span>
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
              label={t(
                `Liquidar: pagar ${formatAmount(view.total, info)} al proveedor`,
                `Settle: pay ${formatAmount(view.total, info)} to the supplier`,
              )}
              onRun={run}
            />
          )}
          {canRefund && (
            <ActionButton
              action={{ kind: "refund" }}
              busy={busy}
              disabled={connected === null}
              label={t("Devolver las reservas", "Refund the reserves")}
              onRun={run}
            />
          )}
          <p className="cell-note">
            {t(
              `Cualquiera puede ${canSettle ? "liquidarlo" : "devolverlo"}: no hace falta ser parte. Los fondos solo van a los destinos fijados en el acuerdo, y quien lo ejecuta paga la comisión de la red. El keeper del protocolo lo hace automáticamente cuando está en servicio.`,
              `Anyone can ${canSettle ? "settle" : "refund"} it: you need not be a party. The funds only go where the agreement says, and whoever runs it pays the network fee. The protocol's keeper does it automatically when it is running.`,
            )}
          </p>
        </div>
      )}

      {receipt !== null && <ReceiptView receipt={receipt} info={info} network={actionContext.network} />}

      <details className="detail-terms">
        <summary>{t("Términos e historial", "Terms and history")}</summary>
        <dl className="agreement-facts">
          <div>
            <dt>{t("Huella SHA-256 de la factura", "SHA-256 fingerprint of the invoice")}</dt>
            <dd>
              <code>{datum.invoiceHash}</code>
            </dd>
          </div>
          <div>
            <dt>{t("Identificador", "Identifier")}</dt>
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
              ? t("Leyendo el historial…", "Reading the history…")
              : t(`No se pudo leer el historial: ${history.message}`, `The history could not be read: ${history.message}`)}
          </p>
        )}
      </details>
    </section>
  );
}

function eventLabel(event: AgreementEvent): string {
  switch (event.kind) {
    case "open":
      return t("Creado", "Created");
    case "deposit":
      return t(`Reservó la parte ${partyLetter(event.partyIx)}`, `Party ${partyLetter(event.partyIx)} reserved`);
    case "settle":
      return t("Liquidado: se pagó al proveedor", "Settled: the supplier was paid");
    case "refund":
      return t("Devuelto a las partes", "Refunded to the parties");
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
          {formatAmount(party.amount, info)} + {formatAmount(party.fee, info)} {t("de comisión", "fee")}
        </span>
      </td>
      <td>
        <strong>{formatAmount(party.deposited ? party.deposit : 0n, info)}</strong>
        <span className="cell-note">
          {party.deposited ? t("reservado", "reserved") : live ? t("pendiente", "pending") : t("no reservó", "did not reserve")}
        </span>
      </td>
      <td>
        {access !== null &&
          (access.ok ? (
            <ActionButton
              action={{ kind: "deposit", partyIx: party.index, treasury: party.treasury!, signer: access.signer }}
              busy={busy}
              disabled={false}
              label={`${t("Reservar", "Reserve")} ${party.letter}`}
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
  building: t("Preparando…", "Preparing…"),
  signing: t("Firmá en tu wallet…", "Sign in your wallet…"),
  sending: t("Enviando…", "Sending…"),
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

function ReceiptView({ receipt, info, network }: { receipt: Receipt; info: CurrencyInfo; network: ActionContext["network"] }) {
  return (
    <section className="receipt" aria-labelledby="receipt-title">
      <h2 id="receipt-title">
        {receipt.verified
          ? receipt.kind === "paid"
            ? t("Comprobante: factura pagada", "Receipt: invoice paid")
            : t("Comprobante: reservas devueltas", "Receipt: reserves refunded")
          : t("Cierre sin comprobante verificado", "Closed without a verified receipt")}
      </h2>
      {!receipt.verified && (
        <p className="notice notice-error" role="alert">
          {t(
            "La transacción que cerró el acuerdo no muestra todos los pagos que fijaban sus términos. Las líneas marcadas no se encontraron entre sus salidas: revisá la transacción en el explorador.",
            "The transaction that closed the agreement does not show every payment its terms set. The marked lines were not found among its outputs: check the transaction in the explorer.",
          )}
        </p>
      )}
      <p className="cell-note">
        {formatDate.format(receipt.blockTime)} · {t("transacción", "transaction")}{" "}
        <a href={explorerTxUrl(network, receipt.txHash)} target="_blank" rel="noreferrer">
          <code>{receipt.txHash}</code>
        </a>
      </p>
      <table className="preview-table">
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
                    {t("no se encontró este pago en la transacción", "this payment was not found in the transaction")}
                  </span>
                )}
                {line.fee !== undefined && (
                  <span className="cell-note">
                    {t(`incluye ${formatAmount(line.fee, info)} de comisión`, `includes ${formatAmount(line.fee, info)} fee`)}
                  </span>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
