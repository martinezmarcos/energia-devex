import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import type { OpenReview, SignerAccess } from "./multisigReview";
import { SignerActions } from "./SignRequestParts";

// The app's build makes this module; the tests run without Vite's plugins.
vi.mock("virtual:cofi-blueprint", () => ({ default: null }));

// What the co-signer's screen offers for each thing a wallet can be to an
// order that passed its checks: the button says what it does, and whoever
// cannot sign gets none.

const LINK = "https://confi.site/#/firmar/abc";

const shown = (access: SignerAccess, { ready = false, completes = false, justSigned = false } = {}) =>
  renderToStaticMarkup(
    createElement(SignerActions, {
      review: { access, completes, status: { ready } } as OpenReview,
      walletName: "Eternl",
      link: LINK,
      justSigned,
      busy: null,
      settled: true,
      onSign: () => {},
      onSend: () => {},
    }),
  );

const primary = (html: string) => /button-primary[^>]*>([^<]*)</.exec(html)?.[1];

describe("what a co-signer is offered", () => {
  it("says beforehand whether signing also sends", () => {
    expect(primary(shown({ kind: "can-sign", signer: "aa" }))).toBe("Firmar");
    expect(primary(shown({ kind: "can-sign", signer: "aa" }, { completes: true }))).toBe("Firmar y enviar");
  });

  it("gives no button to whoever cannot sign, and says why", () => {
    for (const [kind, why] of [
      ["no-wallet", "Conectá tu wallet"],
      ["not-member", "no es miembro"],
      ["not-chosen", "eligió a otros"],
      ["signed", "Ya firmaste"],
      ["initiator", "Vos iniciaste"],
    ] as const) {
      const html = shown({ kind });
      expect(primary(html)).toBeUndefined();
      expect(html).toContain(why);
      // The link to pass on is for those whose signature it carries.
      expect(html.includes(LINK)).toBe(kind === "signed" || kind === "initiator");
    }
  });

  it("warns that the old link lacks the signature just made", () => {
    expect(shown({ kind: "signed" }, { justSigned: true })).toContain("ESTE link nuevo");
  });

  it("lets anyone send a complete order, and keeps its link at hand", () => {
    const html = shown({ kind: "no-wallet" }, { ready: true });
    expect(primary(html)).toBe("Enviar");
    expect(html).toContain(LINK);
  });
});
