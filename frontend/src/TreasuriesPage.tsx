import { type FormEvent, useState } from "react";

import { parseAmount } from "./amounts";
import type { ChainProvider } from "./chain";
import { describeTxError, explorerTxUrl } from "./cofiChain";
import type { Network } from "./config";
import { Field } from "./Field";
import { freshPayer, PAYER_RESERVE } from "./freshPayer";
import { depositProblem, type OwnTreasury, ownTreasuryKey, treasuryNameProblem } from "./ownTreasuries";
import { partyLetter } from "./protocol/agreements";
import {
  finishTreasury,
  fundTreasury,
  startTreasury,
  type TreasuryContext,
  type TreasuryProgress,
  type TreasuryStep,
} from "./treasuryActions";
import { checkCoSigners } from "./treasuryMembers";
import { CoSignersField, ruleLabel, SignerAddress, TreasuryRuleNote } from "./TreasurySigners";
import { ownTreasuryStore, type OwnTreasuryState, useOwnTreasuries, useOwnTreasuryStates } from "./useOwnTreasuries";
import { formatAda, type WalletState } from "./wallet";
import { t } from "./i18n";
import { ConfirmingHint, SigningHint } from "./WalletHint";

/** What a new treasury gets by default: enough for a few reservations of the demo's size. */
const DEFAULT_FIRST_DEPOSIT = "150";
const FAUCET_URL = "https://docs.cardano.org/cardano-testnets/tools/faucet";

const treasuryErrors = () => ({
  failed: t({
    es: "No se pudo completar el paso",
    en: "The step could not be completed",
    pt: "Não foi possível concluir a etapa",
    fr: "Impossible de terminer l'étape",
    it: "Impossibile completare il passaggio",
  }),
  lowFunds: t({
    es: "Tu wallet no tiene ADA suficiente para este paso: cada uno deja unos ADA en la tesorería, más la comisión de la red.",
    en: "Your wallet does not have enough ADA for this step: each one leaves some ADA in the treasury, plus the network fee.",
    pt: "Sua carteira não tem ADA suficiente para esta etapa: cada uma deixa alguns ADA na tesouraria, mais a taxa da rede.",
    fr: "Votre portefeuille n'a pas assez d'ADA pour cette étape : chacune laisse quelques ADA dans la trésorerie, plus les frais de réseau.",
    it: "Il tuo wallet non ha abbastanza ADA per questo passaggio: ognuno lascia alcuni ADA nella tesoreria, più la commissione di rete.",
  }),
});

/** `rule` describes one with several signers. */
const steps = (rule: string | null): { step: TreasuryStep; title: string }[] => [
  { step: "settings", title: rule === null ? t({
    es: "Reglas de la tesorería (tu wallet, 1 de 1)",
    en: "The treasury's rules (your wallet, 1 of 1)",
    pt: "Regras da tesouraria (sua carteira, 1 de 1)",
    fr: "Règles de la trésorerie (votre portefeuille, 1 sur 1)",
    it: "Regole della tesoreria (il tuo wallet, 1 su 1)",
  }) : `${t({
    es: "Reglas de la tesorería",
    en: "The treasury's rules",
    pt: "Regras da tesouraria",
    fr: "Règles de la trésorerie",
    it: "Regole della tesoreria",
  })} (${rule})` },
  { step: "wallet", title: t({
    es: "La tesorería (una Smart Wallet)",
    en: "The treasury (a Smart Wallet)",
    pt: "A tesouraria (uma Smart Wallet)",
    fr: "La trésorerie (une Smart Wallet)",
    it: "La tesoreria (una Smart Wallet)",
  }) },
  { step: "deposit", title: t({
    es: "Primer depósito",
    en: "First deposit",
    pt: "Primeiro depósito",
    fr: "Premier dépôt",
    it: "Primo deposito",
  }) },
];

const phases = (): Record<TreasuryProgress["phase"], string> => ({
  confirming: t({
    es: "esperando que la red lo confirme…",
    en: "waiting for the network to confirm it…",
    pt: "aguardando a rede confirmar…",
    fr: "en attente de confirmation du réseau…",
    it: "in attesa che la rete confermi…",
  }),
  building: t({
    es: "preparando…",
    en: "preparing…",
    pt: "preparando…",
    fr: "préparation…",
    it: "preparazione…",
  }),
  signing: t({
    es: "firmá en tu wallet…",
    en: "sign in your wallet…",
    pt: "assine na sua carteira…",
    fr: "signez dans votre portefeuille…",
    it: "firma nel tuo wallet…",
  }),
  sending: t({
    es: "enviando…",
    en: "sending…",
    pt: "enviando…",
    fr: "envoi…",
    it: "invio…",
  }),
});

