import { type IFetcher, networkConfig } from "@meshsdk/core";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";

import { AgreementDetail } from "./AgreementDetail";
import { AgreementList, type JustOpened } from "./AgreementList";
import type { ChainProvider } from "./chain";
import type { Network, ProviderSettings } from "./config";
import { CreateAgreement } from "./CreateAgreement";
import { Hero } from "./Hero";
import type { CofiDeployment } from "./deployment";
import type { Organization } from "./organizations";
import { ownOrganization, ownTreasuryEntry } from "./ownTreasuries";
import { decodeRequest } from "./multisig";
import { blockfrostAssetTxs, type CofiScript, koiosAssetTxs, partyLetter } from "./protocol/agreements";
import { useAgreements, useNow, useProtocolParams } from "./useCofi";
import { hashOf, type View, viewOf } from "./routes";
import { TreasuriesPage } from "./TreasuriesPage";
import { useOwnTreasuries } from "./useOwnTreasuries";
import { useTreasuries } from "./useWallet";
import type { WalletState } from "./wallet";
import { t } from "./i18n";

/**
 * Change the screen inside a view transition, where the browser has them and
 * the person has not asked for less motion: the old screen fades out as the
 * new one settles in (see ::view-transition in styles.css).
 */
function smoothly(change: () => void): void {
  const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
  if (reduce || typeof document.startViewTransition !== "function") {
    change();
    return;
  }
  document.startViewTransition(() => flushSync(change));
}

