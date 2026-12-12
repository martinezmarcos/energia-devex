import { useEffect, useRef, useState } from "react";

import type { Network } from "./config";
import { walletStore } from "./useWallet";
import { browserWallets, formatAda, type InstalledWallet, shortAddress, type WalletState } from "./wallet";
import { t } from "./i18n";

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
              <p>{t({
                es: `Aprobá la conexión en la ventana de ${state.wallet.name}.`,
                en: `Approve the connection in ${state.wallet.name}'s window.`,
                pt: `Aprove a conexão na janela de ${state.wallet.name}.`,
                fr: `Approuvez la connexion dans la fenêtre de ${state.wallet.name}.`,
                it: `Approva la connessione nella finestra di ${state.wallet.name}.`,
              })}</p>
              <button type="button" className="button" onClick={walletStore.disconnect}>
                {t({
                  es: "Cancelar",
                  en: "Cancel",
                  pt: "Cancelar",
                  fr: "Annuler",
                  it: "Annulla",
                })}
              </button>
            </>
          )}
          {state.kind === "mainnet" && (
            <>
              <p>{t({
                es: `${state.wallet.name} está en mainnet.`,
                en: `${state.wallet.name} is on mainnet.`,
                pt: `${state.wallet.name} está na mainnet.`,
                fr: `${state.wallet.name} est sur le mainnet.`,
                it: `${state.wallet.name} è sulla mainnet.`,
              })}</p>
              <button type="button" className="button" onClick={disconnect}>
                {t({
                  es: "Desconectar",
                  en: "Disconnect",
                  pt: "Desconectar",
                  fr: "Déconnecter",
                  it: "Disconnetti",
                })}
              </button>
            </>
          )}
          {state.kind === "connected" && (
            <>
              <dl className="account">
                <div>
                  <dt>{t({
                    es: `Dirección en ${state.wallet.name}`,
                    en: `Address in ${state.wallet.name}`,
                    pt: `Endereço em ${state.wallet.name}`,
                    fr: `Adresse dans ${state.wallet.name}`,
                    it: `Indirizzo in ${state.wallet.name}`,
                  })}</dt>
                  <dd className="account-address">{state.account.address}</dd>
                </div>
                <div>
                  <dt>{t({
                    es: "Saldo",
                    en: "Balance",
                    pt: "Saldo",
                    fr: "Solde",
                    it: "Saldo",
                  })}</dt>
                  <dd>{formatAda(state.account.lovelace)}</dd>
                </div>
              </dl>
              <div className="wallet-actions">
                <CopyButton text={state.account.address} />
                <button type="button" className="button" onClick={disconnect}>
                  {t({
                    es: "Desconectar",
                    en: "Disconnect",
                    pt: "Desconectar",
                    fr: "Déconnecter",
                    it: "Disconnetti",
                  })}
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
      return <>{t({
        es: "Conectar wallet",
        en: "Connect wallet",
        pt: "Conectar carteira",
        fr: "Connecter",
        it: "Collega wallet",
      })}</>;
    case "connecting":
      return <>{t({
        es: `Esperando a ${state.wallet.name}…`,
        en: `Waiting for ${state.wallet.name}…`,
        pt: `Aguardando ${state.wallet.name}…`,
        fr: `En attente de ${state.wallet.name}…`,
        it: `In attesa di ${state.wallet.name}…`,
      })}</>;
    case "mainnet":
      return <>{t({
        es: "Wallet en mainnet",
        en: "Wallet on mainnet",
        pt: "Carteira na mainnet",
        fr: "Portefeuille sur le mainnet",
        it: "Wallet sulla mainnet",
      })}</>;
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
          <p>{t({
            es: "No hay una wallet de Cardano en este navegador.",
            en: "There is no Cardano wallet in this browser.",
            pt: "Não há uma carteira Cardano neste navegador.",
            fr: "Aucun portefeuille Cardano dans ce navigateur.",
            it: "Non c'è un wallet Cardano in questo browser.",
          })}</p>
          <p>
            {t({
              es: "Instalá",
              en: "Install",
              pt: "Instale",
              fr: "Installez",
              it: "Installa",
            })} <a href="https://eternl.io">Eternl</a> {t({
              es: "o",
              en: "or",
              pt: "ou",
              fr: "ou",
              it: "o",
            })}{" "}
            <a href="https://www.lace.io">Lace</a>,{" "}
            {t({
              es: `ponela en ${network} y recargá esta página.`,
              en: `set it to ${network} and reload this page.`,
              pt: `configure-a em ${network} e recarregue esta página.`,
              fr: `réglez-le sur ${network} et rechargez cette page.`,
              it: `impostalo su ${network} e ricarica questa pagina.`,
            })}
          </p>
        </>
      ) : (
        <>
          <p>{t({
            es: `Elegí tu wallet. Tiene que estar en ${network}.`,
            en: `Choose your wallet. It has to be on ${network}.`,
            pt: `Escolha sua carteira. Ela tem que estar em ${network}.`,
            fr: `Choisissez votre portefeuille. Il doit être sur ${network}.`,
            it: `Scegli il tuo wallet. Deve essere su ${network}.`,
          })}</p>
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
      {copied ? t({
        es: "Dirección copiada",
        en: "Address copied",
        pt: "Endereço copiado",
        fr: "Adresse copiée",
        it: "Indirizzo copiato",
      }) : t({
        es: "Copiar dirección",
        en: "Copy address",
        pt: "Copiar endereço",
        fr: "Copier l'adresse",
        it: "Copia indirizzo",
      })}
    </button>
  );
}
