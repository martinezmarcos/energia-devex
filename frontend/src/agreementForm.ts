import { type CurrencyInfo, parseAmount } from "./amounts";
import type { DemoTreasury } from "./deployment";
import type { HashedInvoice } from "./invoice";
import { partyLetter } from "./protocol/agreements";
import {
  type AgreementTerms,
  type CofiParams,
  currencyUnit,
  MAX_PARTIES,
  MIN_PARTIES,
  protocolFee,
  splitFee,
} from "./protocol/cofi";
import { plutusAddressFromBech32 } from "./protocol/plutus-data";
import { t } from "./i18n";

// The create form, apart from React: what the person typed (strings, as the
// inputs hold them), checked against the protocol's terms read from the chain,
// and turned into the `AgreementTerms` the transaction builder takes. The
// preview is what the screen shows before signing: the fee and what each
// party deposits, computed as the validator computes them.

/** "other" for a wallet typed by hand; otherwise a demo treasury's role. */
export const OTHER_WALLET = "other";

export type PartyDraft = {
  treasury: string;
  /** Used when `treasury` is OTHER_WALLET. */
  policyId: string;
  nftName: string;
  amount: string;
  refundTo: string;
};

export type AgreementDraft = {
  supplier: string;
  /** The currency's Mesh unit: "lovelace" or policy id + asset name. */
  currency: string;
  parties: PartyDraft[];
  /** An `<input type="datetime-local">` value, in the browser's time zone. */
  deadline: string;
  invoice: HashedInvoice | null;
};

export type FormContext = {
  params: CofiParams;
  /** The currencies the protocol accepts, as the app shows them. */
  currencies: CurrencyInfo[];
  treasuries: DemoTreasury[];
  /** POSIX ms. */
  now: number;
  networkId: number;
};

/** What the screen shows before signing. Amounts in the currency's smallest unit. */
export type Preview = {
  info: CurrencyInfo;
  total: bigint;
  fee: bigint;
  feeBps: number;
  feeMin: bigint;
  /** In party order: each party's share and its part of the fee. */
  parties: { amount: bigint; fee: bigint; deposit: bigint }[];
};

/** Field → what is wrong with it. Party fields are `party.<i>.<field>`. */
export type FormErrors = Record<string, string>;

export type FormResult =
  | { ok: true; terms: AgreementTerms; preview: Preview }
  | { ok: false; errors: FormErrors; preview: Preview | null };

/** The deadline must leave the parties time to reserve. */
export const MIN_LEAD_MS = 10 * 60_000;

export const emptyParty = (treasury = OTHER_WALLET): PartyDraft => ({
  treasury,
  policyId: "",
  nftName: "",
  amount: "",
  refundTo: "",
});

const HEX_28 = /^[0-9a-f]{56}$/;
const ASSET_NAME = /^([0-9a-f]{2}){0,32}$/;

/** Why a bech32 address cannot be used here, or null if it can. */
export function addressProblem(text: string, networkId: number): string | null {
  const address = text.trim();
  if (address === "") return t({
    es: "Falta la dirección.",
    en: "The address is missing.",
    pt: "Falta o endereço.",
    fr: "L'adresse est manquante.",
    it: "Manca l'indirizzo.",
  });
  const prefix = networkId === 1 ? "addr1" : "addr_test1";
  if (!address.startsWith(prefix)) {
    return t({
      es: `Tiene que ser una dirección ${prefix}… de esta red.`,
      en: `It has to be an ${prefix}… address of this network.`,
      pt: `Tem que ser um endereço ${prefix}… desta rede.`,
      fr: `Il faut une adresse ${prefix}… de ce réseau.`,
      it: `Deve essere un indirizzo ${prefix}… di questa rete.`,
    });
  }
  try {
    plutusAddressFromBech32(address);
    return null;
  } catch {
    return t({
      es: "No es una dirección válida.",
      en: "It is not a valid address.",
      pt: "Não é um endereço válido.",
      fr: "Ce n'est pas une adresse valide.",
      it: "Non è un indirizzo valido.",
    });
  }
}

/** The wallet a party pays from, as the agreement names it. */
export function partyWallet(
  party: PartyDraft,
  treasuries: DemoTreasury[],
): { policyId: string; nftName: string } | null {
  if (party.treasury !== OTHER_WALLET) {
    const treasury = treasuries.find((t) => t.role === party.treasury);
    return treasury === undefined ? null : { policyId: treasury.policyId, nftName: treasury.nftName };
  }
  const policyId = party.policyId.trim().toLowerCase();
  const nftName = party.nftName.trim().toLowerCase();
  return HEX_28.test(policyId) && ASSET_NAME.test(nftName) ? { policyId, nftName } : null;
}

