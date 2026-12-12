import { type ChangeEvent, type FormEvent, useMemo, useState } from "react";

import {
  type AgreementDraft,
  checkDraft,
  emptyParty,
  type FormErrors,
  OTHER_WALLET,
  type PartyDraft,
  type Preview,
  toDateTimeLocal,
} from "./agreementForm";
import { type CurrencyInfo, currencyInfo, formatAmount } from "./amounts";
import type { JustOpened } from "./AgreementList";
import type { ChainProvider } from "./chain";
import { chainNow, cofiContract, signAndSend } from "./cofiActions";
import { describeTxError } from "./cofiChain";
import type { Network, ProviderSettings } from "./config";
import type { CofiDeployment, DemoTreasury } from "./deployment";
import { treasuryLabel } from "./detailView";
import { Field } from "./Field";
import { latestPick, readInvoice } from "./invoice";
import { InvoicePreview } from "./InvoicePreview";
import { partyLetter } from "./protocol/agreements";
import { type CofiParams, currencyUnit, MAX_PARTIES, MIN_PARTIES } from "./protocol/cofi";
import { formatAda, type WalletState } from "./wallet";
import { numberFormat, t } from "./i18n";

/** Below this, opening an agreement (min-UTxO locked + network fee) will likely not fit. */
const LOW_BALANCE = 5_000_000n;

type Step =
  | { kind: "editing" }
  | { kind: "building" }
  | { kind: "signing" }
  | { kind: "sending" }
  | { kind: "failed"; message: string };

function initialDraft(deployment: CofiDeployment, currencies: CurrencyInfo[], now: number): AgreementDraft {
  const party = (treasury: DemoTreasury | undefined): PartyDraft =>
    treasury === undefined
      ? emptyParty()
      : { ...emptyParty(treasury.role), refundTo: treasury.refundTo ?? "" };
  const ada = currencies.find((c) => c.currency.policy === "");
  return {
    supplier: deployment.supplier ?? "",
    currency: currencyUnit((ada ?? currencies[0])?.currency ?? { policy: "", name: "" }),
    parties: [party(deployment.treasuries[0]), party(deployment.treasuries[1])],
    deadline: toDateTimeLocal(now + 24 * 3_600_000),
    invoice: null,
  };
}

