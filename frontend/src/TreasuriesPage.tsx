import { type FormEvent, useState } from "react";

import { parseAmount } from "./amounts";
import type { ChainProvider } from "./chain";
import { describeTxError, explorerTxUrl } from "./cofiChain";
import type { Network } from "./config";
import { Field } from "./Field";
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
import { ownTreasuryStore, type OwnTreasuryState, useOwnTreasuries, useOwnTreasuryStates } from "./useOwnTreasuries";
import { formatAda, type WalletState } from "./wallet";
import { t } from "./i18n";

/** What a new treasury gets by default: enough for a few reservations of the demo's size. */
const DEFAULT_FIRST_DEPOSIT = "150";
const FAUCET_URL = "https://docs.cardano.org/cardano-testnets/tools/faucet";

const treasuryErrors = () => ({
  failed: t("No se pudo completar el paso", "The step could not be completed"),
  lowFunds: t(
    "Tu wallet no tiene ADA suficiente para este paso: cada uno deja unos ADA en la tesorería, más la comisión de la red.",
    "Your wallet does not have enough ADA for this step: each one leaves some ADA in the treasury, plus the network fee.",
  ),
});

const steps = (): { step: TreasuryStep; title: string }[] => [
  { step: "settings", title: t("Reglas de la tesorería (tu wallet, 1 de 1)", "The treasury's rules (your wallet, 1 of 1)") },
  { step: "wallet", title: t("La tesorería (una Smart Wallet)", "The treasury (a Smart Wallet)") },
  { step: "deposit", title: t("Primer depósito", "First deposit") },
];

