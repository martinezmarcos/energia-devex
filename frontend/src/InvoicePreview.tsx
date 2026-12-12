import { useEffect, useState } from "react";

import { t } from "./i18n";
import { formatFileSize, type HashedInvoice } from "./invoice";

/**
 * A `blob:` URL for the bytes, revoked when they change or the component goes.
 * The URL points into this tab's memory: nothing is uploaded to show it.
 */
function useObjectUrl(blob: Blob): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    const created = URL.createObjectURL(blob);
    setUrl(created);
    return () => URL.revokeObjectURL(created);
  }, [blob]);
  return url;
}

/**
 * The chosen invoice, shown by the browser's own PDF viewer, so the person
 * checks it is the right document before its fingerprint goes on-chain.
 * Browsers without one (most phones) get a link that opens it in a new tab.
 */
export function InvoicePreview({ invoice, pdf }: { invoice: HashedInvoice; pdf: Blob }) {
  const url = useObjectUrl(pdf);
  const [shown, setShown] = useState(true);
  const inline = navigator.pdfViewerEnabled !== false;
  if (url === null) return null;
  return (
    <figure className="invoice-preview">
      <figcaption className="invoice-preview-head">
        <span className="invoice-preview-name">
          {invoice.name} · {formatFileSize(invoice.size)}
        </span>
        {inline && (
          <button type="button" className="link-button" aria-expanded={shown} onClick={() => setShown((s) => !s)}>
            {shown ? t("Ocultar", "Hide") : t("Ver factura", "Show invoice")}
          </button>
        )}
        <a className="invoice-preview-open" href={url} target="_blank" rel="noopener noreferrer">
          {t("Abrir en otra pestaña", "Open in a new tab")}
        </a>
      </figcaption>
      {inline ? (
        shown && (
          <iframe
            className="invoice-preview-frame"
            src={`${url}#view=FitH&navpanes=0`}
            title={t(`Vista previa de ${invoice.name}`, `Preview of ${invoice.name}`)}
          />
        )
      ) : (
        <p className="invoice-preview-note">
          {t("Este navegador no muestra PDFs dentro de la página.", "This browser does not show PDFs inside the page.")}
        </p>
      )}
    </figure>
  );
}
