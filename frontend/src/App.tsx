import { type ReactNode, useCallback, useEffect, useState } from "react";
import deployment, { path as deploymentPath } from "virtual:cofi-deployment";

import {
  createProvider,
  describeChainError,
  fetchChainTip,
  type ChainProvider,
  type ChainTip,
  REFRESH_MS,
} from "./chain";
import {
  type ConfigProblem,
  NETWORK_MAGIC,
  type Network,
  providerLabel,
  type ProviderSettings,
  readConfig,
} from "./config";
import { AgreementsPage } from "./AgreementsPage";
import { checkedFetcher } from "./cofiChain";
import { type CofiDeployment, readCofiDeployment } from "./deployment";
import { type Organization, readOrganizations } from "./organizations";
import { appBlueprint } from "./protocol/app-blueprint";
import { cofiScript, type CofiScript } from "./protocol/agreements";
import { GrainField } from "./GrainField";
import { BrandMark } from "./PartsRing";
import { RolePanel } from "./RolePanel";
import { hashOf } from "./routes";
import { useWallet } from "./useWallet";
import type { InstalledWallet } from "./wallet";
import { WalletMenu } from "./WalletMenu";

const config = readConfig(import.meta.env);
const provider = config.ok ? createProvider(config.config.provider) : null;
const fetcher = config.ok && provider !== null ? checkedFetcher(provider, config.config.provider.kind) : null;

/** The cofi contract of the deployment, once there is one and the blueprint is built. */
const cofi: { deployment: CofiDeployment; script: CofiScript } | { problem: string | null } = (() => {
  try {
    const found = readCofiDeployment(deployment);
    if (found === null) return { problem: null };
    // Every network the app runs on is a test network (network id 0).
    return { deployment: found, script: cofiScript(found.settings, 0, appBlueprint) };
  } catch (error) {
    const message = (error as Error).message;
    return {
      problem: message.startsWith("There is no blueprint")
        ? "Falta el blueprint de los contratos: corré just build en la raíz (escribe blueprint/plutus.json) y reiniciá la app."
        : message,
    };
  }
})();

const organizations: { list: Organization[]; error?: string } = (() => {
  try {
    return { list: readOrganizations(deployment) };
  } catch (error) {
    return { list: [], error: (error as Error).message };
  }
})();

const formatInt = new Intl.NumberFormat("es-AR");

export function App() {
  const network = config.ok ? config.config.network : config.network;
  const wallet = useWallet();
  const rolePanel =
    config.ok && provider !== null && wallet.kind === "connected" ? (
      <RolePanel
        state={wallet}
        network={network}
        provider={provider}
        settings={config.config.provider}
        organizations={organizations.list}
      />
    ) : null;
  const listsAgreements = "script" in cofi && fetcher !== null;
  const section = useSection();
  return (
    <>
      <Backdrop />
      <header className="masthead">
        <div className="masthead-inner">
          <a className="brand" href="#" aria-label="cofi, inicio" title="Cofinanciamiento de facturas entre instituciones">
            <BrandMark />
            <span className="brand-name">cofi</span>
          </a>
          <nav className="masthead-nav" aria-label="Secciones">
            <a href="#" aria-current={section === "agreements" ? "page" : undefined}>
              Acuerdos
            </a>
            <a href={hashOf({ kind: "treasuries" })} aria-current={section === "treasuries" ? "page" : undefined}>
              Tesorerías
            </a>
            <a href="#como-funciona">Cómo funciona</a>
          </nav>
          <div className="masthead-end">
            <NetworkBadge network={network} />
            <WalletMenu state={wallet} network={network} />
          </div>
        </div>
      </header>
      <div className="shell">

        <main className="content">
          {wallet.kind === "mainnet" && <MainnetNotice wallet={wallet.wallet} network={network} />}
          {config.ok && provider !== null ? (
            <>
              {!listsAgreements && rolePanel}
              {"script" in cofi && fetcher !== null && (
                <AgreementsPage
                deployment={cofi.deployment}
                script={cofi.script}
                fetcher={fetcher}
                provider={provider}
                settings={config.config.provider}
                providerName={providerLabel(config.config.provider.kind)}
                network={network}
                wallet={wallet}
                organizations={organizations.list}
                aside={rolePanel}
              />
              )}
            </>
          ) : (
            !config.ok && <MissingConfig provider={config.provider} problems={config.problems} />
          )}
          <DeploymentProblems />
        </main>

        <footer className="footer">
          {config.ok && provider !== null && (
            <ChainStatus provider={provider} network={network} settings={config.config.provider} />
          )}
          <div className="footer-main">
            <div className="footer-brand">
              <BrandMark />
              <p>
                Cofinanciamiento de facturas entre instituciones, en Cardano. Corre solo en redes de prueba: los
                montos son tADA y tUSD, sin valor.
              </p>
            </div>
            <nav className="footer-links" aria-label="Más sobre cofi">
              <div>
                <h2>Protocolo</h2>
                <a href={`${REPO}/blob/main/spec/cofi.md`}>Especificación</a>
                <a href={REPO}>Código fuente</a>
                {"script" in cofi && (
                  <a href={`https://${network}.cardanoscan.io/address/${cofi.script.address}`}>Contrato en el explorador</a>
                )}
              </div>
              <div>
                <h2>Para probarlo</h2>
                <a href="https://docs.cardano.org/cardano-testnets/tools/faucet">Faucet de tADA</a>
                <a href={`${REPO}#run-the-web-app`}>Conectar una wallet</a>
              </div>
            </nav>
          </div>
          <p className="footer-fine">
            {deployment === null ? (
              <>Sin despliegue en esta red todavía.</>
            ) : (
              <>
                Contratos leídos de <code>{deploymentPath}</code>.
              </>
            )}{" "}
            Validador sin auditar, ContractsLibrary v0.2.0 (beta).
          </p>
        </footer>
      </div>
    </>
  );
}

