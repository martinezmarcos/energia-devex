import type { DemoTreasury } from "./deployment";
import type { Organization } from "./organizations";
import type { SettingsDeployment } from "./protocol/settings";
import { type SmartWalletDeployment, walletIdentity, walletSettingsRef } from "./protocol/wallets";
import { formatAda } from "./wallet";
import { t } from "./i18n";

// The treasuries a person makes in this browser, so that anyone with a test
// wallet can run a whole agreement: the demo's two treasuries only take their
// members' signatures. Each one is a ContractsLibrary Smart Wallet whose first
// member is the wallet that made it: the only one (1 of 1), unless the person
// named co-signers (./treasuryMembers.ts).
//
// Making one takes two transactions (the wallet's Settings, then the wallet
// itself; ./protocol/wallets.ts), so a record is kept after each one is sent:
// a reload or a closed tab resumes where it stopped. Only public chain data is
// kept, never a key. Who may sign is read from the chain, as for the demo's.

/** One treasury made in this browser, as far as it got. */
export type OwnTreasury = {
  name: string;
  /** Where its shares go back on Refund: the address of the wallet that made it. */
  refundTo: string;
  /** The wallet's Settings instance, sent first. */
  settings: SettingsDeployment;
  settingsTx: string;
  /** The Smart Wallet, once its mint is sent. */
  wallet?: SmartWalletDeployment;
  walletTx?: string;
  /** Milliseconds since the epoch. */
  createdAt: number;
};

/** What a record is keyed by: the seed its Settings spent, unique on chain. */
export const ownTreasuryKey = (t: Pick<OwnTreasury, "settings">): string =>
  `${t.settings.seedUtxo.txHash}#${t.settings.seedUtxo.outputIndex}`;

/** How the screens and the deposit name a treasury made here. */
export const ownTreasuryRole = (t: Pick<OwnTreasury, "settings">): string => `own:${ownTreasuryKey(t)}`;

const HEX_28 = /^[0-9a-f]{56}$/;
const HEX_32 = /^[0-9a-f]{64}$/;
const ASSET_NAME = /^([0-9a-f]{2}){1,32}$/;
const ADDRESS = /^addr(_test)?1[0-9a-z]+$/;
const MAX_NAME = 40;

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : undefined;

function outRef(v: unknown): { txHash: string; outputIndex: number } | undefined {
  const o = obj(v);
  const index = o?.outputIndex;
  return o !== undefined && typeof o.txHash === "string" && HEX_32.test(o.txHash) &&
    typeof index === "number" && Number.isSafeInteger(index) && index >= 0
    ? { txHash: o.txHash, outputIndex: index }
    : undefined;
}

function settingsOf(v: unknown): SettingsDeployment | undefined {
  const o = obj(v);
  const seedUtxo = outRef(o?.seedUtxo);
  const delay = o?.applyDelay;
  if (seedUtxo === undefined || typeof o?.authKeyHash !== "string" || !HEX_28.test(o.authKeyHash)) return undefined;
  if (typeof delay !== "number" || !Number.isSafeInteger(delay) || delay < 0) return undefined;
  return { seedUtxo, authKeyHash: o.authKeyHash, applyDelay: delay };
}

function walletOf(v: unknown): SmartWalletDeployment | undefined {
  const o = obj(v);
  const settings = settingsOf(o?.settings);
  const seedUtxo = outRef(o?.seedUtxo);
  if (settings === undefined || seedUtxo === undefined) return undefined;
  if (typeof o?.adminKeyHash !== "string" || !HEX_28.test(o.adminKeyHash)) return undefined;
  if (typeof o.walletTokenName !== "string" || !ASSET_NAME.test(o.walletTokenName)) return undefined;
  return { settings, seedUtxo, adminKeyHash: o.adminKeyHash, walletTokenName: o.walletTokenName };
}

