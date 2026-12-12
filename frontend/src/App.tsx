import { type ReactNode, useEffect, useRef, useState } from "react";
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
import { lang, setLang, t, numberFormat, useLang } from "./i18n";
import { useWallet } from "./useWallet";
import type { InstalledWallet } from "./wallet";
import { WalletMenu } from "./WalletMenu";

const config = readConfig(import.meta.env);
const provider = config.ok ? createProvider(config.config.provider) : null;
const fetcher = config.ok && provider !== null ? checkedFetcher(provider, config.config.provider.kind) : null;

/** Stands for the missing-blueprint message, written in the language of the moment it is shown. */
const NO_BLUEPRINT = "no-blueprint";

/** The cofi contract of the deployment, once there is one and the blueprint is built. */
const cofi: { deployment: CofiDeployment; script: CofiScript } | { problem: string | null } = (() => {
  try {
    const found = readCofiDeployment(deployment);
    if (found === null) return { problem: null };
    // Every network the app runs on is a test network (network id 0).
    return { deployment: found, script: cofiScript(found.settings, 0, appBlueprint) };
  } catch (error) {
    const message = (error as Error).message;
    return { problem: message.startsWith("There is no blueprint") ? NO_BLUEPRINT : message };
  }
})();

const organizations: { list: Organization[]; error?: string } = (() => {
  try {
    return { list: readOrganizations(deployment) };
  } catch (error) {
    return { list: [], error: (error as Error).message };
  }
})();

const problemText = (problem: string) =>
  problem === NO_BLUEPRINT
    ? t(
        "Falta el blueprint de los contratos: corré just build en la raíz (escribe blueprint/plutus.json) y reiniciá la app.",
        "The contracts' blueprint is missing: run just build at the repository root (it writes blueprint/plutus.json) and restart the app.",
      )
    : problem;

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
  const bar = useRef<HTMLElement>(null);
  useEffect(() => {
    const update = () => bar.current?.classList.toggle("is-scrolled", window.scrollY > 16);
    update();
    window.addEventListener("scroll", update, { passive: true });
    return () => window.removeEventListener("scroll", update);
  }, []);
  return (
    <>
      <div className="backdrop" aria-hidden="true">
        <GrainField />
      </div>
      <header ref={bar} className="masthead">
        <div className="masthead-inner">
          <a
            className="brand"
            href="#"
            aria-label={t("confi, inicio", "confi, home")}
            title={t("Cofinanciamiento de facturas entre instituciones", "Invoice co-financing between institutions")}
          >
            <BrandMark />
            <span className="brand-name">confi</span>
          </a>
          <nav className="masthead-nav" aria-label={t("Secciones", "Sections")}>
            <a href="#" aria-current={section === "agreements" ? "page" : undefined}>
              {t("Acuerdos", "Agreements")}
            </a>
            <a href={hashOf({ kind: "treasuries" })} aria-current={section === "treasuries" ? "page" : undefined}>
              {t("Tesorerías", "Treasuries")}
            </a>
            <a href="#como-funciona">{t("Cómo funciona", "How it works")}</a>
          </nav>
          <div className="masthead-end">
            <LangSwitch />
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
              <a className="brand" href="#" aria-label={t("confi, inicio", "confi, home")}>
                <BrandMark size={54} />
                <span className="brand-name">confi</span>
              </a>
              <p>
                {t(
                  "Cofinanciamiento de facturas entre instituciones, en Cardano. Corre solo en redes de prueba: los montos son tADA y tUSD, sin valor.",
                  "Invoice co-financing between institutions, on Cardano. It runs on test networks only: the amounts are tADA and tUSD, worth nothing.",
                )}
              </p>
            </div>
            <nav className="footer-links" aria-label={t("Más sobre confi", "More about confi")}>
              <div>
                <h2>{t("Protocolo", "Protocol")}</h2>
                <a href={`${REPO}/blob/main/spec/cofi.md`}>{t("Especificación", "Specification")}</a>
                <a href={REPO}>{t("Código fuente", "Source code")}</a>
                {"script" in cofi && (
                  <a href={`https://${network}.cardanoscan.io/address/${cofi.script.address}`}>
                    {t("Contrato en el explorador", "Contract in the explorer")}
                  </a>
                )}
              </div>
              <div>
                <h2>{t("Para probarlo", "To try it")}</h2>
                <a href="https://docs.cardano.org/cardano-testnets/tools/faucet">{t("Faucet de tADA", "tADA faucet")}</a>
                <a href={`${REPO}#run-the-web-app`}>{t("Conectar una wallet", "Connect a wallet")}</a>
              </div>
            </nav>
          </div>
          <p className="footer-fine">
            {deployment === null ? (
              <>{t("Sin despliegue en esta red todavía.", "No deployment on this network yet.")}</>
            ) : (
              <>
                {t("Contratos leídos de", "Contracts read from")} <code>{deploymentPath}</code>.
              </>
            )}{" "}
            {t("Validador sin auditar, ContractsLibrary v0.2.0 (beta).", "Unaudited validator, ContractsLibrary v0.2.0 (beta).")}
          </p>
        </footer>
      </div>
    </>
  );
}