const REPO = "https://github.com/martinezmarcos/energia-devex";

/**
 * The light behind the page: two soft glows, the sun of the mark and the sage
 * of the parties, drifting slowly. CSS alone; decorative.
 */
function Backdrop() {
  // The live gradient; the two CSS glows only where WebGL2 is missing.
  const [glows, setGlows] = useState(false);
  const fallBack = useCallback(() => setGlows(true), []);
  return (
    <div className="backdrop" aria-hidden="true">
      {glows ? (
        <>
          <span className="glow glow-sun" />
          <span className="glow glow-sage" />
        </>
      ) : (
        <GrainField onUnavailable={fallBack} />
      )}
    </div>
  );
}

/** Which part of the app the URL is on, for the navigation's current link. */
function useSection(): "agreements" | "treasuries" {
  const read = (): "agreements" | "treasuries" => (window.location.hash.startsWith("#/tesorerias") ? "treasuries" : "agreements");
  const [section, setSection] = useState<"agreements" | "treasuries">(read);
  useEffect(() => {
    const onHash = () => setSection(read());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);
  return section;
}

function NetworkBadge({ network }: { network: Network }) {
  return (
    <p className="network-badge" title={`Red de prueba de Cardano: ${network}. Los montos no tienen valor.`}>
      <span className="network-dot" aria-hidden="true" />
      {network}
      <span className="visually-hidden"> (red de prueba)</span>
    </p>
  );
}

function MainnetNotice({ wallet, network }: { wallet: InstalledWallet; network: Network }) {
  return (
    <section className="panel setup" aria-labelledby="mainnet-title" role="alert">
      <h1 id="mainnet-title">Tu wallet está en mainnet</h1>
      <p className="setup-lead">
        cofi solo corre en redes de prueba, así que no la usa. Cambiá {wallet.name} a {network}: la app lo
        detecta sola.
      </p>
    </section>
  );
}

type TipState =
  | { kind: "loading" }
  | { kind: "ok"; tip: ChainTip; readAt: number }
  | { kind: "error"; message: string; last?: ChainTip };

function useChainTip(provider: ChainProvider, settings: ProviderSettings): TipState {
  const [state, setState] = useState<TipState>({ kind: "loading" });
  useEffect(() => {
    let active = true;
    const read = async () => {
      try {
        const tip = await fetchChainTip(provider, settings.kind);
        if (active) setState({ kind: "ok", tip, readAt: Date.now() });
      } catch (error) {
        if (!active) return;
        const message = describeChainError(error, providerLabel(settings.kind));
        setState((previous) => ({
          kind: "error",
          message,
          last: previous.kind === "ok" ? previous.tip : previous.kind === "error" ? previous.last : undefined,
        }));
      }
    };
    void read();
    const timer = setInterval(read, REFRESH_MS);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [provider, settings]);
  return state;
}

/** Seconds since `time`, refreshed every few seconds. */
function useAge(time: number | undefined): number | undefined {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 5_000);
    return () => clearInterval(timer);
  }, []);
  return time === undefined ? undefined : Math.max(0, Math.round((now - time) / 1000));
}

