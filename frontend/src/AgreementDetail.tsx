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

const formatDate = new Intl.DateTimeFormat("es-AR", { dateStyle: "medium", timeStyle: "short" });

const bech32 = (address: AgreementDatum["supplier"]): string => {
  try {
    return addressToBech32(address, 0);
  } catch {
    return "dirección no estándar";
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
          ? "Otra persona movió este acuerdo antes que vos (reservó, liquidó o devolvió). Ya se recargó el estado: revisalo y, si todavía corresponde, probá de nuevo."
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
        ← Acuerdos
      </button>
    </div>
  );

  if (datum === undefined || info === undefined) {
    const failed = list.kind === "ok" && history.kind === "error";
    return (
      <section className="panel detail" aria-labelledby="detail-title">
        {header}
        <h1 id="detail-title">Acuerdo #{agreementId.slice(0, 8)}</h1>
        {failed ? (
          <p className="notice notice-error">
            No se encontró este acuerdo en la red: {history.message}
          </p>
        ) : (
          <p className="agreements-sub">Leyendo el acuerdo de la red…</p>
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
              ? "Cerrado, pagos sin verificar"
              : receipt.kind === "paid"
                ? "Liquidado"
                : "Devuelto"
            : STATE_LABELS[view.status.state]}
        </span>
        <h1 id="detail-title">Acuerdo #{agreementId.slice(0, 8)}</h1>
      </div>

      <div className="detail-hero">
        <div className="detail-progress">
          <div
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent}
            aria-label="Parte de la factura reservada"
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
              <strong>{formatAmount(view.reserved, { ...info, label: "" }).trim()}</strong> de{" "}
              {formatAmount(view.total, info)} reservados
            </p>
            <p className="agreements-sub">
              {view.status.deposited} de {view.parties.length} partes reservaron. Cada una deposita su monto más su parte
              de la comisión ({formatAmount(view.fee, info)} en total).
            </p>
          </div>
        </div>
        <div className={`countdown${view.remainingMs <= 0 ? " countdown-over" : ""}`} aria-live="off">
          <p className="countdown-label">{view.remainingMs > 0 ? "Vence en" : "Venció"}</p>
          <p className="countdown-clock">
            {view.remainingMs > 0 ? formatCountdown(view.remainingMs) : relativeTime(datum.deadline, now)}
          </p>
          <p className="countdown-date">{formatDate.format(datum.deadline)}</p>
        </div>
      </div>

      {confirming !== null && (
        <p className="notice notice-ok" role="status">
          Transacción enviada. Confirmando en la red (suele tardar menos de un minuto):{" "}
          <a href={explorerTxUrl(actionContext.network, confirming.txHash)} target="_blank" rel="noreferrer">
            ver en el explorador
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
        <p className="notice notice-warn">Conectá tu wallet para reservar, liquidar o devolver.</p>
      )}

      <h2 className="detail-section">Saldos</h2>
      <table className="parties-table">
        <thead>
          <tr>
            <th scope="col">Parte</th>
            <th scope="col">Deposita</th>
            <th scope="col">Saldo en el acuerdo</th>
            <th scope="col">
              <span className="visually-hidden">Acción</span>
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
              Proveedor
              <span className="party-address" title={bech32(datum.supplier)}>
                {bech32(datum.supplier)}
              </span>
            </th>
            <td>—</td>
            <td>
              <strong>{formatAmount(receipt?.kind === "paid" && receipt.verified ? view.total : 0n, info)}</strong>
              {receipt === null && <span className="cell-note">hasta liquidar</span>}
              {receipt !== null && !receipt.verified && <span className="cell-note">pago sin verificar</span>}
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
              label={`Liquidar: pagar ${formatAmount(view.total, info)} al proveedor`}
              onRun={run}
            />
          )}
          {canRefund && (
            <ActionButton
              action={{ kind: "refund" }}
              busy={busy}
              disabled={connected === null}
              label="Devolver las reservas"
              onRun={run}
            />
          )}
          <p className="cell-note">
            Cualquiera puede {canSettle ? "liquidarlo" : "devolverlo"}: no hace falta ser parte. Los fondos solo van a los
            destinos fijados en el acuerdo, y quien lo ejecuta paga la comisión de la red. El keeper del protocolo lo
            hace automáticamente cuando está en servicio.
          </p>
        </div>
      )}

      {receipt !== null && <ReceiptView receipt={receipt} info={info} network={actionContext.network} />}

      <details className="detail-terms">
        <summary>Términos e historial</summary>
        <dl className="agreement-facts">
          <div>
            <dt>Huella SHA-256 de la factura</dt>
            <dd>
              <code>{datum.invoiceHash}</code>
            </dd>
          </div>
          <div>
            <dt>Identificador</dt>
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
            {history.kind === "loading" ? "Leyendo el historial…" : `No se pudo leer el historial: ${history.message}`}
          </p>
        )}
      </details>
    </section>
  );
}

function eventLabel(event: AgreementEvent): string {
  switch (event.kind) {
    case "open":
      return "Creado";
    case "deposit":
      return `Reservó la parte ${partyLetter(event.partyIx)}`;
    case "settle":
      return "Liquidado: se pagó al proveedor";
    case "refund":
      return "Devuelto a las partes";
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
          {formatAmount(party.amount, info)} + {formatAmount(party.fee, info)} de comisión
        </span>
      </td>
      <td>
        <strong>{formatAmount(party.deposited ? party.deposit : 0n, info)}</strong>
        <span className="cell-note">{party.deposited ? "reservado" : live ? "pendiente" : "no reservó"}</span>
      </td>
      <td>
        {access !== null &&
          (access.ok ? (
            <ActionButton
              action={{ kind: "deposit", partyIx: party.index, treasury: party.treasury!, signer: access.signer }}
              busy={busy}
              disabled={false}
              label={`Reservar ${party.letter}`}
              onRun={() => onReserve(access.signer)}
            />
          ) : (
            <span className="cell-note">{access.reason}</span>
          ))}
      </td>
    </tr>
  );
}

const PHASES: Record<Phase, string> = {
  building: "Preparando…",
  signing: "Firmá en tu wallet…",
  sending: "Enviando…",
};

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
      {mine ? PHASES[busy.phase] : label}
    </button>
  );
}

function ReceiptView({ receipt, info, network }: { receipt: Receipt; info: CurrencyInfo; network: ActionContext["network"] }) {
  return (
    <section className="receipt" aria-labelledby="receipt-title">
      <h2 id="receipt-title">
        {receipt.verified
          ? `Comprobante: ${receipt.kind === "paid" ? "factura pagada" : "reservas devueltas"}`
          : "Cierre sin comprobante verificado"}
      </h2>
      {!receipt.verified && (
        <p className="notice notice-error" role="alert">
          La transacción que cerró el acuerdo no muestra todos los pagos que fijaban sus términos. Las líneas marcadas no
          se encontraron entre sus salidas: revisá la transacción en el explorador.
        </p>
      )}
      <p className="cell-note">
        {formatDate.format(receipt.blockTime)} · transacción{" "}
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
                {!line.verified && <span className="cell-note cell-note-error">no se encontró este pago en la transacción</span>}
                {line.fee !== undefined && (
                  <span className="cell-note">incluye {formatAmount(line.fee, info)} de comisión</span>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