const REPO = "https://github.com/martinezmarcos/energia-devex";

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

/** Spanish or English: the whole app redraws in the one chosen (main.tsx). */
function LangSwitch() {
  const current = useLang();
  return (
    <div className="lang-switch" role="group" aria-label={t("Idioma", "Language")}>
      {(["es", "en"] as const).map((code) => (
        <button
          key={code}
          type="button"
          lang={code}
          aria-pressed={current === code}
          title={code === "es" ? "Español" : "English"}
          onClick={() => setLang(code)}
        >
          {code.toUpperCase()}
        </button>
      ))}
    </div>
  );
}

function NetworkBadge({ network }: { network: Network }) {
  return (
    <p
      className="network-badge"
      title={t(
        `Red de prueba de Cardano: ${network}. Los montos no tienen valor.`,
        `Cardano test network: ${network}. The amounts are worth nothing.`,
      )}
    >
      <span className="network-dot" aria-hidden="true" />
      {network}
      <span className="visually-hidden">{t(" (red de prueba)", " (test network)")}</span>
    </p>
  );
}

function MainnetNotice({ wallet, network }: { wallet: InstalledWallet; network: Network }) {
  return (
    <section className="panel setup" aria-labelledby="mainnet-title" role="alert">
      <h1 id="mainnet-title">{t("Tu wallet está en mainnet", "Your wallet is on mainnet")}</h1>
      <p className="setup-lead">
        {t(
          `confi solo corre en redes de prueba, así que no la usa. Cambiá ${wallet.name} a ${network}: la app lo detecta sola.`,
          `confi runs on test networks only, so it does not use it. Switch ${wallet.name} to ${network}: the app notices by itself.`,
        )}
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
          {state.kind === "loading" && t(`Conectando con Cardano ${network}…`, `Connecting to Cardano ${network}…`)}
          {state.kind === "ok" && !wrongNetwork && t(`Conectado a Cardano ${network}`, `Connected to Cardano ${network}`)}
          {state.kind === "ok" && wrongNetwork && t("El proveedor está en otra red", "The provider is on another network")}
          {state.kind === "error" && t(`Sin conexión con ${name}`, `No connection to ${name}`)}
        </h1>
        <p className="chain-via">{t("vía", "via")} {name}</p>
      </div>

      {wrongNetwork && (
        <p className="notice notice-error">
          {t(
            `${name} responde por la red con magic ${tip.networkMagic}, y ${network} es la ${NETWORK_MAGIC[network]}. Revisá que la URL y la clave sean de ${network}.`,
            `${name} answers for the network with magic ${tip.networkMagic}, and ${network} is ${NETWORK_MAGIC[network]}. Check that the URL and the key are for ${network}.`,
          )}
        </p>
      )}
      {state.kind === "error" && <p className="notice notice-error">{state.message}</p>}

      {tip !== undefined && (
        <dl className="tip">
          <div>
            <dt>{t("Bloque", "Block")}</dt>
            <dd className="tip-height">{numberFormat().format(tip.height)}</dd>
          </div>
          <div>
            <dt>{t("Época", "Epoch")}</dt>
            <dd>{numberFormat().format(tip.epoch)}</dd>
          </div>
          <div>
            <dt>Slot</dt>
            <dd>{numberFormat().format(tip.slot)}</dd>
          </div>
          <div>
            <dt>{t("Último bloque", "Last block")}</dt>
            <dd>
              {age === undefined
                ? "…"
                : age < 60
                  ? t(`hace ${age} s`, `${age} s ago`)
                  : t(`hace ${Math.round(age / 60)} min`, `${Math.round(age / 60)} min ago`)}
            </dd>
          </div>
        </dl>
      )}
    </section>
  );
}