export function CreateAgreement({
  deployment,
  params,
  wallet,
  provider,
  settings,
  network,
  onCancel,
  onOpened,
}: {
  deployment: CofiDeployment;
  params: CofiParams;
  wallet: WalletState;
  provider: ChainProvider;
  settings: ProviderSettings;
  network: Network;
  onCancel: () => void;
  onOpened: (opened: JustOpened) => void;
}) {
  const currencies = useMemo(
    () => params.currencies.map((c) => currencyInfo(c.currency, deployment.testToken)),
    [params, deployment.testToken],
  );
  const [draft, setDraft] = useState<AgreementDraft>(() => initialDraft(deployment, currencies, Date.now()));
  const [showErrors, setShowErrors] = useState(false);
  const [invoiceError, setInvoiceError] = useState<string | null>(null);
  // The chosen PDF's bytes, for the preview only: the draft keeps its fingerprint.
  const [invoicePdf, setInvoicePdf] = useState<Blob | null>(null);
  // Only the latest file chosen may land in the draft.
  const [invoicePicks] = useState(latestPick);
  const [step, setStep] = useState<Step>({ kind: "editing" });

  const result = checkDraft(draft, {
    params,
    currencies,
    treasuries: deployment.treasuries,
    now: Date.now(),
    networkId: 0,
  });
  const errors: FormErrors = showErrors && !result.ok ? result.errors : {};
  const info = currencies.find((c) => currencyUnit(c.currency) === draft.currency);
  const busy = step.kind === "building" || step.kind === "signing" || step.kind === "sending";
  const connected = wallet.kind === "connected" ? wallet : null;

  const update = (patch: Partial<AgreementDraft>) => setDraft((d) => ({ ...d, ...patch }));
  const updateParty = (i: number, patch: Partial<PartyDraft>) =>
    setDraft((d) => ({ ...d, parties: d.parties.map((p, j) => (j === i ? { ...p, ...patch } : p)) }));

  const chooseTreasury = (i: number, role: string) => {
    const treasury = deployment.treasuries.find((t) => t.role === role);
    const current = draft.parties[i]!;
    const previous = deployment.treasuries.find((t) => t.role === current.treasury);
    // Follow the treasury's refund address unless the person typed another one.
    const keepRefund = current.refundTo !== "" && current.refundTo !== previous?.refundTo;
    updateParty(i, {
      treasury: role,
      refundTo: keepRefund ? current.refundTo : (treasury?.refundTo ?? ""),
    });
  };

  const chooseInvoice = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    const isLatest = invoicePicks.pick();
    setInvoiceError(null);
    setInvoicePdf(null);
    update({ invoice: null });
    if (file === undefined) return;
    try {
      const { invoice, pdf } = await readInvoice(file);
      if (!isLatest()) return;
      update({ invoice });
      setInvoicePdf(pdf);
    } catch (error) {
      if (isLatest()) setInvoiceError((error as Error).message);
    }
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setShowErrors(true);
    if (!result.ok || connected === null || busy) return;
    setStep({ kind: "building" });
    try {
      const ctx = { provider, providerKind: settings.kind, network, deployment, api: connected.api };
      const contract = await cofiContract(ctx);
      const opened = await contract.openAgreement(result.terms, await chainNow(ctx));
      const txHash = await signAndSend(opened.built, (kind) => setStep({ kind }));
      onOpened({ agreementId: opened.agreementId, txHash });
    } catch (error) {
      setStep({ kind: "failed", message: describeTxError(error, connected.wallet.name) });
    }
  };

  return (
    <section className="panel create" aria-labelledby="create-title">
      <div className="agreements-head">
        <h1 id="create-title">{t("Nuevo acuerdo", "New agreement")}</h1>
        <button type="button" className="button" onClick={onCancel} disabled={busy}>
          {t("Volver a la lista", "Back to the list")}
        </button>
      </div>
      <p className="create-lead">
        {t(
          "Las tesorerías reservan su parte hasta el vencimiento. Si todas reservan, el proveedor cobra la factura completa; si no, cada una recupera lo suyo.",
          "The treasuries reserve their share until the deadline. If all of them reserve, the supplier is paid the whole invoice; if not, each one gets its share back.",
        )}
      </p>

      {connected === null && (
        <p className="notice notice-warn">
          {t(
            "Conectá tu wallet para crear el acuerdo: paga la comisión de la red y firma.",
            "Connect your wallet to create the agreement: it pays the network fee and signs.",
          )}
        </p>
      )}
      {connected !== null && connected.account.lovelace < LOW_BALANCE && (
        <p className="notice notice-warn">
          {t(
            `Tu wallet tiene ${formatAda(connected.account.lovelace)}. Abrir un acuerdo bloquea unos 2 ADA hasta que se liquida o se devuelve, más la comisión de la red: puede no alcanzar.`,
            `Your wallet has ${formatAda(connected.account.lovelace)}. Opening an agreement locks about 2 ADA until it is settled or refunded, plus the network fee: it may not be enough.`,
          )}
        </p>
      )}

      <form className="create-form" onSubmit={submit} noValidate>
        <fieldset disabled={busy}>
          <Field
            label={t("Dirección del proveedor", "Supplier's address")}
            error={errors.supplier}
            hint={t("Recibe el total de la factura al liquidar.", "Receives the invoice total on settlement.")}
          >
            {(id, describedBy) => (
              <input
                id={id}
                aria-describedby={describedBy}
                className="input input-mono"
                value={draft.supplier}
                onChange={(e) => update({ supplier: e.target.value })}
                placeholder="addr_test1…"
                spellCheck={false}
                autoComplete="off"
              />
            )}
          </Field>

          <div className="create-row">
            <Field label={t("Moneda", "Currency")} error={errors.currency}>
              {(id, describedBy) => (
                <select
                  id={id}
                  aria-describedby={describedBy}
                  className="input"
                  value={draft.currency}
                  onChange={(e) => update({ currency: e.target.value })}
                >
                  {currencies.map((c) => (
                    <option key={currencyUnit(c.currency)} value={currencyUnit(c.currency)}>
                      {c.label}
                    </option>
                  ))}
                </select>
              )}
            </Field>
            <Field
              label={t("Vencimiento", "Deadline")}
              error={errors.deadline}
              hint={t(
                `Hasta ${Math.floor(params.maxDuration / 86_400_000)} días desde hoy.`,
                `Up to ${Math.floor(params.maxDuration / 86_400_000)} days from today.`,
              )}
            >
              {(id, describedBy) => (
                <input
                  id={id}
                  aria-describedby={describedBy}
                  className="input"
                  type="datetime-local"
                  value={draft.deadline}
                  onChange={(e) => update({ deadline: e.target.value })}
                />
              )}
            </Field>
          </div>

          <Field
            label={t("Factura (PDF)", "Invoice (PDF)")}
            error={invoiceError ?? errors.invoice}
            hint={t(
              "Se muestra y se calcula su huella SHA-256 en este navegador. El archivo no se sube a ningún lado.",
              "It is shown and its SHA-256 fingerprint is computed in this browser. The file is not uploaded anywhere.",
            )}
          >
            {(id, describedBy) => (
              <input
                id={id}
                aria-describedby={describedBy}
                className="input input-file"
                type="file"
                accept="application/pdf,.pdf"
                onChange={chooseInvoice}
              />
            )}
          </Field>
          {draft.invoice !== null && (
            <p className="invoice-hash">
              <span>{t(`SHA-256 de ${draft.invoice.name}`, `SHA-256 of ${draft.invoice.name}`)}</span>
              <code>{draft.invoice.sha256}</code>
            </p>
          )}
          {draft.invoice !== null && invoicePdf !== null && <InvoicePreview invoice={draft.invoice} pdf={invoicePdf} />}

          <fieldset className="parties">
            <legend>{t("Tesorerías que cofinancian", "Co-financing treasuries")}</legend>
            {errors.parties !== undefined && <p className="field-error">{errors.parties}</p>}
            {draft.parties.map((party, i) => (
              <PartyRow
                key={i}
                index={i}
                party={party}
                treasuries={deployment.treasuries}
                info={info}
                errors={errors}
                canRemove={draft.parties.length > MIN_PARTIES}
                onChange={(patch) => updateParty(i, patch)}
                onTreasury={(role) => chooseTreasury(i, role)}
                onRemove={() => update({ parties: draft.parties.filter((_, j) => j !== i) })}
              />
            ))}
            {draft.parties.length < MAX_PARTIES && (
              <button
                type="button"
                className="button"
                onClick={() => update({ parties: [...draft.parties, emptyParty()] })}
              >
                {t("Agregar tesorería", "Add treasury")}
              </button>
            )}
          </fieldset>
        </fieldset>

        <PreviewTable preview={result.preview} draft={draft} treasuries={deployment.treasuries} />

        {step.kind === "failed" && (
          <p className="notice notice-error" role="alert">
            {step.message}
          </p>
        )}
        {showErrors && !result.ok && step.kind !== "failed" && (
          <p className="notice notice-error" role="alert">
            {t("Revisá los campos marcados.", "Check the marked fields.")}
          </p>
        )}

        <div className="create-actions">
          <button type="submit" className="button button-primary" disabled={busy || connected === null}>
            {step.kind === "building" && t("Preparando la transacción…", "Preparing the transaction…")}
            {step.kind === "signing" &&
              t(`Firmá en ${connected?.wallet.name ?? "tu wallet"}…`, `Sign in ${connected?.wallet.name ?? "your wallet"}…`)}
            {step.kind === "sending" && t("Enviando…", "Sending…")}
            {(step.kind === "editing" || step.kind === "failed") && t("Firmar y crear el acuerdo", "Sign and create the agreement")}
          </button>
        </div>
      </form>
    </section>
  );
}

