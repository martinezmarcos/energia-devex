import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { formatFileSize, latestPick, looksLikePdf, MAX_INVOICE_BYTES, readInvoice, sha256Hex } from "./invoice";

const file = (bytes: Uint8Array, name = "factura.pdf") => ({
  name,
  size: bytes.length,
  arrayBuffer: async () => bytes.slice().buffer,
});

describe("sha256Hex", () => {
  it("matches the known digests", async () => {
    expect(await sha256Hex(new Uint8Array())).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    expect(await sha256Hex(new TextEncoder().encode("abc"))).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });
});

describe("readInvoice", () => {
  const demoPdf = () =>
    new Uint8Array(readFileSync(new URL("../../deployments/demo/factura-muestra-001.pdf", import.meta.url)));

  it("fingerprints the demo invoice as the off-chain demo does", async () => {
    const pdf = demoPdf();
    const { invoice } = await readInvoice(file(pdf));
    expect(invoice).toEqual({
      name: "factura.pdf",
      size: pdf.length,
      sha256: createHash("sha256").update(pdf).digest("hex"),
    });
  });

  it("keeps the same bytes as a PDF for the preview", async () => {
    const pdf = demoPdf();
    const { pdf: preview } = await readInvoice(file(pdf));
    expect(preview.type).toBe("application/pdf");
    expect(new Uint8Array(await preview.arrayBuffer())).toEqual(pdf);
  });

  it("refuses what is not an invoice PDF", async () => {
    await expect(readInvoice(file(new Uint8Array()))).rejects.toThrow(/vacío/);
    await expect(readInvoice(file(new TextEncoder().encode("hola")))).rejects.toThrow(/no es un PDF/);
    await expect(
      readInvoice({ name: "x.pdf", size: MAX_INVOICE_BYTES + 1, arrayBuffer: async () => new ArrayBuffer(0) }),
    ).rejects.toThrow(/20 MB/);
  });

  it("recognises the PDF header", () => {
    expect(looksLikePdf(new TextEncoder().encode("%PDF-1.7\n"))).toBe(true);
    expect(looksLikePdf(new TextEncoder().encode("%PD"))).toBe(false);
  });
});

describe("formatFileSize", () => {
  it("speaks in B, KB and MB", () => {
    expect(formatFileSize(830)).toBe("830 B");
    expect(formatFileSize(48 * 1024 + 300)).toBe("48 KB");
    expect(formatFileSize(1.25 * 1024 * 1024)).toBe("1,3 MB");
  });
});

describe("latestPick", () => {
  it("lets only the last file chosen land, whichever finishes hashing last", async () => {
    const picks = latestPick();
    let resolveFirst!: () => void;
    const slow = new Promise<void>((r) => (resolveFirst = r));
    const landed: string[] = [];
    const choose = async (name: string, work: Promise<void>) => {
      const isLatest = picks.pick();
      await work;
      if (isLatest()) landed.push(name);
    };
    const first = choose("primera.pdf", slow);
    await choose("segunda.pdf", Promise.resolve());
    resolveFirst();
    await first;
    expect(landed).toEqual(["segunda.pdf"]);
  });
});
