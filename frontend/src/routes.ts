// The agreement screens' views, kept in the URL's hash so the back button, a
// reload and a shared link keep them: "#/nuevo", "#/acuerdo/<id>", or the list.

export type View = { kind: "list" } | { kind: "create" } | { kind: "detail"; agreementId: string };

const CREATE_HASH = "#/nuevo";
const DETAIL_HASH = /^#\/acuerdo\/([0-9a-f]{56})$/;

/** The view a URL hash names. Anything else is the list. */
export function viewOf(hash: string): View {
  if (hash === CREATE_HASH) return { kind: "create" };
  const detail = DETAIL_HASH.exec(hash.toLowerCase());
  return detail === null ? { kind: "list" } : { kind: "detail", agreementId: detail[1]! };
}

export const hashOf = (view: View): string =>
  view.kind === "create" ? CREATE_HASH : view.kind === "detail" ? `#/acuerdo/${view.agreementId}` : "";
