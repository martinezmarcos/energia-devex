// The agreement screens' views, kept in the URL's hash so the back button, a
// reload and a shared link keep them: "#/nuevo", "#/tesorerias", "#/acuerdo/<id>",
// "#/firmar/<payload>" (a deposit for co-signers to sign, ./multisig.ts), or the list.

export type View =
  | { kind: "list" }
  | { kind: "create" }
  | { kind: "treasuries" }
  | { kind: "detail"; agreementId: string }
  | { kind: "sign"; payload: string };

const CREATE_HASH = "#/nuevo";
const TREASURIES_HASH = "#/tesorerias";
const DETAIL_HASH = /^#\/acuerdo\/([0-9a-f]{56})$/;
/**
 * The payload is taken as written (base64url is case-sensitive), whatever it
 * holds: a link a chat cut or added to must say it is damaged, not show the list.
 */
const SIGN_HASH = /^#\/firmar\/(.+)$/s;

/** The view a URL hash names. Anything else is the list. */
export function viewOf(hash: string): View {
  if (hash === CREATE_HASH) return { kind: "create" };
  if (hash === TREASURIES_HASH) return { kind: "treasuries" };
  const sign = SIGN_HASH.exec(hash);
  if (sign !== null) return { kind: "sign", payload: sign[1]! };
  const detail = DETAIL_HASH.exec(hash.toLowerCase());
  return detail === null ? { kind: "list" } : { kind: "detail", agreementId: detail[1]! };
}

export function hashOf(view: View): string {
  switch (view.kind) {
    case "create":
      return CREATE_HASH;
    case "treasuries":
      return TREASURIES_HASH;
    case "detail":
      return `#/acuerdo/${view.agreementId}`;
    case "sign":
      return `#/firmar/${view.payload}`;
    case "list":
      return "";
  }
}

/**
 * The link a co-signer opens: this page's address with the request in the
 * hash. The hash never reaches a server, so the transaction is not sent
 * anywhere by sharing it.
 */
export function signingUrl(location: Pick<Location, "origin" | "pathname">, payload: string): string {
  return `${location.origin}${location.pathname}${hashOf({ kind: "sign", payload })}`;
}
