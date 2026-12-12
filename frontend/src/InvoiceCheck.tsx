import { type ChangeEvent, useId, useState } from "react";

import { t } from "./i18n";
import { latestPick, readInvoice } from "./invoice";

// Check a PDF against the agreement: its SHA-256, computed here in the
// browser, against the fingerprint the agreement keeps on chain. The file is
// not uploaded anywhere. Anyone can do it, with or without a wallet: the
// supplier, an auditor, an organization's accountant.

type Check =
  | { kind: "idle" }
  | { kind: "reading" }
  | { kind: "match"; name: string }
  | { kind: "mismatch"; name: string; sha256: string }
  | { kind: "error"; message: string };

export function InvoiceCheck({ expected }: { expected: string }) {
  const id = useId();
  const [check, setCheck] = useState<Check>({ kind: "idle" });
  const [picks] = useState(latestPick);

  async function choose(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = ""; // The same file can be checked again.
    if (file === undefined) return;
    const isLatest = picks.pick();
    setCheck({ kind: "reading" });
    try {
      const { invoice } = await readInvoice(file);
      if (!isLatest()) return;
      setCheck(
        invoice.sha256 === expected.toLowerCase()
          ? { kind: "match", name: invoice.name }
          : { kind: "mismatch", name: invoice.name, sha256: invoice.sha256 },
      );
    } catch (error) {
      if (isLatest()) setCheck({ kind: "error", message: (error as Error).message });
    }
  }

  return (
    <section className="invoice-check" aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`}>
        {t({
          es: "Verificar la factura",
          en: "Check the invoice",
          pt: "Verificar a fatura",
          fr: "Vérifier la facture",
          it: "Verifica la fattura",
        })}
      </h2>
      <p className="cell-note">
        {t({
          es: "Elegí el PDF y se compara con la huella que este acuerdo guarda en la cadena. El archivo no sale de este navegador.",
          en: "Choose the PDF and it is compared with the fingerprint this agreement keeps on chain. The file never leaves this browser.",
          pt: "Escolha o PDF e ele é comparado com a impressão digital que este acordo guarda na blockchain. O arquivo não sai deste navegador.",
          fr: "Choisissez le PDF : il est comparé à l'empreinte que cet accord conserve sur la chaîne. Le fichier ne quitte pas ce navigateur.",
          it: "Scegli il PDF e viene confrontato con l'impronta che questo accordo conserva sulla catena. Il file non lascia questo browser.",
        })}
      </p>
      <input
        id={`${id}-file`}
        className="visually-hidden"
        type="file"
        accept="application/pdf,.pdf"
        onChange={choose}
      />
      <label className="button invoice-check-pick" htmlFor={`${id}-file`}>
        {t({
          es: "Elegir PDF",
          en: "Choose PDF",
          pt: "Escolher PDF",
          fr: "Choisir un PDF",
          it: "Scegli PDF",
        })}
      </label>
      <div aria-live="polite">
        {check.kind === "reading" && (
          <p className="cell-note">
            {t({
              es: "Calculando la huella…",
              en: "Computing the fingerprint…",
              pt: "Calculando a impressão digital…",
              fr: "Calcul de l'empreinte…",
              it: "Calcolo dell'impronta…",
            })}
          </p>
        )}
        {check.kind === "match" && (
          <p className="notice notice-ok invoice-check-result">
            <strong>
              {t({
                es: "Coincide.",
                en: "It matches.",
                pt: "Confere.",
                fr: "Elle correspond.",
                it: "Corrisponde.",
              })}
            </strong>{" "}
            {t({
              es: `${check.name} es la factura de este acuerdo, sin un solo byte cambiado.`,
              en: `${check.name} is this agreement's invoice, without a single byte changed.`,
              pt: `${check.name} é a fatura deste acordo, sem nenhum byte alterado.`,
              fr: `${check.name} est la facture de cet accord, sans un seul octet modifié.`,
              it: `${check.name} è la fattura di questo accordo, senza un solo byte cambiato.`,
            })}
          </p>
        )}
        {check.kind === "mismatch" && (
          <div className="notice notice-error invoice-check-result" role="alert">
            <p>
              <strong>
                {t({
                  es: "No coincide.",
                  en: "It does not match.",
                  pt: "Não confere.",
                  fr: "Elle ne correspond pas.",
                  it: "Non corrisponde.",
                })}
              </strong>{" "}
              {t({
                es: `${check.name} no es la factura de este acuerdo, o fue modificada después.`,
                en: `${check.name} is not this agreement's invoice, or it was changed afterwards.`,
                pt: `${check.name} não é a fatura deste acordo, ou foi modificada depois.`,
                fr: `${check.name} n'est pas la facture de cet accord, ou elle a été modifiée depuis.`,
                it: `${check.name} non è la fattura di questo accordo, oppure è stata modificata dopo.`,
              })}
            </p>
            <p className="cell-note">
              {t({
                es: "Su huella:",
                en: "Its fingerprint:",
                pt: "A impressão digital dele:",
                fr: "Son empreinte :",
                it: "La sua impronta:",
              })}{" "}
              <code>{check.sha256}</code>
            </p>
          </div>
        )}
        {check.kind === "error" && (
          <p className="notice notice-error invoice-check-result" role="alert">
            {check.message}
          </p>
        )}
      </div>
    </section>
  );
}
