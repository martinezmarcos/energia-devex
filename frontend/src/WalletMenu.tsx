import { useEffect, useRef, useState } from "react";

import type { Network } from "./config";
import { walletStore } from "./useWallet";
import { browserWallets, formatAda, type InstalledWallet, shortAddress, type WalletState } from "./wallet";

/** The header's wallet button, and the panel it opens to connect or disconnect. */
export function WalletMenu({ state, network }: { state: WalletState; network: Network }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setOpen(false);
      button.current?.focus();
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const connect = async (wallet: InstalledWallet) => {
    await walletStore.connect(wallet);
    const { kind } = walletStore.getSnapshot();
    if (kind !== "connected" && kind !== "mainnet") return;
    setOpen(false);
    button.current?.focus();
  };

  const disconnect = () => {
    walletStore.disconnect();
    setOpen(false);
    button.current?.focus();
  };

  return (
    <div className="wallet" ref={root}>
      <button
        ref={button}
        type="button"
        className={`wallet-button wallet-button-${state.kind}`}
        aria-expanded={open}
        aria-controls="wallet-menu"
        onClick={() => setOpen((was) => !was)}
      >
        <WalletButtonLabel state={state} />
      </button>
      {open && (
        <div className="wallet-menu" id="wallet-menu">
          {state.kind === "disconnected" && (
            <Chooser error={state.error} network={network} onChoose={connect} />
          )}
          {state.kind === "connecting" && (
            <>
              <p>Aprobá la conexión en la ventana de {state.wallet.name}.</p>
              <button type="button" className="button" onClick={walletStore.disconnect}>
                Cancelar
              </button>
            </>
          )}
          {state.kind === "mainnet" && (
            <>
              <p>{state.wallet.name} está en mainnet.</p>
              <button type="button" className="button" onClick={disconnect}>
                Desconectar
              </button>
            </>
          )}
          {state.kind === "connected" && (
            <>
              <dl className="account">
                <div>
                  <dt>Dirección en {state.wallet.name}</dt>
                  <dd className="account-address">{state.account.address}</dd>
                </div>
                <div>
                  <dt>Saldo</dt>
                  <dd>{formatAda(state.account.lovelace)}</dd>
                </div>
              </dl>
              <div className="wallet-actions">
                <CopyButton text={state.account.address} />
                <button type="button" className="button" onClick={disconnect}>
                  Desconectar
                </button>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}

function WalletButtonLabel({ state }: { state: WalletState }) {
  switch (state.kind) {
    case "disconnected":
      return <>Conectar wallet</>;
    case "connecting":
      return <>Esperando a {state.wallet.name}…</>;
    case "mainnet":
      return <>Wallet en mainnet</>;
    case "connected":
      return (
        <>
          <img src={state.wallet.icon} alt={state.wallet.name} />
          <span className="wallet-address">{shortAddress(state.account.address)}</span>
          <strong>{formatAda(state.account.lovelace)}</strong>
        </>
      );
  }
}

/** The wallets installed in this browser, or where to get one. */
function Chooser({
  error,
  network,
  onChoose,
}: {
  error: string | undefined;
  network: Network;
  onChoose: (wallet: InstalledWallet) => void;
}) {
  const [wallets, setWallets] = useState<InstalledWallet[]>(browserWallets.installed);
  // An extension may still be adding itself to the page.
  useEffect(() => {
    const timer = setInterval(() => setWallets(browserWallets.installed()), 500);
    return () => clearInterval(timer);
  }, []);

  return (
    <>
      {error !== undefined && (
        <p className="notice notice-error" role="alert">
          {error}
        </p>
      )}
      {wallets.length === 0 ? (
        <>
          <p>No hay una wallet de Cardano en este navegador.</p>
          <p>
            Instalá <a href="https://eternl.io">Eternl</a> o <a href="https://www.lace.io">Lace</a>, ponela
            en {network} y recargá esta página.
          </p>
        </>
      ) : (
        <>
          <p>Elegí tu wallet. Tiene que estar en {network}.</p>
          <ul className="wallet-list">
            {wallets.map((wallet) => (
              <li key={wallet.id}>
                <button type="button" onClick={() => onChoose(wallet)}>
                  <img src={wallet.icon} alt="" />
                  {wallet.name}
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
    </>
  );
}

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2_000);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <button
      type="button"
      className="button"
      aria-live="polite"
      onClick={() =>
        navigator.clipboard.writeText(text).then(
          () => setCopied(true),
          () => {},
        )
      }
    >
      {copied ? "Dirección copiada" : "Copiar dirección"}
    </button>
  );
}
