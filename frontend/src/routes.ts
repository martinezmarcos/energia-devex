// The agreement screens' views, kept in the URL's hash so the back button, a
// reload and a shared link keep them: "#/nuevo", "#/tesorerias", "#/acuerdo/<id>",
// or the list.

export type View =
  | { kind: "list" }
  | { kind: "create" }
  | { kind: "treasuries" }
  | { kind: "detail"; agreementId: string };

const CREATE_HASH = "#/nuevo";
const TREASURIES_HASH = "#/tesorerias";
const DETAIL_HASH = /^#\/acuerdo\/([0-9a-f]{56})$/;

/** The view a URL hash names. Anything else is the list. */
export function viewOf(hash: string): View {
  if (hash === CREATE_HASH) return { kind: "create" };
  if (hash === TREASURIES_HASH) return { kind: "treasuries" };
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
    case "list":
      return "";
  }
}