function PartyRow({
  index,
  party,
  treasuries,
  info,
  errors,
  canRemove,
  onChange,
  onTreasury,
  onRemove,
}: {
  index: number;
  party: PartyDraft;
  treasuries: DemoTreasury[];
  info: CurrencyInfo | undefined;
  errors: FormErrors;
  canRemove: boolean;
  onChange: (patch: Partial<PartyDraft>) => void;
  onTreasury: (role: string) => void;
  onRemove: () => void;
}) {
  const letter = partyLetter(index);
  const error = (field: string) => errors[`party.${index}.${field}`];
  return (
    <div className="party">
      <div className="party-head">
        <span className={`party-letter party-${index % 5}`} aria-hidden="true">
          {letter}
        </span>
        <h3>
          {t("Parte", "Party")} {letter}
        </h3>
        {canRemove && (
          <button type="button" className="link-button" onClick={onRemove}>
            {t("Quitar", "Remove")}
          </button>
        )}
      </div>
      <div className="create-row">
        <Field label={`${t("Tesorería", "Treasury")} ${letter}`} error={error("wallet")}>
          {(id, describedBy) => (
            <select
              id={id}
              aria-describedby={describedBy}
              className="input"
              value={party.treasury}
              onChange={(e) => onTreasury(e.target.value)}
            >
              {treasuries.map((treasury) => (
                <option key={treasury.role} value={treasury.role}>
                  {treasuryLabel(treasury)}
                </option>
              ))}
              <option value={OTHER_WALLET}>{t("Otra Smart Wallet…", "Another Smart Wallet…")}</option>
            </select>
          )}
        </Field>
        <Field label={`${t("Monto", "Amount")} ${letter}${info ? ` (${info.label})` : ""}`} error={error("amount")}>
          {(id, describedBy) => (
            <input
              id={id}
              aria-describedby={describedBy}
              className="input input-amount"
              inputMode="decimal"
              value={party.amount}
              onChange={(e) => onChange({ amount: e.target.value })}
              placeholder="0"
              autoComplete="off"
            />
          )}
        </Field>
      </div>
      {party.treasury === OTHER_WALLET && (
        <div className="create-row">
          <Field
            label={t(`Policy de la wallet ${letter}`, `Wallet ${letter} policy`)}
            hint={t("56 caracteres hex: el hash del script.", "56 hex characters: the script hash.")}
          >
            {(id, describedBy) => (
              <input
                id={id}
                aria-describedby={describedBy}
                className="input input-mono"
                value={party.policyId}
                onChange={(e) => onChange({ policyId: e.target.value })}
                spellCheck={false}
                autoComplete="off"
              />
            )}
          </Field>
          <Field label={t(`NFT de la wallet ${letter}`, `Wallet ${letter} NFT`)} hint={t("Nombre del NFT en hex.", "The NFT's name in hex.")}>
            {(id, describedBy) => (
              <input
                id={id}
                aria-describedby={describedBy}
                className="input input-mono"
                value={party.nftName}
                onChange={(e) => onChange({ nftName: e.target.value })}
                spellCheck={false}
                autoComplete="off"
              />
            )}
          </Field>
        </div>
      )}
      <Field
        label={`${t("Devolución", "Refund")} ${letter}`}
        error={error("refundTo")}
        hint={t(
          "Dirección que recupera la reserva si el acuerdo vence sin completarse.",
          "The address that gets the reserve back if the agreement expires incomplete.",
        )}
      >
        {(id, describedBy) => (
          <input
            id={id}
            aria-describedby={describedBy}
            className="input input-mono"
            value={party.refundTo}
            onChange={(e) => onChange({ refundTo: e.target.value })}
            placeholder="addr_test1…"
            spellCheck={false}
            autoComplete="off"
          />
        )}
      </Field>
    </div>
  );
}