/** The page's view, kept in the URL's hash so the back button and a reload keep it. */
function useView(): [View, (view: View) => void] {
  const [view, setView] = useState<View>(() => viewOf(window.location.hash));
  const current = useRef(view);
  current.current = view;
  useEffect(() => {
    const onHash = () => {
      const { hash } = window.location;
      // "#como-funciona" and the like are places on the list, not views.
      const anchor = hash.length > 1 && !hash.startsWith("#/") ? hash.slice(1) : null;
      const next = viewOf(hash);
      const scroll = () => {
        if (anchor) document.getElementById(anchor)?.scrollIntoView();
        else window.scrollTo({ top: 0, behavior: "instant" });
      };
      if (hashOf(current.current) === hashOf(next)) {
        if (anchor) scroll();
        return;
      }
      smoothly(() => {
        setView(next);
        requestAnimationFrame(scroll);
      });
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);
  const go = (next: View) => {
    // The hashchange that follows finds the view already set and changes nothing.
    smoothly(() => {
      window.location.hash = hashOf(next);
      setView(next);
      window.scrollTo({ top: 0, behavior: "instant" });
    });
  };
  return [view, go];
}

/**
 * The agreements of the deployment: the live list, the form that opens a new
 * one, an agreement's detail, and the treasuries made in this browser. Those
 * join the deployment's everywhere a treasury is chosen or paid from, first.
 */
export function AgreementsPage({
  deployment: demoDeployment,
  script,
  fetcher,
  provider,
  settings,
  providerName,
  network,
  wallet,
  organizations: demoOrganizations,
  aside = null,
}: {
  deployment: CofiDeployment;
  script: CofiScript;
  fetcher: Pick<IFetcher, "fetchAddressUTxOs">;
  provider: ChainProvider;
  settings: ProviderSettings;
  providerName: string;
  network: Network;
  wallet: WalletState;
  organizations: Organization[];
  /** Shown above every screen, and below the opening on the list (the connected wallet's roles). */
  aside?: ReactNode;
}) {
  const [view, go] = useView();
  const [justOpened, setJustOpened] = useState<JustOpened | null>(null);
  const agreements = useAgreements(fetcher, script, providerName);
  const params = useProtocolParams(fetcher, demoDeployment.settings, providerName);
  const now = useNow();
  const own = useOwnTreasuries(network);
  const networkId = networkConfig(network).networkId;
  const deployment = useMemo(
    () => ({
      ...demoDeployment,
      treasuries: [...own.flatMap((t) => ownTreasuryEntry(t, networkId) ?? []), ...demoDeployment.treasuries],
    }),
    [demoDeployment, own, networkId],
  );
  const organizations = useMemo(
    () => [...own.flatMap((t) => ownOrganization(t, networkId) ?? []), ...demoOrganizations],
    [demoOrganizations, own, networkId],
  );
  const treasuries = useTreasuries(provider, organizations);
  const historySource = useMemo(
    () => ({
      fetchUTxOs: (hash: string) => provider.fetchUTxOs(hash),
      assetTxs: settings.kind === "koios" ? koiosAssetTxs(provider) : blockfrostAssetTxs(provider),
    }),
    [provider, settings.kind],
  );

  // The provider lists a new agreement a few seconds after its block: read
  // again soon instead of waiting for the next turn.
  useEffect(() => {
    if (justOpened === null) return;
    const timer = setTimeout(agreements.refresh, 8_000);
    return () => clearTimeout(timer);
  }, [justOpened, agreements.refresh]);

  const withAside = (screen: ReactNode) => (
    <>
      {aside}
      {screen}
    </>
  );

  if (view.kind === "create") {
    if (params.state.kind === "ok") {
      return withAside(
        <CreateAgreement
          deployment={deployment}
          params={params.state.value}
          wallet={wallet}
          provider={provider}
          settings={settings}
          network={network}
          onCancel={() => go({ kind: "list" })}
          onOpened={(opened) => {
            setJustOpened(opened);
            go({ kind: "list" });
            agreements.refresh();
          }}
        />
      );
    }
    return withAside(
      <section className="panel" aria-labelledby="create-title">
        <h1 id="create-title">{t({
          es: "Nuevo acuerdo",
          en: "New agreement",
          pt: "Novo acordo",
          fr: "Nouvel accord",
          it: "Nuovo accordo",
        })}</h1>
        {params.state.kind === "loading" ? (
          <p>{t({
            es: "Leyendo los términos del protocolo (comisión y monedas aceptadas)…",
            en: "Reading the protocol's terms (fee and accepted currencies)…",
            pt: "Lendo os termos do protocolo (taxa e moedas aceitas)…",
            fr: "Lecture des conditions du protocole (commission et devises acceptées)…",
            it: "Lettura dei termini del protocollo (commissione e valute accettate)…",
          })}</p>
        ) : (
          <p className="notice notice-error">
            {t({
              es: "No se pudieron leer los términos del protocolo:",
              en: "The protocol's terms could not be read:",
              pt: "Não foi possível ler os termos do protocolo:",
              fr: "Impossible de lire les conditions du protocole :",
              it: "Impossibile leggere i termini del protocollo:",
            })} {params.state.message}
          </p>
        )}
        <button type="button" className="button" onClick={() => go({ kind: "list" })}>
          Volver a la lista
        </button>
      </section>
    );
  }

  if (view.kind === "treasuries") {
    return withAside(
      <TreasuriesPage provider={provider} network={network} wallet={wallet} onBack={() => go({ kind: "list" })} />,
    );
  }

  if (view.kind === "detail") {
    return withAside(
      <AgreementDetail
        key={view.agreementId}
        agreementId={view.agreementId}
        list={agreements.state}
        deployment={deployment}
        policyId={script.policyId}
        historySource={historySource}
        treasuries={treasuries}
        wallet={wallet}
        actionContext={{ provider, providerKind: settings.kind, network, deployment }}
        onBack={() => go({ kind: "list" })}
        onChanged={agreements.refresh}
      />
    );
  }

  if (view.kind === "sign") {
    return withAside(
      <SigningRequestPlaceholder
        payload={view.payload}
        onOpen={(agreementId) => go({ kind: "detail", agreementId })}
        onBack={() => go({ kind: "list" })}
      />,
    );
  }

  return (
    <>
      <Hero
        reading={agreements.state}
        now={now}
        treasuries={deployment.treasuries}
        testToken={deployment.testToken}
        onCreate={() => go({ kind: "create" })}
        onTreasuries={() => go({ kind: "treasuries" })}
      />
      {aside}
      <AgreementList
        reading={agreements.state}
        network={network}
        testToken={deployment.testToken}
        justOpened={justOpened}
        now={now}
      />
    </>
  );
}

/**
 * `#/firmar/<payload>`: a deposit a treasury member signed for co-signers.
 * The co-signer's screen (review against the chain, sign, pass on) is still
 * to come; for now it names the agreement the request is about.
 */
function SigningRequestPlaceholder({
  payload,
  onOpen,
  onBack,
}: {
  payload: string;
  onOpen: (agreementId: string) => void;
  onBack: () => void;
}) {
  const request = useMemo(() => {
    try {
      return decodeRequest(payload);
    } catch {
      return null;
    }
  }, [payload]);
  return (
    <section className="panel" aria-labelledby="sign-title">
      <h1 id="sign-title">{t({
        es: "Pedido de firma",
        en: "Signing request",
        pt: "Pedido de assinatura",
        fr: "Demande de signature",
        it: "Richiesta di firma",
      })}</h1>
      {request === null ? (
        <p className="notice notice-error">{t({
          es: "Este link está incompleto o dañado. Pedile a quien te lo mandó que lo copie de nuevo.",
          en: "This link is incomplete or damaged. Ask whoever sent it to copy it again.",
          pt: "Este link está incompleto ou danificado. Peça a quem o enviou que o copie de novo.",
          fr: "Ce lien est incomplet ou endommagé. Demandez à la personne qui l'a envoyé de le copier à nouveau.",
          it: "Questo link è incompleto o danneggiato. Chiedi a chi l'ha mandato di copiarlo di nuovo.",
        })}</p>
      ) : (
        <>
          <p>{t({
            es: `Es la reserva de la parte ${partyLetter(request.partyIx)} del acuerdo #${request.agreementId.slice(0, 8)}, que necesita ${request.threshold} firmas. La pantalla para revisarla y firmarla todavía no está disponible.`,
            en: `It is the reserve of party ${partyLetter(request.partyIx)} of agreement #${request.agreementId.slice(0, 8)}, which needs ${request.threshold} signatures. The screen to review and sign it is not available yet.`,
            pt: `É a reserva da parte ${partyLetter(request.partyIx)} do acordo #${request.agreementId.slice(0, 8)}, que precisa de ${request.threshold} assinaturas. A tela para revisá-la e assiná-la ainda não está disponível.`,
            fr: `C'est la réserve de la partie ${partyLetter(request.partyIx)} de l'accord #${request.agreementId.slice(0, 8)}, qui exige ${request.threshold} signatures. L'écran pour la vérifier et la signer n'est pas encore disponible.`,
            it: `È la riserva della parte ${partyLetter(request.partyIx)} dell'accordo #${request.agreementId.slice(0, 8)}, che richiede ${request.threshold} firme. La schermata per verificarla e firmarla non è ancora disponibile.`,
          })}</p>
          <button type="button" className="button" onClick={() => onOpen(request.agreementId)}>
            {t({
              es: "Ver el acuerdo",
              en: "See the agreement",
              pt: "Ver o acordo",
              fr: "Voir l'accord",
              it: "Vedi l'accordo",
            })}
          </button>
        </>
      )}
      <button type="button" className="button" onClick={onBack}>
        {t({
          es: "Volver a la lista",
          en: "Back to the list",
          pt: "Voltar à lista",
          fr: "Retour à la liste",
          it: "Torna all'elenco",
        })}
      </button>
    </section>
  );
}