/** The fee and each party's deposit, or null until every amount is a positive number. */
export function previewFor(amounts: bigint[], info: CurrencyInfo, params: CofiParams): Preview | null {
  const accepted = params.currencies.find((c) => currencyUnit(c.currency) === currencyUnit(info.currency));
  if (accepted === undefined || amounts.length === 0 || amounts.some((a) => a <= 0n)) return null;
  const total = amounts.reduce((sum, a) => sum + a, 0n);
  const fee = protocolFee(total, params.feeBps, accepted.feeMin);
  const fees = splitFee(fee, amounts);
  return {
    info,
    total,
    fee,
    feeBps: params.feeBps,
    feeMin: accepted.feeMin,
    parties: amounts.map((amount, i) => ({ amount, fee: fees[i]!, deposit: amount + fees[i]! })),
  };
}

/**
 * Whether a valid address is a Smart Wallet's (a script address whose hash is
 * one of `walletPolicies`). A payout there carries no wallet NFT, and the
 * wallet can never spend it: the funds would be locked for good.
 */
export function isSmartWalletAddress(address: string, walletPolicies: ReadonlySet<string>): boolean {
  const credential = plutusAddressFromBech32(address.trim()).paymentCredential;
  return credential.type === "script" && walletPolicies.has(credential.hash);
}

const locked = () =>
  t({
    es: "Es la dirección de una Smart Wallet: lo que llegue ahí quedaría inmovilizado. Usá una dirección común.",
    en: "It is a Smart Wallet's address: whatever reaches it would be stuck. Use an ordinary address.",
    pt: "É o endereço de uma Smart Wallet: o que chegar lá ficaria travado. Use um endereço comum.",
    fr: "C'est l'adresse d'une Smart Wallet : ce qui y arrive resterait bloqué. Utilisez une adresse ordinaire.",
    it: "È l'indirizzo di una Smart Wallet: ciò che vi arriva resterebbe bloccato. Usa un indirizzo comune.",
  });

