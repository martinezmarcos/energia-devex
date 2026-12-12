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
import { FiatValue } from "./AdaPrice";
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
        <h1 id="create-title">{t({
          es: "Nuevo acuerdo",
          en: "New agreement",
          pt: "Novo acordo",
          fr: "Nouvel accord",
          it: "Nuovo accordo",
        })}</h1>
        <button type="button" className="button" onClick={onCancel} disabled={busy}>
          {t({
            es: "Volver a la lista",
            en: "Back to the list",
            pt: "Voltar à lista",
            fr: "Retour à la liste",
            it: "Torna all'elenco",
          })}
        </button>
      </div>
      <p className="create-lead">
        {t({
          es: "Las tesorerías reservan su parte hasta el vencimiento. Si todas reservan, el proveedor cobra la factura completa; si no, cada una recupera lo suyo.",
          en: "The treasuries reserve their share until the deadline. If all of them reserve, the supplier is paid the whole invoice; if not, each one gets its share back.",
          pt: "As tesourarias reservam sua parte até o vencimento. Se todas reservarem, o fornecedor recebe a fatura inteira; se não, cada uma recupera o que é seu.",
          fr: "Les trésoreries réservent leur part jusqu'à l'échéance. Si toutes réservent, le fournisseur est payé de la facture entière ; sinon, chacune récupère la sienne.",
          it: "Le tesorerie riservano la propria quota fino alla scadenza. Se tutte riservano, il fornitore riceve l'intera fattura; altrimenti ognuna recupera la propria.",
        })}
      </p>

      {connected === null && (
        <p className="notice notice-warn">
          {t({
            es: "Conectá tu wallet para crear el acuerdo: paga la comisión de la red y firma.",
            en: "Connect your wallet to create the agreement: it pays the network fee and signs.",
            pt: "Conecte sua carteira para criar o acordo: ela paga a taxa da rede e assina.",
            fr: "Connectez votre portefeuille pour créer l'accord : il paie les frais de réseau et signe.",
            it: "Collega il tuo wallet per creare l'accordo: paga la commissione di rete e firma.",
          })}
        </p>
      )}
      {connected !== null && connected.account.lovelace < LOW_BALANCE && (
        <p className="notice notice-warn">
          {t({
            es: `Tu wallet tiene ${formatAda(connected.account.lovelace)}. Abrir un acuerdo bloquea unos 2 ADA hasta que se liquida o se devuelve, más la comisión de la red: puede no alcanzar.`,
            en: `Your wallet has ${formatAda(connected.account.lovelace)}. Opening an agreement locks about 2 ADA until it is settled or refunded, plus the network fee: it may not be enough.`,
            pt: `Sua carteira tem ${formatAda(connected.account.lovelace)}. Abrir um acordo bloqueia uns 2 ADA até ele ser liquidado ou devolvido, mais a taxa da rede: pode não ser suficiente.`,
            fr: `Votre portefeuille contient ${formatAda(connected.account.lovelace)}. Ouvrir un accord bloque environ 2 ADA jusqu'à son règlement ou son remboursement, plus les frais de réseau : cela peut ne pas suffire.`,
            it: `Il tuo wallet ha ${formatAda(connected.account.lovelace)}. Aprire un accordo blocca circa 2 ADA finché non viene liquidato o rimborsato, più la commissione di rete: potrebbe non bastare.`,
          })}
        </p>
      )}

      <form className="create-form" onSubmit={submit} noValidate>
        <fieldset disabled={busy}>
          <Field
            label={t({
              es: "Dirección del proveedor",
              en: "Supplier's address",
              pt: "Endereço do fornecedor",
              fr: "Adresse du fournisseur",
              it: "Indirizzo del fornitore",
            })}
            error={errors.supplier}
            hint={t({
              es: "Recibe el total de la factura al liquidar.",
              en: "Receives the invoice total on settlement.",
              pt: "Recebe o total da fatura ao liquidar.",
              fr: "Reçoit le total de la facture au règlement.",
              it: "Riceve il totale della fattura alla liquidazione.",
            })}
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
            <Field label={t({
              es: "Moneda",
              en: "Currency",
              pt: "Moeda",
              fr: "Devise",
              it: "Valuta",
            })} error={errors.currency}>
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
              label={t({
                es: "Vencimiento",
                en: "Deadline",
                pt: "Vencimento",
                fr: "Échéance",
                it: "Scadenza",
              })}
              error={errors.deadline}
              hint={t({
                es: `Hasta ${Math.floor(params.maxDuration / 86_400_000)} días desde hoy.`,
                en: `Up to ${Math.floor(params.maxDuration / 86_400_000)} days from today.`,
                pt: `Até ${Math.floor(params.maxDuration / 86_400_000)} dias a partir de hoje.`,
                fr: `Jusqu'à ${Math.floor(params.maxDuration / 86_400_000)} jours à partir d'aujourd'hui.`,
                it: `Fino a ${Math.floor(params.maxDuration / 86_400_000)} giorni da oggi.`,
              })}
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
            label={t({
              es: "Factura (PDF)",
              en: "Invoice (PDF)",
              pt: "Fatura (PDF)",
              fr: "Facture (PDF)",
              it: "Fattura (PDF)",
            })}
            error={invoiceError ?? errors.invoice}
            hint={t({
              es: "Se muestra y se calcula su huella SHA-256 en este navegador. El archivo no se sube a ningún lado.",
              en: "It is shown and its SHA-256 fingerprint is computed in this browser. The file is not uploaded anywhere.",
              pt: "O arquivo é mostrado e sua impressão digital SHA-256 é calculada neste navegador. Ele não é enviado a lugar nenhum.",
              fr: "Il est affiché et son empreinte SHA-256 est calculée dans ce navigateur. Le fichier n'est envoyé nulle part.",
              it: "Viene mostrato e la sua impronta SHA-256 viene calcolata in questo browser. Il file non viene caricato da nessuna parte.",
            })}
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
              <span>{t({
                es: `SHA-256 de ${draft.invoice.name}`,
                en: `SHA-256 of ${draft.invoice.name}`,
                pt: `SHA-256 de ${draft.invoice.name}`,
                fr: `SHA-256 de ${draft.invoice.name}`,
                it: `SHA-256 di ${draft.invoice.name}`,
              })}</span>
              <code>{draft.invoice.sha256}</code>
            </p>
          )}
          {draft.invoice !== null && invoicePdf !== null && <InvoicePreview invoice={draft.invoice} pdf={invoicePdf} />}

          <fieldset className="parties">
            <legend>{t({
              es: "Tesorerías que cofinancian",
              en: "Co-financing treasuries",
              pt: "Tesourarias que cofinanciam",
              fr: "Trésoreries qui cofinancent",
              it: "Tesorerie che cofinanziano",
            })}</legend>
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
                {t({
                  es: "Agregar tesorería",
                  en: "Add treasury",
                  pt: "Adicionar tesouraria",
                  fr: "Ajouter une trésorerie",
                  it: "Aggiungi tesoreria",
                })}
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
            {t({
              es: "Revisá los campos marcados.",
              en: "Check the marked fields.",
              pt: "Confira os campos marcados.",
              fr: "Vérifiez les champs signalés.",
              it: "Controlla i campi segnalati.",
            })}
          </p>
        )}

        <div className="create-actions">
          <button type="submit" className="button button-primary" disabled={busy || connected === null}>
            {step.kind === "building" && t({
              es: "Preparando la transacción…",
              en: "Preparing the transaction…",
              pt: "Preparando a transação…",
              fr: "Préparation de la transaction…",
              it: "Preparazione della transazione…",
            })}
            {step.kind === "signing" &&
              t({
                es: `Firmá en ${connected?.wallet.name ?? "tu wallet"}…`,
                en: `Sign in ${connected?.wallet.name ?? "your wallet"}…`,
                pt: `Assine em ${connected?.wallet.name ?? "sua carteira"}…`,
                fr: `Signez dans ${connected?.wallet.name ?? "votre portefeuille"}…`,
                it: `Firma in ${connected?.wallet.name ?? "il tuo wallet"}…`,
              })}
            {step.kind === "sending" && t({
              es: "Enviando…",
              en: "Sending…",
              pt: "Enviando…",
              fr: "Envoi…",
              it: "Invio…",
            })}
            {(step.kind === "editing" || step.kind === "failed") && t({
              es: "Firmar y crear el acuerdo",
              en: "Sign and create the agreement",
              pt: "Assinar e criar o acordo",
              fr: "Signer et créer l'accord",
              it: "Firma e crea l'accordo",
            })}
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
          {t({
            es: "Parte",
            en: "Party",
            pt: "Parte",
            fr: "Partie",
            it: "Parte",
          })} {letter}
        </h3>
        {canRemove && (
          <button type="button" className="link-button" onClick={onRemove}>
            {t({
              es: "Quitar",
              en: "Remove",
              pt: "Remover",
              fr: "Retirer",
              it: "Rimuovi",
            })}
          </button>
        )}
      </div>
      <div className="create-row">
        <Field label={`${t({
          es: "Tesorería",
          en: "Treasury",
          pt: "Tesouraria",
          fr: "Trésorerie",
          it: "Tesoreria",
        })} ${letter}`} error={error("wallet")}>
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
              <option value={OTHER_WALLET}>{t({
                es: "Otra Smart Wallet…",
                en: "Another Smart Wallet…",
                pt: "Outra Smart Wallet…",
                fr: "Une autre Smart Wallet…",
                it: "Un'altra Smart Wallet…",
              })}</option>
            </select>
          )}
        </Field>
        <Field label={`${t({
          es: "Monto",
          en: "Amount",
          pt: "Valor",
          fr: "Montant",
          it: "Importo",
        })} ${letter}${info ? ` (${info.label})` : ""}`} error={error("amount")}>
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
            label={t({
              es: `Policy de la wallet ${letter}`,
              en: `Wallet ${letter} policy`,
              pt: `Policy da carteira ${letter}`,
              fr: `Policy du portefeuille ${letter}`,
              it: `Policy del wallet ${letter}`,
            })}
            hint={t({
              es: "56 caracteres hex: el hash del script.",
              en: "56 hex characters: the script hash.",
              pt: "56 caracteres hex: o hash do script.",
              fr: "56 caractères hex : le hash du script.",
              it: "56 caratteri hex: l'hash dello script.",
            })}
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
          <Field label={t({
            es: `NFT de la wallet ${letter}`,
            en: `Wallet ${letter} NFT`,
            pt: `NFT da carteira ${letter}`,
            fr: `NFT du portefeuille ${letter}`,
            it: `NFT del wallet ${letter}`,
          })} hint={t({
            es: "Nombre del NFT en hex.",
            en: "The NFT's name in hex.",
            pt: "O nome do NFT em hex.",
            fr: "Le nom du NFT en hex.",
            it: "Il nome dell'NFT in hex.",
          })}>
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
        label={`${t({
          es: "Devolución",
          en: "Refund",
          pt: "Devolução",
          fr: "Remboursement",
          it: "Rimborso",
        })} ${letter}`}
        error={error("refundTo")}
        hint={t({
          es: "Dirección que recupera la reserva si el acuerdo vence sin completarse.",
          en: "The address that gets the reserve back if the agreement expires incomplete.",
          pt: "Endereço que recupera a reserva se o acordo vencer sem se completar.",
          fr: "L'adresse qui récupère la réserve si l'accord arrive à échéance sans être complet.",
          it: "L'indirizzo che recupera la riserva se l'accordo scade senza completarsi.",
        })}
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
      <h2 id="preview-title">{t({
        es: "Antes de firmar",
        en: "Before signing",
        pt: "Antes de assinar",
        fr: "Avant de signer",
        it: "Prima di firmare",
      })}</h2>
      {preview === null ? (
        <p className="preview-empty">
          {t({
            es: "Completá los montos para ver la comisión y cuánto deposita cada parte.",
            en: "Fill in the amounts to see the fee and how much each party deposits.",
            pt: "Preencha os valores para ver a taxa e quanto cada parte deposita.",
            fr: "Remplissez les montants pour voir la commission et ce que dépose chaque partie.",
            it: "Inserisci gli importi per vedere la commissione e quanto deposita ogni parte.",
          })}
        </p>
      ) : (
        <>
          <p className="preview-fee">
            {t({
              es: `Comisión del protocolo: ${formatBps(preview.feeBps)} del total, mínimo ${formatAmount(preview.feeMin, preview.info)}`,
              en: `Protocol fee: ${formatBps(preview.feeBps)} of the total, at least ${formatAmount(preview.feeMin, preview.info)}`,
              pt: `Taxa do protocolo: ${formatBps(preview.feeBps)} do total, mínimo de ${formatAmount(preview.feeMin, preview.info)}`,
              fr: `Commission du protocole : ${formatBps(preview.feeBps)} du total, au minimum ${formatAmount(preview.feeMin, preview.info)}`,
              it: `Commissione del protocollo: ${formatBps(preview.feeBps)} del totale, minimo ${formatAmount(preview.feeMin, preview.info)}`,
            })}
            {" = "}
            <strong>{formatAmount(preview.fee, preview.info)}</strong>
            {t({
              es: ", repartida según el monto de cada parte.",
              en: ", split by each party's amount.",
              pt: ", dividida conforme o valor de cada parte.",
              fr: ", répartie selon le montant de chaque partie.",
              it: ", ripartita in base all'importo di ogni parte.",
            })}
          </p>
          <table className="preview-table">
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
                  es: "Monto",
                  en: "Amount",
                  pt: "Valor",
                  fr: "Montant",
                  it: "Importo",
                })}</th>
                <th scope="col">{t({
                  es: "Comisión",
                  en: "Fee",
                  pt: "Taxa",
                  fr: "Commission",
                  it: "Commissione",
                })}</th>
                <th scope="col">{t({
                  es: "Deposita",
                  en: "Deposits",
                  pt: "Deposita",
                  fr: "Dépose",
                  it: "Deposita",
                })}</th>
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
                      <FiatValue quantity={p.deposit} info={preview.info} />
                    </td>
                  </tr>
                );
              })}
            </tbody>
            <tfoot>
              <tr>
                <th scope="row">Total</th>
                <td>
                  {formatAmount(preview.total, preview.info)}
                  <FiatValue quantity={preview.total} info={preview.info} />
                </td>
                <td>{formatAmount(preview.fee, preview.info)}</td>
                <td>
                  <strong>{formatAmount(preview.total + preview.fee, preview.info)}</strong>
                  <FiatValue quantity={preview.total + preview.fee} info={preview.info} />
                </td>
              </tr>
            </tfoot>
          </table>
          <p className="preview-note">
            {t({
              es: `El proveedor cobra ${formatAmount(preview.total, preview.info)} al liquidar.`,
              en: `The supplier is paid ${formatAmount(preview.total, preview.info)} on settlement.`,
              pt: `O fornecedor recebe ${formatAmount(preview.total, preview.info)} ao liquidar.`,
              fr: `Le fournisseur reçoit ${formatAmount(preview.total, preview.info)} au règlement.`,
              it: `Il fornitore riceve ${formatAmount(preview.total, preview.info)} alla liquidazione.`,
            })}
          </p>
        </>
      )}
    </section>
  );
}
