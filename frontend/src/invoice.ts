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
  if (file.size === 0) throw new Error(t({
    es: "El archivo está vacío.",
    en: "The file is empty.",
    pt: "O arquivo está vazio.",
    fr: "Le fichier est vide.",
    it: "Il file è vuoto.",
  }));
  if (file.size > MAX_INVOICE_BYTES) {
    throw new Error(t({
      es: "El archivo pesa más de 20 MB: no parece una factura.",
      en: "The file is over 20 MB: it does not look like an invoice.",
      pt: "O arquivo tem mais de 20 MB: não parece uma fatura.",
      fr: "Le fichier dépasse 20 Mo : ce n'est sans doute pas une facture.",
      it: "Il file supera i 20 MB: non sembra una fattura.",
    }));
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (!looksLikePdf(bytes)) throw new Error(t({
    es: "El archivo no es un PDF.",
    en: "The file is not a PDF.",
    pt: "O arquivo não é um PDF.",
    fr: "Le fichier n'est pas un PDF.",
    it: "Il file non è un PDF.",
  }));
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