/** Check the draft. Pure. */
export function checkDraft(draft: AgreementDraft, ctx: FormContext): FormResult {
  const errors: FormErrors = {};

  // Every Smart Wallet the form knows of: the parties' and the deployment's.
  const partyWallets = draft.parties.map((party) => partyWallet(party, ctx.treasuries));
  const walletPolicies = new Set([
    ...ctx.treasuries.map((t) => t.policyId),
    ...partyWallets.flatMap((w) => (w === null ? [] : [w.policyId])),
  ]);

  const supplierProblem = addressProblem(draft.supplier, ctx.networkId);
  if (supplierProblem !== null) errors.supplier = supplierProblem;
  else if (isSmartWalletAddress(draft.supplier, walletPolicies)) errors.supplier = locked();

  const info = ctx.currencies.find((c) => currencyUnit(c.currency) === draft.currency);
  if (info === undefined) errors.currency = t({
    es: "Elegí una moneda que el protocolo acepte.",
    en: "Choose a currency the protocol accepts.",
    pt: "Escolha uma moeda que o protocolo aceite.",
    fr: "Choisissez une devise acceptée par le protocole.",
    it: "Scegli una valuta accettata dal protocollo.",
  });

  if (draft.parties.length < MIN_PARTIES || draft.parties.length > MAX_PARTIES) {
    errors.parties = t({
      es: `Un acuerdo tiene de ${MIN_PARTIES} a ${MAX_PARTIES} tesorerías.`,
      en: `An agreement has ${MIN_PARTIES} to ${MAX_PARTIES} treasuries.`,
      pt: `Um acordo tem de ${MIN_PARTIES} a ${MAX_PARTIES} tesourarias.`,
      fr: `Un accord compte de ${MIN_PARTIES} à ${MAX_PARTIES} trésoreries.`,
      it: `Un accordo ha da ${MIN_PARTIES} a ${MAX_PARTIES} tesorerie.`,
    });
  }

  const amounts: (bigint | null)[] = [];
  const wallets = new Map<string, number>();
  draft.parties.forEach((party, i) => {
    const key = (field: string) => `party.${i}.${field}`;
    const wallet = partyWallets[i]!;
    if (wallet === null) {
      errors[key("wallet")] =
        party.treasury === OTHER_WALLET
          ? t({
            es: "La policy son 56 caracteres hex y el NFT hasta 64.",
            en: "The policy is 56 hex characters and the NFT up to 64.",
            pt: "A policy tem 56 caracteres hex e o NFT até 64.",
            fr: "La policy fait 56 caractères hex et le NFT jusqu'à 64.",
            it: "La policy è di 56 caratteri hex e l'NFT fino a 64.",
          })
          : t({
            es: "Esa tesorería no está en el despliegue.",
            en: "That treasury is not in the deployment.",
            pt: "Essa tesouraria não está na implantação.",
            fr: "Cette trésorerie ne figure pas dans le déploiement.",
            it: "Questa tesoreria non è nel deployment.",
          });
    } else {
      const id = wallet.policyId + wallet.nftName;
      const first = wallets.get(id);
      if (first !== undefined) {
        errors[key("wallet")] = t({
          es: `Es la misma tesorería que la parte ${partyLetter(first)}.`,
          en: `It is the same treasury as party ${partyLetter(first)}.`,
          pt: `É a mesma tesouraria da parte ${partyLetter(first)}.`,
          fr: `C'est la même trésorerie que la partie ${partyLetter(first)}.`,
          it: `È la stessa tesoreria della parte ${partyLetter(first)}.`,
        });
      } else {
        wallets.set(id, i);
      }
    }

    const amount = info === undefined ? null : parseAmount(party.amount, info.decimals);
    if (party.amount.trim() === "") errors[key("amount")] = t({
      es: "Falta el monto.",
      en: "The amount is missing.",
      pt: "Falta o valor.",
      fr: "Le montant est manquant.",
      it: "Manca l'importo.",
    });
    else if (info !== undefined && amount === null) {
      errors[key("amount")] =
        info.decimals === 0
          ? t({
            es: "Escribí un número entero.",
            en: "Write a whole number.",
            pt: "Escreva um número inteiro.",
            fr: "Saisissez un nombre entier.",
            it: "Scrivi un numero intero.",
          })
          : t({
            es: `Escribí un número, con hasta ${info.decimals} decimales.`,
            en: `Write a number, with up to ${info.decimals} decimals.`,
            pt: `Escreva um número, com até ${info.decimals} casas decimais.`,
            fr: `Saisissez un nombre, avec jusqu'à ${info.decimals} décimales.`,
            it: `Scrivi un numero, con al massimo ${info.decimals} decimali.`,
          });
    } else if (amount !== null && amount <= 0n) {
      errors[key("amount")] = t({
        es: "El monto tiene que ser mayor que cero.",
        en: "The amount has to be more than zero.",
        pt: "O valor tem que ser maior que zero.",
        fr: "Le montant doit être supérieur à zéro.",
        it: "L'importo deve essere maggiore di zero.",
      });
    }
    amounts.push(amount);

    const refundProblem = addressProblem(party.refundTo, ctx.networkId);
    if (refundProblem !== null) {
      errors[key("refundTo")] = refundProblem;
    } else if (isSmartWalletAddress(party.refundTo, walletPolicies)) {
      errors[key("refundTo")] = locked();
    }
  });

  const deadline = draft.deadline === "" ? NaN : new Date(draft.deadline).getTime();
  if (Number.isNaN(deadline)) errors.deadline = t({
    es: "Elegí la fecha y la hora del vencimiento.",
    en: "Choose the deadline's date and time.",
    pt: "Escolha a data e a hora do vencimento.",
    fr: "Choisissez la date et l'heure d'échéance.",
    it: "Scegli la data e l'ora di scadenza.",
  });
  else if (deadline < ctx.now + MIN_LEAD_MS) {
    errors.deadline = t({
      es: "El vencimiento tiene que ser al menos 10 minutos después de ahora.",
      en: "The deadline has to be at least 10 minutes from now.",
      pt: "O vencimento tem que ser pelo menos 10 minutos depois de agora.",
      fr: "L'échéance doit être au moins 10 minutes après maintenant.",
      it: "La scadenza deve essere almeno 10 minuti da adesso.",
    });
  } else if (deadline > ctx.now + ctx.params.maxDuration) {
    errors.deadline = t({
      es: `El protocolo permite hasta ${Math.floor(ctx.params.maxDuration / 86_400_000)} días de plazo.`,
      en: `The protocol allows a term of up to ${Math.floor(ctx.params.maxDuration / 86_400_000)} days.`,
      pt: `O protocolo permite um prazo de até ${Math.floor(ctx.params.maxDuration / 86_400_000)} dias.`,
      fr: `Le protocole autorise un délai de ${Math.floor(ctx.params.maxDuration / 86_400_000)} jours au plus.`,
      it: `Il protocollo consente una durata massima di ${Math.floor(ctx.params.maxDuration / 86_400_000)} giorni.`,
    });
  }

  if (draft.invoice === null) errors.invoice = t({
    es: "Elegí el PDF de la factura.",
    en: "Choose the invoice PDF.",
    pt: "Escolha o PDF da fatura.",
    fr: "Choisissez le PDF de la facture.",
    it: "Scegli il PDF della fattura.",
  });

  const known = amounts.every((a): a is bigint => a !== null);
  const preview = info !== undefined && known ? previewFor(amounts, info, ctx.params) : null;

  if (Object.keys(errors).length > 0 || info === undefined || !known) {
    return { ok: false, errors, preview };
  }
  return {
    ok: true,
    preview: preview!,
    terms: {
      invoiceHash: draft.invoice!.sha256,
      supplier: draft.supplier.trim(),
      currency: info.currency,
      parties: draft.parties.map((party, i) => ({
        wallet: partyWallet(party, ctx.treasuries)!,
        amount: amounts[i]!,
        refundTo: party.refundTo.trim(),
      })),
      deadline,
    },
  };
}

/** A `datetime-local` value for a time, in the browser's time zone. */
export function toDateTimeLocal(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
