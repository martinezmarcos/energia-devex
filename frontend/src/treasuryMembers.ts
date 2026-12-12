import { Address } from "@meshsdk/core-cst";

import { t } from "./i18n";

// Who signs for a new treasury besides the wallet that makes it. The person
// gives each co-signer's address; the treasury's rule holds the payment key
// behind it, which is the key a wallet signs with and reports to the app
// (./wallet.ts `readAccount`). Pure.

/**
 * Most members of a treasury made in the app. A deposit that everyone signs
 * has to fit in one transaction (16,384 bytes): with ten signatures, five
 * parties and no reference script for cofi it takes about 15,100
 * (treasuryMembers.test.ts). Each member also locks about 0.26 ADA more with
 * the rule.
 */
export const MAX_MEMBERS = 10;

/** The signers of a new treasury, besides its maker: their keys, and how many signatures it needs in all. */
export type CoSigners = { members: string[]; threshold: number };

type MemberKey = { ok: true; keyHash: string } | { ok: false; reason: "invalid" | "mainnet" | "script" | "stake" };

/** The payment key behind a test network address. */
export function memberKeyOf(text: string): MemberKey {
  const address = text.trim();
  if (/^stake(_test)?1/.test(address)) return { ok: false, reason: "stake" };
  let parsed: Address;
  try {
    parsed = Address.fromBech32(address as Parameters<typeof Address.fromBech32>[0]);
  } catch {
    return { ok: false, reason: "invalid" };
  }
  if (!/^addr(_test)?1/.test(address)) return { ok: false, reason: "invalid" };
  if (parsed.getNetworkId() !== 0) return { ok: false, reason: "mainnet" };
  const { paymentPart } = parsed.getProps();
  if (paymentPart === undefined) return { ok: false, reason: "invalid" };
  // CredentialType: 0 is a key, 1 a script.
  return Number(paymentPart.type) === 0 ? { ok: true, keyHash: paymentPart.hash } : { ok: false, reason: "script" };
}

const problemText = (reason: "empty" | "repeated" | "own" | Extract<MemberKey, { ok: false }>["reason"]): string => {
  switch (reason) {
    case "empty":
      return t({
        es: "Pegá la dirección de este firmante, o quitá la fila.",
        en: "Paste this signer's address, or remove the row.",
        pt: "Cole o endereço deste signatário ou remova a linha.",
        fr: "Collez l'adresse de ce signataire, ou retirez la ligne.",
        it: "Incolla l'indirizzo di questo firmatario, o togli la riga.",
      });
    case "invalid":
      return t({
        es: "No es una dirección válida. Copiala entera: empieza con addr_test1.",
        en: "It is not a valid address. Copy all of it: it starts with addr_test1.",
        pt: "Não é um endereço válido. Copie-o inteiro: começa com addr_test1.",
        fr: "Ce n'est pas une adresse valide. Copiez-la en entier : elle commence par addr_test1.",
        it: "Non è un indirizzo valido. Copialo per intero: inizia con addr_test1.",
      });
    case "mainnet":
      return t({
        es: "Es una dirección de mainnet. Esta app trabaja en redes de prueba: pedí una que empiece con addr_test1.",
        en: "It is a mainnet address. This app works on test networks: ask for one that starts with addr_test1.",
        pt: "É um endereço da mainnet. Este app funciona em redes de teste: peça um que comece com addr_test1.",
        fr: "C'est une adresse du mainnet. Cette application fonctionne sur des réseaux de test : demandez-en une qui commence par addr_test1.",
        it: "È un indirizzo della mainnet. Questa app funziona su reti di test: chiedine uno che inizi con addr_test1.",
      });
    case "script":
      return t({
        es: "Es la dirección de un contrato, que no puede firmar. Pedí la de la wallet de la persona.",
        en: "It is a contract's address, which cannot sign. Ask for the one of the person's wallet.",
        pt: "É o endereço de um contrato, que não pode assinar. Peça o da carteira da pessoa.",
        fr: "C'est l'adresse d'un contrat, qui ne peut pas signer. Demandez celle du portefeuille de la personne.",
        it: "È l'indirizzo di un contratto, che non può firmare. Chiedi quello del wallet della persona.",
      });
    case "stake":
      return t({
        es: "Es una dirección de staking. Pedí la de pago, que empieza con addr_test1.",
        en: "It is a stake address. Ask for the payment one, which starts with addr_test1.",
        pt: "É um endereço de staking. Peça o de pagamento, que começa com addr_test1.",
        fr: "C'est une adresse de staking. Demandez celle de paiement, qui commence par addr_test1.",
        it: "È un indirizzo di staking. Chiedi quello di pagamento, che inizia con addr_test1.",
      });
    case "repeated":
      return t({
        es: "Este firmante ya está en la lista.",
        en: "This signer is already in the list.",
        pt: "Este signatário já está na lista.",
        fr: "Ce signataire est déjà dans la liste.",
        it: "Questo firmatario è già nell'elenco.",
      });
    case "own":
      return t({
        es: "Es una dirección de tu propia wallet: vos ya sos miembro.",
        en: "It is an address of your own wallet: you are already a member.",
        pt: "É um endereço da sua própria carteira: você já é membro.",
        fr: "C'est une adresse de votre propre portefeuille : vous êtes déjà membre.",
        it: "È un indirizzo del tuo stesso wallet: sei già membro.",
      });
  }
};

/**
 * Check the co-signers typed in the form: one problem per row (null when it is
 * fine), and the signers once every row is. `ownKeys` are the keys of the
 * wallet that makes the treasury, which is always a member.
 */
export function checkCoSigners(
  rows: string[],
  threshold: number,
  ownKeys: string[],
): { problems: (string | null)[]; signers: CoSigners | null } {
  const members: string[] = [];
  const problems = rows.map((row) => {
    if (row.trim() === "") return problemText("empty");
    const key = memberKeyOf(row);
    if (!key.ok) return problemText(key.reason);
    if (ownKeys.includes(key.keyHash)) return problemText("own");
    if (members.includes(key.keyHash)) return problemText("repeated");
    members.push(key.keyHash);
    return null;
  });
  const total = rows.length + 1;
  const fits = total <= MAX_MEMBERS && Number.isInteger(threshold) && threshold >= 1 && threshold <= total;
  return { problems, signers: fits && problems.every((p) => p === null) ? { members, threshold } : null };
}