/** What is running: the form making a new treasury, or an action on one row. */
type Running = { mode: "create" } | { mode: "row"; key: string };

/** The treasuries made in this browser: make one, finish one, put funds in one. */
export function TreasuriesPage({
  provider,
  network,
  wallet,
  onBack,
}: {
  provider: ChainProvider;
  network: Network;
  wallet: WalletState;
  onBack: () => void;
}) {
  const records = useOwnTreasuries(network);
  const [version, setVersion] = useState(0);
  const states = useOwnTreasuryStates(provider, network, records, version);
  const connected = wallet.kind === "connected" ? wallet : null;

  const [name, setName] = useState("");
  const [firstDeposit, setFirstDeposit] = useState(DEFAULT_FIRST_DEPOSIT);
  // Co-signers are optional: without them the treasury is the wallet's alone.
  const [several, setSeveral] = useState(false);
  const [rows, setRows] = useState<string[]>([""]);
  const [threshold, setThreshold] = useState(2);
  const [showErrors, setShowErrors] = useState(false);
  const [running, setRunning] = useState<Running | null>(null);
  const [progress, setProgress] = useState<TreasuryProgress | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [done, setDone] = useState<{ message: string; txHash: string } | null>(null);

  const suggestedName = `${t({
    es: "Tesorería",
    en: "Treasury",
    pt: "Tesouraria",
    fr: "Trésorerie",
    it: "Tesoreria",
  })} ${partyLetter(records.length)}`;
  const chosenName = name.trim() === "" ? suggestedName : name;
  const nameProblem = treasuryNameProblem(chosenName, records);
  const amount = parseAmount(firstDeposit, 6);
  const amountProblem = depositProblem(amount, connected?.account.lovelace ?? null, true);

  const ownKeys = connected?.account.keyHashes ?? [];
  const { problems: rowProblems, signers } = checkCoSigners(rows, threshold, ownKeys);

  /** `deposit`: what the steps put in the treasury, so that the wallet is waited for if it seems short of it. */
  const ctx = (deposit = 0n): TreasuryContext | null =>
    connected === null
      ? null
      : { provider, network, wallet: freshPayer(connected.api, provider, { enough: deposit + PAYER_RESERVE }) };

  const go = async (what: Running, run: (onProgress: (p: TreasuryProgress) => void) => Promise<void>) => {
    setProblem(null);
    setDone(null);
    setRunning(what);
    setProgress(null);
    try {
      await run(setProgress);
    } catch (error) {
      setProblem(describeTxError(error, connected?.wallet.name ?? t({
        es: "tu wallet",
        en: "your wallet",
        pt: "sua carteira",
        fr: "votre portefeuille",
        it: "il tuo wallet",
      }), treasuryErrors()));
    } finally {
      setRunning(null);
      setProgress(null);
      setVersion((v) => v + 1);
    }
  };

  const create = (event: FormEvent) => {
    event.preventDefault();
    setShowErrors(true);
    const context = ctx(amount ?? 0n);
    if (context === null || nameProblem !== null || amountProblem !== null || amount === null) return;
    if (several && signers === null) return;
    const store = ownTreasuryStore(network);
    void go({ mode: "create" }, async (onProgress) => {
      const started = await startTreasury(
        context,
        chosenName,
        store,
        onProgress,
        undefined,
        several && signers !== null ? signers : undefined,
      );
      const finished = await finishTreasury(context, started, amount, store, onProgress);
      setName("");
      setSeveral(false);
      setRows([""]);
      setThreshold(2);
      setShowErrors(false);
      setDone({
        message: t({
          es: `Listo: «${finished.name}» ya puede pagar su parte de un acuerdo.`,
          en: `Done: “${finished.name}” can now pay its share of an agreement.`,
          pt: `Pronto: “${finished.name}” já pode pagar sua parte de um acordo.`,
          fr: `C'est fait : « ${finished.name} » peut maintenant payer sa part d'un accord.`,
          it: `Fatto: «${finished.name}» può ora pagare la sua quota di un accordo.`,
        }),
        txHash: finished.walletTx!,
      });
    });
  };

  const resume = (record: OwnTreasury) => {
    const context = ctx();
    if (context === null) return;
    void go({ mode: "row", key: ownTreasuryKey(record) }, async (onProgress) => {
      const finished = await finishTreasury(context, record, 0n, ownTreasuryStore(network), onProgress);
      setDone({
        message: t({
          es: `«${finished.name}» ya tiene su wallet. Depositale fondos para reservar.`,
          en: `“${finished.name}” has its wallet now. Deposit funds into it to reserve.`,
          pt: `“${finished.name}” já tem sua carteira. Deposite fundos nela para reservar.`,
          fr: `« ${finished.name} » a maintenant son portefeuille. Déposez-y des fonds pour réserver.`,
          it: `«${finished.name}» ha ora il suo wallet. Depositaci dei fondi per riservare.`,
        }),
        txHash: finished.walletTx!,
      });
    });
  };

  const deposit = (record: OwnTreasury, lovelace: bigint) => {
    const context = ctx(lovelace);
    if (context === null) return;
    void go({ mode: "row", key: ownTreasuryKey(record) }, async (onProgress) => {
      const txHash = await fundTreasury(context, record, lovelace, onProgress);
      setDone({
        message: t({
          es: `Depositaste ${formatAda(lovelace)} en «${record.name}».`,
          en: `You deposited ${formatAda(lovelace)} into “${record.name}”.`,
          pt: `Você depositou ${formatAda(lovelace)} em “${record.name}”.`,
          fr: `Vous avez déposé ${formatAda(lovelace)} dans « ${record.name} ».`,
          it: `Hai depositato ${formatAda(lovelace)} in «${record.name}».`,
        }),
        txHash,
      });
    });
  };

  const busy = running !== null;
  const creating = running?.mode === "create";
  const rowRunning = (record: OwnTreasury) =>
    running?.mode === "row" && running.key === ownTreasuryKey(record) ? (progress ?? { step: "deposit", phase: "building" }) : null;

  return (
    <section className="panel treasuries" aria-labelledby="treasuries-title">
      <button type="button" className="button" onClick={onBack}>
        ← {t({
          es: "Acuerdos",
          en: "Agreements",
          pt: "Acordos",
          fr: "Accords",
          it: "Accordi",
        })}
      </button>
      <h1 id="treasuries-title">{t({
        es: "Tus tesorerías",
        en: "Your treasuries",
        pt: "Suas tesourarias",
        fr: "Vos trésoreries",
        it: "Le tue tesorerie",
      })}</h1>
      <p className="setup-lead">
        {t({
          es: "Para reservar una parte, tu wallet tiene que ser miembro de la tesorería que paga. Las de la demo son del equipo: acá creás las tuyas y recorrés un acuerdo completo. Cada una es una Smart Wallet de ContractsLibrary con tu wallet como miembro: el único (1 de 1), o junto a otros firmantes. Se crea con dos firmas y un depósito, y queda recordada en este navegador.",
          en: "To reserve a share, your wallet has to be a member of the treasury that pays. The demo's belong to the team: here you create your own and run a whole agreement. Each one is a ContractsLibrary Smart Wallet with your wallet as a member: the only one (1 of 1), or along with other signers. It takes two signatures and a deposit to create, and this browser remembers it.",
          pt: "Para reservar uma parte, sua carteira tem que ser membro da tesouraria que paga. As da demo são da equipe: aqui você cria as suas e percorre um acordo completo. Cada uma é uma Smart Wallet da ContractsLibrary com sua carteira como membro: o único (1 de 1), ou junto com outros signatários. Ela é criada com duas assinaturas e um depósito, e fica lembrada neste navegador.",
          fr: "Pour réserver une part, votre portefeuille doit être membre de la trésorerie qui paie. Celles de la démo appartiennent à l'équipe : ici, vous créez les vôtres et menez un accord complet. Chacune est une Smart Wallet de ContractsLibrary avec votre portefeuille pour membre : le seul (1 sur 1), ou avec d'autres signataires. Sa création demande deux signatures et un dépôt, et ce navigateur s'en souvient.",
          it: "Per riservare una quota, il tuo wallet deve essere membro della tesoreria che paga. Quelle della demo sono del team: qui crei le tue e completi un accordo intero. Ognuna è una Smart Wallet di ContractsLibrary con il tuo wallet come membro: l'unico (1 su 1), o insieme ad altri firmatari. Si crea con due firme e un deposito, e questo browser la ricorda.",
        })}
      </p>

      {connected === null && (
        <p className="notice notice-warn" role="status">
          {t({
            es: "Conectá tu wallet para crear una tesorería o depositar en una.",
            en: "Connect your wallet to create a treasury or deposit into one.",
            pt: "Conecte sua carteira para criar uma tesouraria ou depositar em uma.",
            fr: "Connectez votre portefeuille pour créer une trésorerie ou y déposer des fonds.",
            it: "Collega il tuo wallet per creare una tesoreria o depositare in una.",
          })}
        </p>
      )}

      {done !== null && (
        <p className="notice notice-ok" role="status">
          {done.message}{" "}
          <a href={explorerTxUrl(network, done.txHash)} target="_blank" rel="noreferrer">
            {t({
              es: "Ver la transacción",
              en: "See the transaction",
              pt: "Ver a transação",
              fr: "Voir la transaction",
              it: "Vedi la transazione",
            })}
          </a>
        </p>
      )}
      {problem !== null && (
        <p className="notice notice-error" role="alert">
          {problem}
        </p>
      )}

      <form className="treasury-create" onSubmit={create} noValidate>
        <h2>{t({
          es: "Nueva tesorería",
          en: "New treasury",
          pt: "Nova tesouraria",
          fr: "Nouvelle trésorerie",
          it: "Nuova tesoreria",
        })}</h2>
        <div className="create-row">
          <Field label={t({
            es: "Nombre",
            en: "Name",
            pt: "Nome",
            fr: "Nom",
            it: "Nome",
          })} error={showErrors ? (nameProblem ?? undefined) : undefined}>
            {(id, describedBy) => (
              <input
                id={id}
                aria-describedby={describedBy}
                className="input"
                value={name}
                placeholder={suggestedName}
                maxLength={40}
                disabled={busy}
                onChange={(e) => setName(e.target.value)}
              />
            )}
          </Field>
          <Field
            label={t({
              es: "Primer depósito (ADA)",
              en: "First deposit (ADA)",
              pt: "Primeiro depósito (ADA)",
              fr: "Premier dépôt (ADA)",
              it: "Primo deposito (ADA)",
            })}
            error={showErrors ? (amountProblem ?? undefined) : undefined}
            hint={
              connected === null
                ? t({
                  es: "Sale de tu wallet.",
                  en: "It comes from your wallet.",
                  pt: "Sai da sua carteira.",
                  fr: "Il provient de votre portefeuille.",
                  it: "Esce dal tuo wallet.",
                })
                : t({
                  es: `Sale de tu wallet, que tiene ${formatAda(connected.account.lovelace)}.`,
                  en: `It comes from your wallet, which has ${formatAda(connected.account.lovelace)}.`,
                  pt: `Sai da sua carteira, que tem ${formatAda(connected.account.lovelace)}.`,
                  fr: `Il provient de votre portefeuille, qui contient ${formatAda(connected.account.lovelace)}.`,
                  it: `Esce dal tuo wallet, che ha ${formatAda(connected.account.lovelace)}.`,
                })
            }
          >
            {(id, describedBy) => (
              <input
                id={id}
                aria-describedby={describedBy}
                className="input"
                inputMode="decimal"
                value={firstDeposit}
                disabled={busy}
                onChange={(e) => setFirstDeposit(e.target.value)}
              />
            )}
          </Field>
        </div>
        <label className="several-signers">
          <input
            type="checkbox"
            checked={several}
            disabled={busy}
            onChange={(e) => setSeveral(e.target.checked)}
          />
          {t({
            es: "Varios firmantes",
            en: "Several signers",
            pt: "Vários signatários",
            fr: "Plusieurs signataires",
            it: "Più firmatari",
          })}
        </label>
        {several && (
          <CoSignersField
            rows={rows}
            threshold={threshold}
            // A row being typed is not wrong yet; one filled in is told at once.
            problems={rowProblems.map((p, i) => (showErrors || rows[i]!.trim().length > 20 ? p : null))}
            disabled={busy}
            onRows={(next) => {
              setRows(next);
              setThreshold((m) => Math.min(m, next.length + 1));
            }}
            onThreshold={setThreshold}
          />
        )}
        {creating && progress !== null && <StepList
            progress={progress}
            walletName={connected?.wallet.name ?? ""}
            deposits={amount !== null && amount > 0n}
            rule={signers === null || !several ? null : ruleLabel({ members: ["", ...signers.members], threshold: signers.threshold })}
          />}
        <div className="create-actions">
          <button type="submit" className="button button-primary" disabled={busy || connected === null}>
            {creating ? t({
              es: "Creando…",
              en: "Creating…",
              pt: "Criando…",
              fr: "Création…",
              it: "Creazione…",
            }) : t({
              es: "Crear tesorería",
              en: "Create treasury",
              pt: "Criar tesouraria",
              fr: "Créer la trésorerie",
              it: "Crea tesoreria",
            })}
          </button>
        </div>
        <p className="cell-note">
          {t({
            es: "¿Sin tADA? Pedilos en el",
            en: "No tADA? Ask for some at the",
            pt: "Sem tADA? Peça no",
            fr: "Pas de tADA ? Demandez-en sur le",
            it: "Niente tADA? Chiedili al",
          })}{" "}
          <a href={FAUCET_URL} target="_blank" rel="noreferrer">
            {t({
              es: "faucet de Cardano",
              en: "Cardano faucet",
              pt: "faucet da Cardano",
              fr: "faucet Cardano",
              it: "faucet di Cardano",
            })}
          </a>{" "}
          ({t({
            es: "red",
            en: "network",
            pt: "rede",
            fr: "réseau",
            it: "rete",
          })} {network}).
        </p>
      </form>

      {connected !== null && <SignerAddress address={connected.account.address} />}

      {records.length > 0 && (
        <table className="treasury-table">
          <thead>
            <tr>
              <th scope="col">{t({
                es: "Tesorería",
                en: "Treasury",
                pt: "Tesouraria",
                fr: "Trésorerie",
                it: "Tesoreria",
              })}</th>
              <th scope="col">{t({
                es: "Estado",
                en: "State",
                pt: "Estado",
                fr: "État",
                it: "Stato",
              })}</th>
              <th scope="col">{t({
                es: "Saldo",
                en: "Balance",
                pt: "Saldo",
                fr: "Solde",
                it: "Saldo",
              })}</th>
              <th scope="col">
                <span className="visually-hidden">{t({
                  es: "Acción",
                  en: "Action",
                  pt: "Ação",
                  fr: "Action",
                  it: "Azione",
                })}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {records.map((record) => (
              <TreasuryRow
                key={ownTreasuryKey(record)}
                record={record}
                state={states[ownTreasuryKey(record)] ?? { kind: "loading" }}
                running={rowRunning(record)}
                busy={busy}
                canSign={connected !== null}
                keyHashes={ownKeys}
                walletName={connected?.wallet.name ?? ""}
                walletLovelace={connected?.account.lovelace ?? null}
                onResume={() => resume(record)}
                onDeposit={(lovelace) => deposit(record, lovelace)}
              />
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

function StepList({
  progress,
  rule,
  walletName,
  deposits,
}: {
  progress: TreasuryProgress;
  rule: string | null;
  walletName: string;
  /** Whether a first deposit follows: one signature more. */
  deposits: boolean;
}) {
  const all = steps(rule).filter((s) => deposits || s.step !== "deposit");
  const current = all.findIndex((s) => s.step === progress.step);
  return (
    <ol className="treasury-steps" aria-live="polite">
      {all.map((s, i) => (
        <li key={s.step} className={i < current ? "step-done" : i === current ? "step-current" : ""}>
          {s.title}
          {i < current && " ✓"}
          {i === current && (
            <span className="cell-note">
              {t({
                es: `Firma ${i + 1} de ${all.length}`,
                en: `Signature ${i + 1} of ${all.length}`,
                pt: `Assinatura ${i + 1} de ${all.length}`,
                fr: `Signature ${i + 1} sur ${all.length}`,
                it: `Firma ${i + 1} di ${all.length}`,
              })}
              : {phases()[progress.phase]}
            </span>
          )}
          {i === current && progress.phase === "signing" && <SigningHint walletName={walletName} />}
          {i === current && progress.phase === "confirming" && <ConfirmingHint />}
        </li>
      ))}
    </ol>
  );
}

function stateLabel(state: OwnTreasuryState): string {
  switch (state.kind) {
    case "loading":
      return t({
        es: "Leyendo…",
        en: "Reading…",
        pt: "Lendo…",
        fr: "Lecture…",
        it: "Lettura…",
      });
    case "settings-pending":
      return t({
        es: "Esperando que la red confirme sus reglas",
        en: "Waiting for the network to confirm its rules",
        pt: "Aguardando a rede confirmar suas regras",
        fr: "En attente de la confirmation de ses règles par le réseau",
        it: "In attesa che la rete confermi le sue regole",
      });
    case "needs-wallet":
      return t({
        es: "Falta crear su wallet",
        en: "Its wallet is still to be created",
        pt: "Falta criar sua carteira",
        fr: "Son portefeuille reste à créer",
        it: "Il suo wallet è ancora da creare",
      });
    case "wallet-pending":
      return t({
        es: "Esperando que la red confirme su wallet",
        en: "Waiting for the network to confirm its wallet",
        pt: "Aguardando a rede confirmar sua carteira",
        fr: "En attente de la confirmation de son portefeuille par le réseau",
        it: "In attesa che la rete confermi il suo wallet",
      });
    case "ready":
      return t({
        es: "Lista para reservar",
        en: "Ready to reserve",
        pt: "Pronta para reservar",
        fr: "Prête à réserver",
        it: "Pronta per riservare",
      });
  }
}

function TreasuryRow({
  record,
  state,
  running,
  busy,
  canSign,
  keyHashes,
  walletName,
  walletLovelace,
  onResume,
  onDeposit,
}: {
  record: OwnTreasury;
  state: OwnTreasuryState;
  running: TreasuryProgress | null;
  busy: boolean;
  canSign: boolean;
  /** The connected wallet's, to mark its own among the members. */
  keyHashes: string[];
  walletName: string;
  walletLovelace: bigint | null;
  onResume: () => void;
  onDeposit: (lovelace: bigint) => void;
}) {
  const [amountText, setAmountText] = useState("");
  const [tried, setTried] = useState(false);
  const amount = parseAmount(amountText, 6);
  const problem = depositProblem(amount, walletLovelace, false);
  const id = `deposit-${ownTreasuryKey(record).slice(0, 12)}`;

  return (
    <tr>
      <th scope="row">
        {record.name}
        {(state.kind === "ready" || state.kind === "needs-wallet") && (
          <TreasuryRuleNote rule={state.rule} keyHashes={keyHashes} />
        )}
      </th>
      <td>
        {running !== null ? phases()[running.phase] : stateLabel(state)}
        {running?.phase === "signing" && <SigningHint walletName={walletName} />}
      </td>
      <td>{state.kind === "ready" ? formatAda(state.lovelace) : "—"}</td>
      <td>
        {state.kind === "needs-wallet" && canSign && !keyHashes.includes(record.settings.authKeyHash) ? (
          <span className="cell-note">
            {t({
              es: "Conectá la wallet que la empezó para continuar.",
              en: "Connect the wallet that started it to continue.",
              pt: "Conecte a carteira que a começou para continuar.",
              fr: "Connectez le portefeuille qui l'a commencée pour continuer.",
              it: "Collega il wallet che l'ha iniziata per continuare.",
            })}
          </span>
        ) : state.kind === "needs-wallet" && (
          <button type="button" className="button" disabled={busy || !canSign} onClick={onResume}>
            {t({
              es: "Continuar",
              en: "Continue",
              pt: "Continuar",
              fr: "Continuer",
              it: "Continua",
            })}
          </button>
        )}
        {state.kind === "ready" && (
          <form
            className="treasury-deposit"
            noValidate
            onSubmit={(e) => {
              e.preventDefault();
              setTried(true);
              if (problem === null && amount !== null) {
                onDeposit(amount);
                setAmountText("");
                setTried(false);
              }
            }}
          >
            <label htmlFor={id} className="visually-hidden">
              {t({
                es: `ADA a depositar en ${record.name}`,
                en: `ADA to deposit into ${record.name}`,
                pt: `ADA a depositar em ${record.name}`,
                fr: `ADA à déposer dans ${record.name}`,
                it: `ADA da depositare in ${record.name}`,
              })}
            </label>
            <input
              id={id}
              className="input input-small"
              inputMode="decimal"
              placeholder="ADA"
              value={amountText}
              disabled={busy}
              aria-invalid={tried && problem !== null}
              onChange={(e) => setAmountText(e.target.value)}
            />
            <button type="submit" className="button" disabled={busy || !canSign}>
              {t({
                es: "Depositar",
                en: "Deposit",
                pt: "Depositar",
                fr: "Déposer",
                it: "Deposita",
              })}
            </button>
            {tried && problem !== null && <span className="field-error">{problem}</span>}
          </form>
        )}
      </td>
    </tr>
  );
}