const formatBps = (bps: number) =>
  `${numberFormat({ maximumFractionDigits: 2 }).format(bps / 100)} %`;

function PreviewTable({
  preview,
  draft,
  treasuries,
}: {
  preview: Preview | null;
  draft: AgreementDraft;
  treasuries: DemoTreasury[];
}) {
  return (
    <section className="preview" aria-labelledby="preview-title" aria-live="polite">
      <h2 id="preview-title">{t("Antes de firmar", "Before signing")}</h2>
      {preview === null ? (
        <p className="preview-empty">
          {t(
            "Completá los montos para ver la comisión y cuánto deposita cada parte.",
            "Fill in the amounts to see the fee and how much each party deposits.",
          )}
        </p>
      ) : (
        <>
          <p className="preview-fee">
            {t(
              `Comisión del protocolo: ${formatBps(preview.feeBps)} del total, mínimo ${formatAmount(preview.feeMin, preview.info)}`,
              `Protocol fee: ${formatBps(preview.feeBps)} of the total, at least ${formatAmount(preview.feeMin, preview.info)}`,
            )}
            {" = "}
            <strong>{formatAmount(preview.fee, preview.info)}</strong>
            {t(", repartida según el monto de cada parte.", ", split by each party's amount.")}
          </p>
          <table className="preview-table">
            <thead>
              <tr>
                <th scope="col">{t("Parte", "Party")}</th>
                <th scope="col">{t("Monto", "Amount")}</th>
                <th scope="col">{t("Comisión", "Fee")}</th>
                <th scope="col">{t("Deposita", "Deposits")}</th>
              </tr>
            </thead>
            <tbody>
              {preview.parties.map((p, i) => {
                const chosen = treasuries.find((treasury) => treasury.role === draft.parties[i]?.treasury);
                const name = chosen === undefined ? "Smart Wallet" : treasuryLabel(chosen);
                return (
                  <tr key={i}>
                    <th scope="row">
                      {partyLetter(i)} · {name}
                    </th>
                    <td>{formatAmount(p.amount, preview.info)}</td>
                    <td>{formatAmount(p.fee, preview.info)}</td>
                    <td>
                      <strong>{formatAmount(p.deposit, preview.info)}</strong>
                    </td>
                  </tr>
                );
              })}
            </tbody>
            <tfoot>
              <tr>
                <th scope="row">Total</th>
                <td>{formatAmount(preview.total, preview.info)}</td>
                <td>{formatAmount(preview.fee, preview.info)}</td>
                <td>
                  <strong>{formatAmount(preview.total + preview.fee, preview.info)}</strong>
                </td>
              </tr>
            </tfoot>
          </table>
          <p className="preview-note">
            {t(
              `El proveedor cobra ${formatAmount(preview.total, preview.info)} al liquidar.`,
              `The supplier is paid ${formatAmount(preview.total, preview.info)} on settlement.`,
            )}
          </p>
        </>
      )}
    </section>
  );
}
