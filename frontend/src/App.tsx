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
import { AdaQuoteMenu } from "./AdaPrice";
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
import { t, numberFormat } from "./i18n";
import { LangMenu } from "./LangMenu";
import { useChainBalance, useWallet } from "./useWallet";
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
    ? t({
      es: "Falta el blueprint de los contratos: corré just build en la raíz (escribe blueprint/plutus.json) y reiniciá la app.",
      en: "The contracts' blueprint is missing: run just build at the repository root (it writes blueprint/plutus.json) and restart the app.",
      pt: "Falta o blueprint dos contratos: rode just build na raiz do repositório (ele grava blueprint/plutus.json) e reinicie o app.",
      fr: "Le blueprint des contrats est manquant : lancez just build à la racine du dépôt (il écrit blueprint/plutus.json) puis redémarrez l'application.",
      it: "Manca il blueprint dei contratti: esegui just build nella radice del repository (scrive blueprint/plutus.json) e riavvia l'app.",
    })
    : problem;

export function App() {
  const network = config.ok ? config.config.network : config.network;
  const wallet = useChainBalance(useWallet(), provider);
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
            aria-label={t({
              es: "confi, inicio",
              en: "confi, home",
              pt: "confi, início",
              fr: "confi, accueil",
              it: "confi, home",
            })}
            title={t({
              es: "Cofinanciamiento de facturas entre instituciones",
              en: "Invoice co-financing between institutions",
              pt: "Cofinanciamento de faturas entre instituições",
              fr: "Cofinancement de factures entre institutions",
              it: "Cofinanziamento di fatture tra istituzioni",
            })}
          >
            <BrandMark />
            <span className="brand-name">confi</span>
          </a>
          <nav className="masthead-nav" aria-label={t({
            es: "Secciones",
            en: "Sections",
            pt: "Seções",
            fr: "Sections",
            it: "Sezioni",
          })}>
            <a href="#" aria-current={section === "agreements" ? "page" : undefined}>
              {t({
                es: "Acuerdos",
                en: "Agreements",
                pt: "Acordos",
                fr: "Accords",
                it: "Accordi",
              })}
            </a>
            <a href={hashOf({ kind: "treasuries" })} aria-current={section === "treasuries" ? "page" : undefined}>
              {t({
                es: "Tesorerías",
                en: "Treasuries",
                pt: "Tesourarias",
                fr: "Trésoreries",
                it: "Tesorerie",
              })}
            </a>
            <a href="#como-funciona">{t({
              es: "Cómo funciona",
              en: "How it works",
              pt: "Como funciona",
              fr: "Fonctionnement",
              it: "Come funziona",
            })}</a>
          </nav>
          <div className="masthead-end">
            <AdaQuoteMenu />
            <LangMenu />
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
              <a className="brand" href="#" aria-label={t({
                es: "confi, inicio",
                en: "confi, home",
                pt: "confi, início",
                fr: "confi, accueil",
                it: "confi, home",
              })}>
                <BrandMark size={54} />
                <span className="brand-name">confi</span>
              </a>
              <p>
                {t({
                  es: "Cofinanciamiento de facturas entre instituciones, en Cardano. Corre solo en redes de prueba: los montos son tADA y tUSD, sin valor.",
                  en: "Invoice co-financing between institutions, on Cardano. It runs on test networks only: the amounts are tADA and tUSD, worth nothing.",
                  pt: "Cofinanciamento de faturas entre instituições, na Cardano. Roda só em redes de teste: os valores são em tADA e tUSD, sem valor real.",
                  fr: "Cofinancement de factures entre institutions, sur Cardano. Il ne tourne que sur des réseaux de test : les montants sont en tADA et tUSD, sans valeur.",
                  it: "Cofinanziamento di fatture tra istituzioni, su Cardano. Funziona solo su reti di test: gli importi sono in tADA e tUSD, senza valore.",
                })}
              </p>
            </div>
            <nav className="footer-links" aria-label={t({
              es: "Más sobre confi",
              en: "More about confi",
              pt: "Mais sobre o confi",
              fr: "En savoir plus sur confi",
              it: "Altro su confi",
            })}>
              <div>
                <h2>{t({
                  es: "Protocolo",
                  en: "Protocol",
                  pt: "Protocolo",
                  fr: "Protocole",
                  it: "Protocollo",
                })}</h2>
                <a href={`${REPO}/blob/main/spec/cofi.md`}>{t({
                  es: "Especificación",
                  en: "Specification",
                  pt: "Especificação",
                  fr: "Spécification",
                  it: "Specifica",
                })}</a>
                <a href={REPO}>{t({
                  es: "Código fuente",
                  en: "Source code",
                  pt: "Código-fonte",
                  fr: "Code source",
                  it: "Codice sorgente",
                })}</a>
                {"script" in cofi && (
                  <a href={`https://${network}.cardanoscan.io/address/${cofi.script.address}`}>
                    {t({
                      es: "Contrato en el explorador",
                      en: "Contract in the explorer",
                      pt: "Contrato no explorador",
                      fr: "Contrat dans l'explorateur",
                      it: "Contratto nell'explorer",
                    })}
                  </a>
                )}
              </div>
              <div>
                <h2>{t({
                  es: "Para probarlo",
                  en: "To try it",
                  pt: "Para testar",
                  fr: "Pour l'essayer",
                  it: "Per provarlo",
                })}</h2>
                <a href="https://docs.cardano.org/cardano-testnets/tools/faucet">{t({
                  es: "Faucet de tADA",
                  en: "tADA faucet",
                  pt: "Faucet de tADA",
                  fr: "Faucet tADA",
                  it: "Faucet di tADA",
                })}</a>
                <a href={`${REPO}#run-the-web-app`}>{t({
                  es: "Conectar una wallet",
                  en: "Connect a wallet",
                  pt: "Conectar uma carteira",
                  fr: "Connecter un portefeuille",
                  it: "Collegare un wallet",
                })}</a>
              </div>
            </nav>
          </div>
          <p className="footer-fine">
            {deployment === null ? (
              <>{t({
                es: "Sin despliegue en esta red todavía.",
                en: "No deployment on this network yet.",
                pt: "Ainda não há implantação nesta rede.",
                fr: "Pas encore de déploiement sur ce réseau.",
                it: "Nessun deployment su questa rete per ora.",
              })}</>
            ) : (
              <>
                {t({
                  es: "Contratos leídos de",
                  en: "Contracts read from",
                  pt: "Contratos lidos de",
                  fr: "Contrats lus depuis",
                  it: "Contratti letti da",
                })} <code>{deploymentPath}</code>.
              </>
            )}{" "}
            {t({
              es: "Validador sin auditar, ContractsLibrary v0.2.0 (beta).",
              en: "Unaudited validator, ContractsLibrary v0.2.0 (beta).",
              pt: "Validador não auditado, ContractsLibrary v0.2.0 (beta).",
              fr: "Validateur non audité, ContractsLibrary v0.2.0 (bêta).",
              it: "Validatore senza audit, ContractsLibrary v0.2.0 (beta).",
            })}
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

function NetworkBadge({ network }: { network: Network }) {
  return (
    <p
      className="network-badge"
      title={t({
        es: `Red de prueba de Cardano: ${network}. Los montos no tienen valor.`,
        en: `Cardano test network: ${network}. The amounts are worth nothing.`,
        pt: `Rede de teste da Cardano: ${network}. Os valores não têm valor real.`,
        fr: `Réseau de test Cardano : ${network}. Les montants n'ont aucune valeur.`,
        it: `Rete di test di Cardano: ${network}. Gli importi non hanno valore.`,
      })}
    >
      <span className="network-dot" aria-hidden="true" />
      {network}
      <span className="visually-hidden">{t({
        es: " (red de prueba)",
        en: " (test network)",
        pt: " (rede de teste)",
        fr: " (réseau de test)",
        it: " (rete di test)",
      })}</span>
    </p>
  );
}

function MainnetNotice({ wallet, network }: { wallet: InstalledWallet; network: Network }) {
  return (
    <section className="panel setup" aria-labelledby="mainnet-title" role="alert">
      <h1 id="mainnet-title">{t({
        es: "Tu wallet está en mainnet",
        en: "Your wallet is on mainnet",
        pt: "Sua carteira está na mainnet",
        fr: "Votre portefeuille est sur le mainnet",
        it: "Il tuo wallet è sulla mainnet",
      })}</h1>
      <p className="setup-lead">
        {t({
          es: `confi solo corre en redes de prueba, así que no la usa. Cambiá ${wallet.name} a ${network}: la app lo detecta sola.`,
          en: `confi runs on test networks only, so it does not use it. Switch ${wallet.name} to ${network}: the app notices by itself.`,
          pt: `O confi só roda em redes de teste, então não a usa. Mude ${wallet.name} para ${network}: o app detecta sozinho.`,
          fr: `confi ne tourne que sur des réseaux de test, il ne l'utilise donc pas. Passez ${wallet.name} sur ${network} : l'application s'en aperçoit toute seule.`,
          it: `confi funziona solo su reti di test, quindi non lo usa. Passa ${wallet.name} a ${network}: l'app se ne accorge da sola.`,
        })}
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
          {state.kind === "loading" && t({
            es: `Conectando con Cardano ${network}…`,
            en: `Connecting to Cardano ${network}…`,
            pt: `Conectando à Cardano ${network}…`,
            fr: `Connexion à Cardano ${network}…`,
            it: `Connessione a Cardano ${network}…`,
          })}
          {state.kind === "ok" && !wrongNetwork && t({
            es: `Conectado a Cardano ${network}`,
            en: `Connected to Cardano ${network}`,
            pt: `Conectado à Cardano ${network}`,
            fr: `Connecté à Cardano ${network}`,
            it: `Connesso a Cardano ${network}`,
          })}
          {state.kind === "ok" && wrongNetwork && t({
            es: "El proveedor está en otra red",
            en: "The provider is on another network",
            pt: "O provedor está em outra rede",
            fr: "Le fournisseur est sur un autre réseau",
            it: "Il provider è su un'altra rete",
          })}
          {state.kind === "error" && t({
            es: `Sin conexión con ${name}`,
            en: `No connection to ${name}`,
            pt: `Sem conexão com ${name}`,
            fr: `Pas de connexion à ${name}`,
            it: `Nessuna connessione a ${name}`,
          })}
        </h1>
        <p className="chain-via">{t({
          es: "vía",
          en: "via",
          pt: "via",
          fr: "via",
          it: "tramite",
        })} {name}</p>
      </div>

      {wrongNetwork && (
        <p className="notice notice-error">
          {t({
            es: `${name} responde por la red con magic ${tip.networkMagic}, y ${network} es la ${NETWORK_MAGIC[network]}. Revisá que la URL y la clave sean de ${network}.`,
            en: `${name} answers for the network with magic ${tip.networkMagic}, and ${network} is ${NETWORK_MAGIC[network]}. Check that the URL and the key are for ${network}.`,
            pt: `${name} responde pela rede com magic ${tip.networkMagic}, e ${network} é a ${NETWORK_MAGIC[network]}. Confira se a URL e a chave são de ${network}.`,
            fr: `${name} répond pour le réseau de magic ${tip.networkMagic}, alors que ${network} est le ${NETWORK_MAGIC[network]}. Vérifiez que l'URL et la clé sont bien pour ${network}.`,
            it: `${name} risponde per la rete con magic ${tip.networkMagic}, mentre ${network} è la ${NETWORK_MAGIC[network]}. Controlla che URL e chiave siano di ${network}.`,
          })}
        </p>
      )}
      {state.kind === "error" && <p className="notice notice-error">{state.message}</p>}

      {tip !== undefined && (
        <dl className="tip">
          <div>
            <dt>{t({
              es: "Bloque",
              en: "Block",
              pt: "Bloco",
              fr: "Bloc",
              it: "Blocco",
            })}</dt>
            <dd className="tip-height">{numberFormat().format(tip.height)}</dd>
          </div>
          <div>
            <dt>{t({
              es: "Época",
              en: "Epoch",
              pt: "Época",
              fr: "Époque",
              it: "Epoca",
            })}</dt>
            <dd>{numberFormat().format(tip.epoch)}</dd>
          </div>
          <div>
            <dt>Slot</dt>
            <dd>{numberFormat().format(tip.slot)}</dd>
          </div>
          <div>
            <dt>{t({
              es: "Último bloque",
              en: "Last block",
              pt: "Último bloco",
              fr: "Dernier bloc",
              it: "Ultimo blocco",
            })}</dt>
            <dd>
              {age === undefined
                ? "…"
                : age < 60
                  ? t({
                    es: `hace ${age} s`,
                    en: `${age} s ago`,
                    pt: `há ${age} s`,
                    fr: `il y a ${age} s`,
                    it: `${age} s fa`,
                  })
                  : t({
                    es: `hace ${Math.round(age / 60)} min`,
                    en: `${Math.round(age / 60)} min ago`,
                    pt: `há ${Math.round(age / 60)} min`,
                    fr: `il y a ${Math.round(age / 60)} min`,
                    it: `${Math.round(age / 60)} min fa`,
                  })}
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
      {t({
        es: "Copiá",
        en: "Copy",
        pt: "Copie",
        fr: "Copiez",
        it: "Copia",
      })} <code>frontend/.env.example</code> {t({
        es: "a",
        en: "to",
        pt: "para",
        fr: "vers",
        it: "in",
      })} <code>frontend/.env</code>.
    </>
  );
  const restart = (
    <>
      {t({
        es: "Reiniciá",
        en: "Restart",
        pt: "Reinicie",
        fr: "Redémarrez",
        it: "Riavvia",
      })} <code>just frontend</code>.
    </>
  );
  return {
    demeter: {
      title: t({
        es: "Falta la clave de Demeter",
        en: "The Demeter key is missing",
        pt: "Falta a chave da Demeter",
        fr: "La clé Demeter est manquante",
        it: "Manca la chiave di Demeter",
      }),
      steps: [
        copy,
        t({
          es: (
            <>
              Creá una clave en <a href="https://console.demeter.run">console.demeter.run</a> (puerto Blockfrost, red
              Preprod) y pegala en <code>VITE_DEMETER_KEY</code>.
            </>
          ),
          en: (
            <>
              Create a key at <a href="https://console.demeter.run">console.demeter.run</a> (Blockfrost port, Preprod
              network) and paste it into <code>VITE_DEMETER_KEY</code>.
            </>
          ),
          pt: (
            <>
              Crie uma chave em <a href="https://console.demeter.run">console.demeter.run</a> (porta Blockfrost, rede
              Preprod) e cole em <code>VITE_DEMETER_KEY</code>.
            </>
          ),
          fr: (
            <>
              Créez une clé sur <a href="https://console.demeter.run">console.demeter.run</a> (port Blockfrost, réseau
              Preprod) et collez-la dans <code>VITE_DEMETER_KEY</code>.
            </>
          ),
          it: (
            <>
              Crea una chiave su <a href="https://console.demeter.run">console.demeter.run</a> (porta Blockfrost, rete
              Preprod) e incollala in <code>VITE_DEMETER_KEY</code>.
            </>
          ),
        }),
        restart,
      ],
    },
    koios: {
      title: t({
        es: "Falta configurar Koios",
        en: "Koios is not configured",
        pt: "O Koios não está configurado",
        fr: "Koios n'est pas configuré",
        it: "Koios non è configurato",
      }),
      steps: [
        copy,
        <>
          {t({
            es: "Corregí las variables de abajo en",
            en: "Fix the variables below in",
            pt: "Corrija as variáveis abaixo em",
            fr: "Corrigez les variables ci-dessous dans",
            it: "Correggi le variabili qui sotto in",
          })} <code>frontend/.env</code>.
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
      <h1 id="setup-title">{onlyKey ? help.title : t({
        es: "La configuración tiene errores",
        en: "The configuration has errors",
        pt: "A configuração tem erros",
        fr: "La configuration contient des erreurs",
        it: "La configurazione contiene errori",
      })}</h1>
      <p className="setup-lead">
        {t({
          es: "La app necesita un proveedor para leer la red. Por ahora no puede conectarse.",
          en: "The app needs a provider to read the network. For now it cannot connect.",
          pt: "O app precisa de um provedor para ler a rede. Por enquanto não consegue se conectar.",
          fr: "L'application a besoin d'un fournisseur pour lire le réseau. Pour l'instant, elle ne peut pas se connecter.",
          it: "L'app ha bisogno di un provider per leggere la rete. Per ora non riesce a collegarsi.",
        })}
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
          {t({
            es: "Sin clave de Demeter podés usar Koios: poné",
            en: "Without a Demeter key you can use Koios: set",
            pt: "Sem chave da Demeter, você pode usar o Koios: defina",
            fr: "Sans clé Demeter, vous pouvez utiliser Koios : définissez",
            it: "Senza chiave Demeter puoi usare Koios: imposta",
          })}{" "}
          <code>VITE_PROVIDER=koios</code>.{" "}
          {t({
            es: "Su instancia pública no pide token.",
            en: "Its public instance needs no token.",
            pt: "A instância pública dele não pede token.",
            fr: "Son instance publique ne demande pas de jeton.",
            it: "La sua istanza pubblica non richiede token.",
          })}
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
      <h2 id="deployment-title">{t({
        es: "Contratos de confi",
        en: "confi's contracts",
        pt: "Contratos do confi",
        fr: "Contrats de confi",
        it: "Contratti di confi",
      })}</h2>
      {deployment === null && (
        <p>
          {t({
            es: "Todavía no hay un despliegue en esta red. Cuando exista, la app lo lee de",
            en: "There is no deployment on this network yet. Once there is, the app reads it from",
            pt: "Ainda não há implantação nesta rede. Quando houver, o app a lê de",
            fr: "Il n'y a pas encore de déploiement sur ce réseau. Dès qu'il existera, l'application le lira depuis",
            it: "Non c'è ancora un deployment su questa rete. Quando ci sarà, l'app lo leggerà da",
          })}{" "}
          <code>{deploymentPath}</code>; {t({
            es: "se genera con",
            en: "it is written by",
            pt: "ela é gerada com",
            fr: "il est écrit par",
            it: "viene scritto da",
          })} <code>just deploy-preprod</code>.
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