const phases = (): Record<TreasuryProgress["phase"], string> => ({
  confirming: t("esperando que la red lo confirme…", "waiting for the network to confirm it…"),
  building: t("preparando…", "preparing…"),
  signing: t("firmá en tu wallet…", "sign in your wallet…"),
  sending: t("enviando…", "sending…"),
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
  const [showErrors, setShowErrors] = useState(false);
  const [running, setRunning] = useState<Running | null>(null);
  const [progress, setProgress] = useState<TreasuryProgress | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [done, setDone] = useState<{ message: string; txHash: string } | null>(null);

  const suggestedName = `${t("Tesorería", "Treasury")} ${partyLetter(records.length)}`;
  const chosenName = name.trim() === "" ? suggestedName : name;
  const nameProblem = treasuryNameProblem(chosenName, records);
  const amount = parseAmount(firstDeposit, 6);
  const amountProblem = depositProblem(amount, connected?.account.lovelace ?? null, true);

  const ctx = (): TreasuryContext | null =>
    connected === null ? null : { provider, network, wallet: connected.api };

  const go = async (what: Running, run: (onProgress: (p: TreasuryProgress) => void) => Promise<void>) => {
    setProblem(null);
    setDone(null);
    setRunning(what);
    setProgress(null);
    try {
      await run(setProgress);
    } catch (error) {
      setProblem(describeTxError(error, connected?.wallet.name ?? t("tu wallet", "your wallet"), treasuryErrors()));
    } finally {
      setRunning(null);
      setProgress(null);
      setVersion((v) => v + 1);
    }
  };

  const create = (event: FormEvent) => {
    event.preventDefault();
    setShowErrors(true);
    const context = ctx();
    if (context === null || nameProblem !== null || amountProblem !== null || amount === null) return;
    const store = ownTreasuryStore(network);
    void go({ mode: "create" }, async (onProgress) => {
      const started = await startTreasury(context, chosenName, store, onProgress);
      const finished = await finishTreasury(context, started, amount, store, onProgress);
      setName("");
      setShowErrors(false);
      setDone({
        message: t(
          `Listo: «${finished.name}» ya puede pagar su parte de un acuerdo.`,
          `Done: “${finished.name}” can now pay its share of an agreement.`,
        ),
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
        message: t(
          `«${finished.name}» ya tiene su wallet. Depositale fondos para reservar.`,
          `“${finished.name}” has its wallet now. Deposit funds into it to reserve.`,
        ),
        txHash: finished.walletTx!,
      });
    });
  };

  const deposit = (record: OwnTreasury, lovelace: bigint) => {
    const context = ctx();
    if (context === null) return;
    void go({ mode: "row", key: ownTreasuryKey(record) }, async (onProgress) => {
      const txHash = await fundTreasury(context, record, lovelace, onProgress);
      setDone({
        message: t(`Depositaste ${formatAda(lovelace)} en «${record.name}».`, `You deposited ${formatAda(lovelace)} into “${record.name}”.`),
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
        ← {t("Acuerdos", "Agreements")}
      </button>
      <h1 id="treasuries-title">{t("Tus tesorerías", "Your treasuries")}</h1>
      <p className="setup-lead">
        {t(
          "Para reservar una parte, tu wallet tiene que ser miembro de la tesorería que paga. Las de la demo son del equipo: acá creás las tuyas y recorrés un acuerdo completo. Cada una es una Smart Wallet de ContractsLibrary con tu wallet como único miembro (1 de 1). Se crea con dos firmas y un depósito, y queda recordada en este navegador.",
          "To reserve a share, your wallet has to be a member of the treasury that pays. The demo's belong to the team: here you create your own and run a whole agreement. Each one is a ContractsLibrary Smart Wallet with your wallet as its only member (1 of 1). It takes two signatures and a deposit to create, and this browser remembers it.",
        )}
      </p>

      {connected === null && (
        <p className="notice notice-warn" role="status">
          {t("Conectá tu wallet para crear una tesorería o depositar en una.", "Connect your wallet to create a treasury or deposit into one.")}
        </p>
      )}

      {done !== null && (
        <p className="notice notice-ok" role="status">
          {done.message}{" "}
          <a href={explorerTxUrl(network, done.txHash)} target="_blank" rel="noreferrer">
            {t("Ver la transacción", "See the transaction")}
          </a>
        </p>
      )}
      {problem !== null && (
        <p className="notice notice-error" role="alert">
          {problem}
        </p>
      )}

      <form className="treasury-create" onSubmit={create} noValidate>
        <h2>{t("Nueva tesorería", "New treasury")}</h2>
        <div className="create-row">
          <Field label={t("Nombre", "Name")} error={showErrors ? (nameProblem ?? undefined) : undefined}>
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
            label={t("Primer depósito (ADA)", "First deposit (ADA)")}
            error={showErrors ? (amountProblem ?? undefined) : undefined}
            hint={
              connected === null
                ? t("Sale de tu wallet.", "It comes from your wallet.")
                : t(
                    `Sale de tu wallet, que tiene ${formatAda(connected.account.lovelace)}.`,
                    `It comes from your wallet, which has ${formatAda(connected.account.lovelace)}.`,
                  )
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
        {creating && progress !== null && <StepList progress={progress} />}
        <div className="create-actions">
          <button type="submit" className="button button-primary" disabled={busy || connected === null}>
            {creating ? t("Creando…", "Creating…") : t("Crear tesorería", "Create treasury")}
          </button>
        </div>
        <p className="cell-note">
          {t("¿Sin tADA? Pedilos en el", "No tADA? Ask for some at the")}{" "}
          <a href={FAUCET_URL} target="_blank" rel="noreferrer">
            {t("faucet de Cardano", "Cardano faucet")}
          </a>{" "}
          ({t("red", "network")} {network}).
        </p>
      </form>

      {records.length > 0 && (
        <table className="treasury-table">
          <thead>
            <tr>
              <th scope="col">{t("Tesorería", "Treasury")}</th>
              <th scope="col">{t("Estado", "State")}</th>
              <th scope="col">{t("Saldo", "Balance")}</th>
              <th scope="col">
                <span className="visually-hidden">{t("Acción", "Action")}</span>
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

function StepList({ progress }: { progress: TreasuryProgress }) {
  const all = steps();
  const current = all.findIndex((s) => s.step === progress.step);
  return (
    <ol className="treasury-steps" aria-live="polite">
      {all.map((s, i) => (
        <li key={s.step} className={i < current ? "step-done" : i === current ? "step-current" : ""}>
          {s.title}
          {i < current && " ✓"}
          {i === current && <span className="cell-note"> {phases()[progress.phase]}</span>}
        </li>
      ))}
    </ol>
  );
}

function stateLabel(state: OwnTreasuryState): string {
  switch (state.kind) {
    case "loading":
      return t("Leyendo…", "Reading…");
    case "settings-pending":
      return t("Esperando que la red confirme sus reglas", "Waiting for the network to confirm its rules");
    case "needs-wallet":
      return t("Falta crear su wallet", "Its wallet is still to be created");
    case "wallet-pending":
      return t("Esperando que la red confirme su wallet", "Waiting for the network to confirm its wallet");
    case "ready":
      return t("Lista para reservar", "Ready to reserve");
  }
}

function TreasuryRow({
  record,
  state,
  running,
  busy,
  canSign,
  walletLovelace,
  onResume,
  onDeposit,
}: {
  record: OwnTreasury;
  state: OwnTreasuryState;
  running: TreasuryProgress | null;
  busy: boolean;
  canSign: boolean;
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
      <th scope="row">{record.name}</th>
      <td>
        {running !== null ? phases()[running.phase] : stateLabel(state)}
      </td>
      <td>{state.kind === "ready" ? formatAda(state.lovelace) : "—"}</td>
      <td>
        {state.kind === "needs-wallet" && (
          <button type="button" className="button" disabled={busy || !canSign} onClick={onResume}>
            {t("Continuar", "Continue")}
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
              {t(`ADA a depositar en ${record.name}`, `ADA to deposit into ${record.name}`)}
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
              {t("Depositar", "Deposit")}
            </button>
            {tried && problem !== null && <span className="field-error">{problem}</span>}
          </form>
        )}
      </td>
    </tr>
  );
}
