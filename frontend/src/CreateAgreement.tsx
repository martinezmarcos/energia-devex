import { type ChangeEvent, type FormEvent, type ReactNode, useMemo, useState } from "react";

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
import { type ChainProvider, fetchChainTip } from "./chain";
import { describeTxError } from "./cofiChain";
import type { Network, ProviderSettings } from "./config";
import type { CofiDeployment, DemoTreasury } from "./deployment";
import { hashInvoice, latestPick } from "./invoice";
import { appBlueprint } from "./protocol/app-blueprint";
import { partyLetter } from "./protocol/agreements";
import { CofiContract, type CofiParams, currencyUnit, MAX_PARTIES, MIN_PARTIES } from "./protocol/cofi";
import { formatAda, type WalletState } from "./wallet";

const TREASURY_NAMES: Record<string, string> = { sponsor: "Patrocinador", community: "Comunidad" };
const treasuryName = (role: string) => TREASURY_NAMES[role] ?? role;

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
    update({ invoice: null });
    if (file === undefined) return;
    try {
      const invoice = await hashInvoice(file);
      if (isLatest()) update({ invoice });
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
      const ref = deployment.referenceScript;
      const referenceScript =
        ref === undefined
          ? undefined
          : (await provider.fetchUTxOs(ref.txHash, ref.outputIndex)).find((u) => u.input.outputIndex === ref.outputIndex);
      const contract = new CofiContract({
        provider,
        network,
        wallet: connected.api,
        settings: deployment.settings,
        blueprint: appBlueprint,
        referenceScript,
      });
      // The chain's time, not the browser's: the validity range starts there.
      const now = (await fetchChainTip(provider, settings.kind)).time;
      const opened = await contract.openAgreement(result.terms, now);
      setStep({ kind: "signing" });
      await opened.built.sign();
      setStep({ kind: "sending" });
      await opened.built.submit();
      onOpened({ agreementId: opened.agreementId, txHash: opened.built.txHash });
    } catch (error) {
      setStep({ kind: "failed", message: describeTxError(error, connected.wallet.name) });
    }
  };

  return (
    <section className="panel create" aria-labelledby="create-title">
      <div className="agreements-head">
        <h1 id="create-title">Nuevo acuerdo</h1>
        <button type="button" className="button" onClick={onCancel} disabled={busy}>
          Volver a la lista
        </button>
      </div>
      <p className="create-lead">
        Las tesorerías reservan su parte hasta el vencimiento. Si todas reservan, el proveedor cobra la factura
        completa; si no, cada una recupera lo suyo.
      </p>

      {connected === null && (
        <p className="notice notice-warn">Conectá tu wallet para crear el acuerdo: paga la comisión de la red y firma.</p>
      )}
      {connected !== null && connected.account.lovelace < LOW_BALANCE && (
        <p className="notice notice-warn">
          Tu wallet tiene {formatAda(connected.account.lovelace)}. Abrir un acuerdo bloquea unos 2 ADA hasta que se
          liquida o se devuelve, más la comisión de la red: puede no alcanzar.
        </p>
      )}

      <form className="create-form" onSubmit={submit} noValidate>
        <fieldset disabled={busy}>
          <Field label="Dirección del proveedor" error={errors.supplier} hint="Recibe el total de la factura al liquidar.">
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
            <Field label="Moneda" error={errors.currency}>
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
              label="Vencimiento"
              error={errors.deadline}
              hint={`Hasta ${Math.floor(params.maxDuration / 86_400_000)} días desde hoy.`}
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
            label="Factura (PDF)"
            error={invoiceError ?? errors.invoice}
            hint="Se calcula su huella SHA-256 en este navegador. El archivo no se sube a ningún lado."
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
              <span>SHA-256 de {draft.invoice.name}</span>
              <code>{draft.invoice.sha256}</code>
            </p>
          )}

          <fieldset className="parties">
            <legend>Tesorerías que cofinancian</legend>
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
                Agregar tesorería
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
            Revisá los campos marcados.
          </p>
        )}

        <div className="create-actions">
          <button type="submit" className="button button-primary" disabled={busy || connected === null}>
            {step.kind === "building" && "Preparando la transacción…"}
            {step.kind === "signing" && `Firmá en ${connected?.wallet.name ?? "tu wallet"}…`}
            {step.kind === "sending" && "Enviando…"}
            {(step.kind === "editing" || step.kind === "failed") && "Firmar y crear el acuerdo"}
          </button>
        </div>
      </form>
    </section>
  );
}