/** A stored record, or undefined if it is not one. Pure. */
export function readOwnTreasury(v: unknown): OwnTreasury | undefined {
  const o = obj(v);
  const settings = settingsOf(o?.settings);
  if (o === undefined || settings === undefined) return undefined;
  const { name, refundTo, settingsTx, createdAt } = o;
  if (typeof name !== "string" || name.trim() === "" || name.length > MAX_NAME) return undefined;
  if (typeof refundTo !== "string" || !ADDRESS.test(refundTo)) return undefined;
  if (typeof settingsTx !== "string" || !HEX_32.test(settingsTx)) return undefined;
  if (typeof createdAt !== "number" || !Number.isFinite(createdAt)) return undefined;
  const record: OwnTreasury = { name, refundTo, settings, settingsTx, createdAt };
  if (o.wallet !== undefined) {
    const wallet = walletOf(o.wallet);
    if (wallet === undefined || typeof o.walletTx !== "string" || !HEX_32.test(o.walletTx)) return undefined;
    // The wallet is built on this record's Settings, or it is not this treasury.
    if (ownTreasuryKey({ settings: wallet.settings }) !== ownTreasuryKey(record)) return undefined;
    record.wallet = wallet;
    record.walletTx = o.walletTx;
  }
  return record;
}

/** Check a name for a new treasury: null if it is fine, else why not. */
export function treasuryNameProblem(name: string, taken: OwnTreasury[]): string | null {
  const trimmed = name.trim();
  if (trimmed === "") return t({
    es: "Poné un nombre para reconocerla.",
    en: "Give it a name to recognise it by.",
    pt: "Dê um nome para reconhecê-la.",
    fr: "Donnez-lui un nom pour la reconnaître.",
    it: "Dalle un nome per riconoscerla.",
  });
  if (trimmed.length > MAX_NAME) return t({
    es: `Hasta ${MAX_NAME} caracteres.`,
    en: `Up to ${MAX_NAME} characters.`,
    pt: `Até ${MAX_NAME} caracteres.`,
    fr: `${MAX_NAME} caractères au maximum.`,
    it: `Al massimo ${MAX_NAME} caratteri.`,
  });
  if (taken.some((other) => other.name.trim().toLowerCase() === trimmed.toLowerCase())) {
    return t({
      es: "Ya tenés una tesorería con ese nombre.",
      en: "You already have a treasury with that name.",
      pt: "Você já tem uma tesouraria com esse nome.",
      fr: "Vous avez déjà une trésorerie portant ce nom.",
      it: "Hai già una tesoreria con questo nome.",
    });
  }
  return null;
}

const ADA = 1_000_000n;
/** Left in the person's wallet for the network fees and the collateral of the next steps. */
const KEEP_FOR_FEES = 10n * ADA;

/** Why a deposit amount cannot go, or null. */
export function depositProblem(amount: bigint | null, walletLovelace: bigint | null, first: boolean): string | null {
  if (amount === null) return t({
    es: "Escribí un monto en ADA, con hasta 6 decimales.",
    en: "Write an amount in ADA, with up to 6 decimals.",
    pt: "Escreva um valor em ADA, com até 6 casas decimais.",
    fr: "Saisissez un montant en ADA, avec jusqu'à 6 décimales.",
    it: "Scrivi un importo in ADA, con al massimo 6 decimali.",
  });
  if (amount < ADA) {
    return first
      ? t({
        es: "Depositá al menos 1 ADA: sin fondos la tesorería no puede reservar.",
        en: "Deposit at least 1 ADA: without funds the treasury cannot reserve.",
        pt: "Deposite pelo menos 1 ADA: sem fundos a tesouraria não pode reservar.",
        fr: "Déposez au moins 1 ADA : sans fonds, la trésorerie ne peut pas réserver.",
        it: "Deposita almeno 1 ADA: senza fondi la tesoreria non può riservare.",
      })
      : t({
        es: "Depositá al menos 1 ADA.",
        en: "Deposit at least 1 ADA.",
        pt: "Deposite pelo menos 1 ADA.",
        fr: "Déposez au moins 1 ADA.",
        it: "Deposita almeno 1 ADA.",
      });
  }
  if (walletLovelace !== null && amount + KEEP_FOR_FEES > walletLovelace) {
    return t({
      es: `Tu wallet tiene ${formatAda(walletLovelace)}: dejá unos 10 ADA para las comisiones de la red.`,
      en: `Your wallet has ${formatAda(walletLovelace)}: leave about 10 ADA for the network fees.`,
      pt: `Sua carteira tem ${formatAda(walletLovelace)}: deixe uns 10 ADA para as taxas da rede.`,
      fr: `Votre portefeuille contient ${formatAda(walletLovelace)} : laissez environ 10 ADA pour les frais de réseau.`,
      it: `Il tuo wallet ha ${formatAda(walletLovelace)}: lascia circa 10 ADA per le commissioni di rete.`,
    });
  }
  return null;
}

