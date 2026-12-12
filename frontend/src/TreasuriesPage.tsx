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

/** What a new treasury gets by default: enough for a few reservations of the demo's size. */
const DEFAULT_FIRST_DEPOSIT = "150";
const FAUCET_URL = "https://docs.cardano.org/cardano-testnets/tools/faucet";

const TREASURY_ERRORS = {
  failed: "No se pudo completar el paso",
  lowFunds:
    "Tu wallet no tiene ADA suficiente para este paso: cada uno deja unos ADA en la tesorería, más la comisión de la red.",
};

const STEPS: { step: TreasuryStep; title: string }[] = [
  { step: "settings", title: "Reglas de la tesorería (tu wallet, 1 de 1)" },
  { step: "wallet", title: "La tesorería (una Smart Wallet)" },
  { step: "deposit", title: "Primer depósito" },
];

const PHASES: Record<TreasuryProgress["phase"], string> = {
  confirming: "esperando que la red lo confirme…",
  building: "preparando…",
  signing: "firmá en tu wallet…",
  sending: "enviando…",
};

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

  const suggestedName = `Tesorería ${partyLetter(records.length)}`;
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
      setProblem(describeTxError(error, connected?.wallet.name ?? "tu wallet", TREASURY_ERRORS));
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
      setDone({ message: `Listo: «${finished.name}» ya puede pagar su parte de un acuerdo.`, txHash: finished.walletTx! });
    });
  };

  const resume = (record: OwnTreasury) => {
    const context = ctx();
    if (context === null) return;
    void go({ mode: "row", key: ownTreasuryKey(record) }, async (onProgress) => {
      const finished = await finishTreasury(context, record, 0n, ownTreasuryStore(network), onProgress);
      setDone({ message: `«${finished.name}» ya tiene su wallet. Depositale fondos para reservar.`, txHash: finished.walletTx! });
    });
  };

  const deposit = (record: OwnTreasury, lovelace: bigint) => {
    const context = ctx();
    if (context === null) return;
    void go({ mode: "row", key: ownTreasuryKey(record) }, async (onProgress) => {
      const txHash = await fundTreasury(context, record, lovelace, onProgress);
      setDone({ message: `Depositaste ${formatAda(lovelace)} en «${record.name}».`, txHash });
    });
  };

  const busy = running !== null;
  const creating = running?.mode === "create";
  const rowRunning = (record: OwnTreasury) =>
    running?.mode === "row" && running.key === ownTreasuryKey(record) ? (progress ?? { step: "deposit", phase: "building" }) : null;

  return (
    <section className="panel treasuries" aria-labelledby="treasuries-title">
      <button type="button" className="button" onClick={onBack}>
        ← Acuerdos
      </button>
      <h1 id="treasuries-title">Tus tesorerías</h1>
      <p className="setup-lead">
        Para reservar una parte, tu wallet tiene que ser miembro de la tesorería que paga. Las de la demo son del
        equipo: acá creás las tuyas y recorrés un acuerdo completo. Cada una es una Smart Wallet de
        ContractsLibrary con tu wallet como único miembro (1 de 1). Se crea con dos firmas y un depósito, y queda
        recordada en este navegador.
      </p>

      {connected === null && (
        <p className="notice notice-warn" role="status">
          Conectá tu wallet para crear una tesorería o depositar en una.
        </p>
      )}

      {done !== null && (
        <p className="notice notice-ok" role="status">
          {done.message}{" "}
          <a href={explorerTxUrl(network, done.txHash)} target="_blank" rel="noreferrer">
            Ver la transacción
          </a>
        </p>
      )}
      {problem !== null && (
        <p className="notice notice-error" role="alert">
          {problem}
        </p>
      )}

      <form className="treasury-create" onSubmit={create} noValidate>
        <h2>Nueva tesorería</h2>
        <div className="create-row">
          <Field label="Nombre" error={showErrors ? (nameProblem ?? undefined) : undefined}>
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
            label="Primer depósito (ADA)"
            error={showErrors ? (amountProblem ?? undefined) : undefined}
            hint={
              connected === null
                ? "Sale de tu wallet."
                : `Sale de tu wallet, que tiene ${formatAda(connected.account.lovelace)}.`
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
            {creating ? "Creando…" : "Crear tesorería"}
          </button>
        </div>
        <p className="cell-note">
          ¿Sin tADA? Pedilos en el{" "}
          <a href={FAUCET_URL} target="_blank" rel="noreferrer">
            faucet de Cardano
          </a>{" "}
          (red {network}).
        </p>
      </form>

      {records.length > 0 && (
        <table className="treasury-table">
          <thead>
            <tr>
              <th scope="col">Tesorería</th>
              <th scope="col">Estado</th>
              <th scope="col">Saldo</th>
              <th scope="col">
                <span className="visually-hidden">Acción</span>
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
  const current = STEPS.findIndex((s) => s.step === progress.step);
  return (
    <ol className="treasury-steps" aria-live="polite">
      {STEPS.map((s, i) => (
        <li key={s.step} className={i < current ? "step-done" : i === current ? "step-current" : ""}>
          {s.title}
          {i < current && " ✓"}
          {i === current && <span className="cell-note"> {PHASES[progress.phase]}</span>}
        </li>
      ))}
    </ol>
  );
}

function stateLabel(state: OwnTreasuryState): string {
  switch (state.kind) {
    case "loading":
      return "Leyendo…";
    case "settings-pending":
      return "Esperando que la red confirme sus reglas";
    case "needs-wallet":
      return "Falta crear su wallet";
    case "wallet-pending":
      return "Esperando que la red confirme su wallet";
    case "ready":
      return "Lista para reservar";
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
        {running !== null ? `${PHASES[running.phase]}` : stateLabel(state)}
      </td>
      <td>{state.kind === "ready" ? formatAda(state.lovelace) : "—"}</td>
      <td>
        {state.kind === "needs-wallet" && (
          <button type="button" className="button" disabled={busy || !canSign} onClick={onResume}>
            Continuar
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
              ADA a depositar en {record.name}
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
              Depositar
            </button>
            {tried && problem !== null && <span className="field-error">{problem}</span>}
          </form>
        )}
      </td>
    </tr>
  );
}
