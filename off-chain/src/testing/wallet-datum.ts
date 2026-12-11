// Wallet datums for tests (SCRUM-48).
/** Delegate data, as CBOR, that a JS Map or number would mangle. Valid Plutus data. */
export const ODD_DELEGATE_DATA = {
  "a map with a repeated key": "a241ab0141ab02",
  "constructor 2^60": "d866821b100000000000000080",
  "constructor 2^53 + 1": "d866821b002000000000000180",
};

/** A WalletDatum (CBOR) whose one spender delegate holds `dataCbor`. */
export function walletDatumWith(dataCbor: string, spender = true): string {
  const delegate = "a1581c" + "d1".repeat(28) + dataCbor;
  return "d87982" + (spender ? delegate + "a0" : "a0" + delegate);
}