function ChainStatus({
  provider,
  network,
  settings,
}: {
  provider: ChainProvider;
  network: Network;
  settings: ProviderSettings;
}) {
  const state = useChainTip(provider, settings);
  const name = providerLabel(settings.kind);
  const tip = state.kind === "ok" ? state.tip : state.kind === "error" ? state.last : undefined;
  const age = useAge(tip?.time);
  const wrongNetwork = tip !== undefined && tip.networkMagic !== NETWORK_MAGIC[network];

  return (
    <section className="panel chain" aria-labelledby="chain-title">
      <div className="chain-head">
        <span className={`signal signal-${wrongNetwork ? "error" : state.kind}`} aria-hidden="true" />
        <h1 id="chain-title" aria-live="polite">
          {state.kind === "loading" && `Conectando con Cardano ${network}…`}
          {state.kind === "ok" && !wrongNetwork && `Conectado a Cardano ${network}`}
          {state.kind === "ok" && wrongNetwork && "El proveedor está en otra red"}
          {state.kind === "error" && `Sin conexión con ${name}`}
        </h1>
        <p className="chain-via">vía {name}</p>
      </div>

      {wrongNetwork && (
        <p className="notice notice-error">
          {name} responde por la red con magic {tip.networkMagic}, y {network} es la {NETWORK_MAGIC[network]}.
          Revisá que la URL y la clave sean de {network}.
        </p>
      )}
      {state.kind === "error" && <p className="notice notice-error">{state.message}</p>}

      {tip !== undefined && (
        <dl className="tip">
          <div>
            <dt>Bloque</dt>
            <dd className="tip-height">{formatInt.format(tip.height)}</dd>
          </div>
          <div>
            <dt>Época</dt>
            <dd>{formatInt.format(tip.epoch)}</dd>
          </div>
          <div>
            <dt>Slot</dt>
            <dd>{formatInt.format(tip.slot)}</dd>
          </div>
          <div>
            <dt>Último bloque</dt>
            <dd>{age === undefined ? "…" : age < 60 ? `hace ${age} s` : `hace ${Math.round(age / 60)} min`}</dd>
          </div>
        </dl>
      )}
    </section>
  );
}

const PROVIDER_HELP: Record<"demeter" | "koios", { title: string; steps: ReactNode[] }> = {
  demeter: {
    title: "Falta la clave de Demeter",
    steps: [
      <>
        Copiá <code>frontend/.env.example</code> a <code>frontend/.env</code>.
      </>,
      <>
        Creá una clave en <a href="https://console.demeter.run">console.demeter.run</a> (puerto
        Blockfrost, red Preprod) y pegala en <code>VITE_DEMETER_KEY</code>.
      </>,
      <>
        Reiniciá <code>just frontend</code>.
      </>,
    ],
  },
  koios: {
    title: "Falta configurar Koios",
    steps: [
      <>
        Copiá <code>frontend/.env.example</code> a <code>frontend/.env</code>.
      </>,
      <>
        Corregí las variables de abajo en <code>frontend/.env</code>.
      </>,
      <>
        Reiniciá <code>just frontend</code>.
      </>,
    ],
  },
};

function MissingConfig({ provider, problems }: { provider: "demeter" | "koios"; problems: ConfigProblem[] }) {
  const onlyKey = problems.length === 1 && problems[0]?.variable === "VITE_DEMETER_KEY";
  const help = PROVIDER_HELP[provider];
  return (
    <section className="panel setup" aria-labelledby="setup-title">
      <h1 id="setup-title">{onlyKey ? help.title : "La configuración tiene errores"}</h1>
      <p className="setup-lead">La app necesita un proveedor para leer la red. Por ahora no puede conectarse.</p>
      <ul className="problems">
        {problems.map((p) => (
          <li key={p.variable}>
            <code>{p.variable}</code> {p.message}
          </li>
        ))}
      </ul>
      <ol className="steps">
        {help.steps.map((step, i) => (
          <li key={i}>{step}</li>
        ))}
      </ol>
      {provider === "demeter" && (
        <p className="setup-alt">
          Sin clave de Demeter podés usar Koios: poné <code>VITE_PROVIDER=koios</code>. Su instancia
          pública no pide token.
        </p>
      )}
    </section>
  );
}

/** What keeps the app from reading the cofi contracts, if anything. */
function DeploymentProblems() {
  const problems = [
    ...(organizations.error !== undefined ? [organizations.error] : []),
    ...("problem" in cofi && cofi.problem !== null ? [cofi.problem] : []),
  ];
  if (deployment !== null && problems.length === 0) return null;
  return (
    <section className="panel deployment" aria-labelledby="deployment-title">
      <h2 id="deployment-title">Contratos de cofi</h2>
      {deployment === null && (
        <p>
          Todavía no hay un despliegue en esta red. Cuando exista, la app lo lee de{" "}
          <code>{deploymentPath}</code>; se genera con <code>just deploy-preprod</code>.
        </p>
      )}
      {problems.map((problem) => (
        <p key={problem} className="notice notice-error">
          {problem}
        </p>
      ))}
    </section>
  );
}