/** A treasury made here, as the agreement screens list the deployment's: only once its wallet exists. */
export function ownTreasuryEntry(t: OwnTreasury, networkId: number): DemoTreasury | undefined {
  if (t.wallet === undefined) return undefined;
  const identity = walletIdentity(t.wallet, networkId);
  return {
    role: ownTreasuryRole(t),
    name: t.name,
    policyId: identity.policyId,
    nftName: identity.nftName,
    refundTo: t.refundTo,
    wallet: t.wallet,
  };
}

/** A treasury made here, as the membership reads take it. */
export function ownOrganization(t: OwnTreasury, networkId: number): Organization | undefined {
  const entry = ownTreasuryEntry(t, networkId);
  if (entry === undefined) return undefined;
  return {
    role: entry.role,
    policyId: entry.policyId,
    nftName: entry.nftName,
    settings: walletSettingsRef(t.settings, networkId),
  };
}

/** Where the records live: localStorage in the app, a plain map in the tests. */
export type KeyValueStorage = Pick<Storage, "getItem" | "setItem">;

/**
 * The records of one network, in this browser. The screens subscribe to it,
 * so a treasury made on one screen shows up on the others at once.
 */
export class OwnTreasuryStore {
  private readonly listeners = new Set<() => void>();
  private cache: OwnTreasury[] | null = null;

  constructor(
    private readonly storage: KeyValueStorage,
    private readonly network: string,
  ) {}

  private get key(): string {
    return `cofi.treasuries.${this.network}`;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** The records, oldest first. A malformed one is skipped, not fatal. */
  getSnapshot = (): OwnTreasury[] => {
    if (this.cache === null) {
      let stored: unknown = [];
      try {
        stored = JSON.parse(this.storage.getItem(this.key) ?? "[]");
      } catch {
        stored = [];
      }
      this.cache = (Array.isArray(stored) ? stored : []).flatMap((v) => readOwnTreasury(v) ?? []);
    }
    return this.cache;
  };

  /**
   * Add a record, or replace the one with the same key. If the browser cannot
   * keep it, this throws: without the record the treasury cannot be found
   * again, so nothing more should go into it. This page still lists it.
   */
  save(record: OwnTreasury): void {
    const others = this.getSnapshot().filter((t) => ownTreasuryKey(t) !== ownTreasuryKey(record));
    this.cache = [...others, record].sort((a, b) => a.createdAt - b.createdAt);
    for (const listener of this.listeners) listener();
    try {
      this.storage.setItem(this.key, JSON.stringify(this.cache));
    } catch (cause) {
      throw new Error(
        t({
          es: "el navegador no pudo guardar la tesorería (sin espacio o en modo privado). No cierres esta página: liberá espacio y continuala desde la lista.",
          en: "the browser could not save the treasury (no space, or private mode). Do not close this page: free some space and continue it from the list.",
          pt: "o navegador não conseguiu salvar a tesouraria (sem espaço ou em modo privado). Não feche esta página: libere espaço e continue pela lista.",
          fr: "le navigateur n'a pas pu enregistrer la trésorerie (plus d'espace, ou mode privé). Ne fermez pas cette page : libérez de l'espace et reprenez-la depuis la liste.",
          it: "il browser non ha potuto salvare la tesoreria (senza spazio o in modalità privata). Non chiudere questa pagina: libera spazio e riprendila dall'elenco.",
        }),
        { cause },
      );
    }
  }
}