function Field({
  label,
  error,
  hint,
  children,
}: {
  label: string;
  error?: string;
  hint?: string;
  children: (id: string, describedBy: string | undefined) => ReactNode;
}) {
  const id = `f-${label.replace(/\W+/g, "-").toLowerCase()}`;
  const describedBy = [hint && `${id}-hint`, error && `${id}-error`].filter(Boolean).join(" ") || undefined;
  return (
    <div className={`field${error ? " field-invalid" : ""}`}>
      <label htmlFor={id}>{label}</label>
      {children(id, describedBy)}
      {hint && (
        <p className="field-hint" id={`${id}-hint`}>
          {hint}
        </p>
      )}
      {error && (
        <p className="field-error" id={`${id}-error`}>
          {error}
        </p>
      )}
    </div>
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
        <span className="party-letter" aria-hidden="true">
          {letter}
        </span>
        <h3>Parte {letter}</h3>
        {canRemove && (
          <button type="button" className="link-button" onClick={onRemove}>
            Quitar
          </button>
        )}
      </div>
      <div className="create-row">
        <Field label={`Tesorería ${letter}`} error={error("wallet")}>
          {(id, describedBy) => (
            <select
              id={id}
              aria-describedby={describedBy}
              className="input"
              value={party.treasury}
              onChange={(e) => onTreasury(e.target.value)}
            >
              {treasuries.map((t) => (
                <option key={t.role} value={t.role}>
                  {treasuryName(t.role)}
                </option>
              ))}
              <option value={OTHER_WALLET}>Otra Smart Wallet…</option>
            </select>
          )}
        </Field>
        <Field label={`Monto ${letter}${info ? ` (${info.label})` : ""}`} error={error("amount")}>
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
          <Field label={`Policy de la wallet ${letter}`} hint="56 caracteres hex: el hash del script.">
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
          <Field label={`NFT de la wallet ${letter}`} hint="Nombre del NFT en hex.">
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
        label={`Devolución ${letter}`}
        error={error("refundTo")}
        hint="Dirección que recupera la reserva si el acuerdo vence sin completarse."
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
  `${new Intl.NumberFormat("es-AR", { maximumFractionDigits: 2 }).format(bps / 100)} %`;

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
      <h2 id="preview-title">Antes de firmar</h2>
      {preview === null ? (
        <p className="preview-empty">Completá los montos para ver la comisión y cuánto deposita cada parte.</p>
      ) : (
        <>
          <p className="preview-fee">
            Comisión del protocolo: {formatBps(preview.feeBps)} del total, mínimo {formatAmount(preview.feeMin, preview.info)}
            {" = "}
            <strong>{formatAmount(preview.fee, preview.info)}</strong>, repartida según el monto de cada parte.
          </p>
          <table className="preview-table">
            <thead>
              <tr>
                <th scope="col">Parte</th>
                <th scope="col">Monto</th>
                <th scope="col">Comisión</th>
                <th scope="col">Deposita</th>
              </tr>
            </thead>
            <tbody>
              {preview.parties.map((p, i) => {
                const role = draft.parties[i]?.treasury;
                const name = role !== undefined && treasuries.some((t) => t.role === role) ? treasuryName(role) : "Smart Wallet";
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
          <p className="preview-note">El proveedor cobra {formatAmount(preview.total, preview.info)} al liquidar.</p>
        </>
      )}
    </section>
  );
}