const providerHelp = (): Record<"demeter" | "koios", { title: string; steps: ReactNode[] }> => {
  const copy = (
    <>
      {t("Copiá", "Copy")} <code>frontend/.env.example</code> {t("a", "to")} <code>frontend/.env</code>.
    </>
  );
  const restart = (
    <>
      {t("Reiniciá", "Restart")} <code>just frontend</code>.
    </>
  );
  return {
    demeter: {
      title: t("Falta la clave de Demeter", "The Demeter key is missing"),
      steps: [
        copy,
        lang() === "en" ? (
          <>
            Create a key at <a href="https://console.demeter.run">console.demeter.run</a> (Blockfrost port, Preprod
            network) and paste it into <code>VITE_DEMETER_KEY</code>.
          </>
        ) : (
          <>
            Creá una clave en <a href="https://console.demeter.run">console.demeter.run</a> (puerto Blockfrost, red
            Preprod) y pegala en <code>VITE_DEMETER_KEY</code>.
          </>
        ),
        restart,
      ],
    },
    koios: {
      title: t("Falta configurar Koios", "Koios is not configured"),
      steps: [
        copy,
        <>
          {t("Corregí las variables de abajo en", "Fix the variables below in")} <code>frontend/.env</code>.
        </>,
        restart,
      ],
    },
  };
};

function MissingConfig({ provider, problems }: { provider: "demeter" | "koios"; problems: ConfigProblem[] }) {
  const onlyKey = problems.length === 1 && problems[0]?.variable === "VITE_DEMETER_KEY";
  const help = providerHelp()[provider];
  return (
    <section className="panel setup" aria-labelledby="setup-title">
      <h1 id="setup-title">{onlyKey ? help.title : t("La configuración tiene errores", "The configuration has errors")}</h1>
      <p className="setup-lead">
        {t(
          "La app necesita un proveedor para leer la red. Por ahora no puede conectarse.",
          "The app needs a provider to read the network. For now it cannot connect.",
        )}
      </p>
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
          {t("Sin clave de Demeter podés usar Koios: poné", "Without a Demeter key you can use Koios: set")}{" "}
          <code>VITE_PROVIDER=koios</code>.{" "}
          {t("Su instancia pública no pide token.", "Its public instance needs no token.")}
        </p>
      )}
    </section>
  );
}

/** What keeps the app from reading the cofi contracts, if anything. */
function DeploymentProblems() {
  const problems = [
    ...(organizations.error !== undefined ? [organizations.error] : []),
    ...("problem" in cofi && cofi.problem !== null ? [problemText(cofi.problem)] : []),
  ];
  if (deployment !== null && problems.length === 0) return null;
  return (
    <section className="panel deployment" aria-labelledby="deployment-title">
      <h2 id="deployment-title">{t("Contratos de confi", "confi's contracts")}</h2>
      {deployment === null && (
        <p>
          {t(
            "Todavía no hay un despliegue en esta red. Cuando exista, la app lo lee de",
            "There is no deployment on this network yet. Once there is, the app reads it from",
          )}{" "}
          <code>{deploymentPath}</code>; {t("se genera con", "it is written by")} <code>just deploy-preprod</code>.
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
