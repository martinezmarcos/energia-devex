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
  if (address === "") return t("Falta la dirección.", "The address is missing.");
  const prefix = networkId === 1 ? "addr1" : "addr_test1";
  if (!address.startsWith(prefix)) {
    return t(`Tiene que ser una dirección ${prefix}… de esta red.`, `It has to be an ${prefix}… address of this network.`);
  }
  try {
    plutusAddressFromBech32(address);
    return null;
  } catch {
    return t("No es una dirección válida.", "It is not a valid address.");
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
  t(
    "Es la dirección de una Smart Wallet: lo que llegue ahí quedaría inmovilizado. Usá una dirección común.",
    "It is a Smart Wallet's address: whatever reaches it would be stuck. Use an ordinary address.",
  );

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
  if (info === undefined) errors.currency = t("Elegí una moneda que el protocolo acepte.", "Choose a currency the protocol accepts.");

  if (draft.parties.length < MIN_PARTIES || draft.parties.length > MAX_PARTIES) {
    errors.parties = t(
      `Un acuerdo tiene de ${MIN_PARTIES} a ${MAX_PARTIES} tesorerías.`,
      `An agreement has ${MIN_PARTIES} to ${MAX_PARTIES} treasuries.`,
    );
  }

  const amounts: (bigint | null)[] = [];
  const wallets = new Map<string, number>();
  draft.parties.forEach((party, i) => {
    const key = (field: string) => `party.${i}.${field}`;
    const wallet = partyWallets[i]!;
    if (wallet === null) {
      errors[key("wallet")] =
        party.treasury === OTHER_WALLET
          ? t("La policy son 56 caracteres hex y el NFT hasta 64.", "The policy is 56 hex characters and the NFT up to 64.")
          : t("Esa tesorería no está en el despliegue.", "That treasury is not in the deployment.");
    } else {
      const id = wallet.policyId + wallet.nftName;
      const first = wallets.get(id);
      if (first !== undefined) {
        errors[key("wallet")] = t(
          `Es la misma tesorería que la parte ${partyLetter(first)}.`,
          `It is the same treasury as party ${partyLetter(first)}.`,
        );
      } else {
        wallets.set(id, i);
      }
    }

    const amount = info === undefined ? null : parseAmount(party.amount, info.decimals);
    if (party.amount.trim() === "") errors[key("amount")] = t("Falta el monto.", "The amount is missing.");
    else if (info !== undefined && amount === null) {
      errors[key("amount")] =
        info.decimals === 0
          ? t("Escribí un número entero.", "Write a whole number.")
          : t(`Escribí un número, con hasta ${info.decimals} decimales.`, `Write a number, with up to ${info.decimals} decimals.`);
    } else if (amount !== null && amount <= 0n) {
      errors[key("amount")] = t("El monto tiene que ser mayor que cero.", "The amount has to be more than zero.");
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
  if (Number.isNaN(deadline)) errors.deadline = t("Elegí la fecha y la hora del vencimiento.", "Choose the deadline's date and time.");
  else if (deadline < ctx.now + MIN_LEAD_MS) {
    errors.deadline = t(
      "El vencimiento tiene que ser al menos 10 minutos después de ahora.",
      "The deadline has to be at least 10 minutes from now.",
    );
  } else if (deadline > ctx.now + ctx.params.maxDuration) {
    errors.deadline = t(
      `El protocolo permite hasta ${Math.floor(ctx.params.maxDuration / 86_400_000)} días de plazo.`,
      `The protocol allows a term of up to ${Math.floor(ctx.params.maxDuration / 86_400_000)} days.`,
    );
  }

  if (draft.invoice === null) errors.invoice = t("Elegí el PDF de la factura.", "Choose the invoice PDF.");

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
