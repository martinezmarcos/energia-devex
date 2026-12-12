import { t } from "./i18n";

// The invoice's fingerprint: the agreement stores the SHA-256 of the PDF
// (`invoice_hash`), never the file. It is computed here, in the browser, with
// Web Crypto; the file is not sent anywhere.

/** Largest invoice the form takes. A PDF invoice is far smaller. */
export const MAX_INVOICE_BYTES = 20 * 1024 * 1024;

/** SHA-256 of the bytes, as 64 lowercase hex characters. */
export async function sha256Hex(bytes: ArrayBuffer | Uint8Array): Promise<string> {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const digest = await crypto.subtle.digest("SHA-256", data as Uint8Array<ArrayBuffer>);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Whether the bytes start like a PDF ("%PDF-"). */
export function looksLikePdf(bytes: Uint8Array): boolean {
  return bytes.length >= 5 && String.fromCharCode(...bytes.subarray(0, 5)) === "%PDF-";
}

export type HashedInvoice = { name: string; size: number; sha256: string };

/** Read and fingerprint a chosen file. Throws, in words for the person, if it is not an invoice PDF. */
export async function hashInvoice(file: Pick<File, "name" | "size" | "arrayBuffer">): Promise<HashedInvoice> {
  if (file.size === 0) throw new Error(t("El archivo está vacío.", "The file is empty."));
  if (file.size > MAX_INVOICE_BYTES) {
    throw new Error(t("El archivo pesa más de 20 MB: no parece una factura.", "The file is over 20 MB: it does not look like an invoice."));
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (!looksLikePdf(bytes)) throw new Error(t("El archivo no es un PDF.", "The file is not a PDF."));
  return { name: file.name, size: file.size, sha256: await sha256Hex(bytes) };
}

/**
 * Tells the latest of several overlapping picks: each `pick()` returns a check
 * that stays true only until the next pick. Hashing a large PDF takes a while,
 * and a file chosen earlier must not overwrite the hash of one chosen later.
 */
export function latestPick(): { pick(): () => boolean } {
  let latest = 0;
  return {
    pick() {
      const mine = ++latest;
      return () => mine === latest;
    },
  };
}
