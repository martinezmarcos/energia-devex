import { type IFetcher, networkConfig } from "@meshsdk/core";
import { useEffect, useMemo, useState } from "react";

import { AgreementDetail } from "./AgreementDetail";
import { AgreementList, type JustOpened } from "./AgreementList";
import type { ChainProvider } from "./chain";
import type { Network, ProviderSettings } from "./config";
import { CreateAgreement } from "./CreateAgreement";
import type { CofiDeployment } from "./deployment";
import type { Organization } from "./organizations";
import { ownOrganization, ownTreasuryEntry } from "./ownTreasuries";
import { blockfrostAssetTxs, type CofiScript, koiosAssetTxs } from "./protocol/agreements";
import { useAgreements, useNow, useProtocolParams } from "./useCofi";
import { hashOf, type View, viewOf } from "./routes";
import { TreasuriesPage } from "./TreasuriesPage";
import { useOwnTreasuries } from "./useOwnTreasuries";
import { useTreasuries } from "./useWallet";
import type { WalletState } from "./wallet";

/** The page's view, kept in the URL's hash so the back button and a reload keep it. */
function useView(): [View, (view: View) => void] {
  const [view, setView] = useState<View>(() => viewOf(window.location.hash));
  useEffect(() => {
    const onHash = () => setView(viewOf(window.location.hash));
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);
  const go = (next: View) => {
    window.location.hash = hashOf(next);
    setView(next);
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

  if (view.kind === "create") {
    if (params.state.kind === "ok") {
      return (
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
    return (
      <section className="panel" aria-labelledby="create-title">
        <h1 id="create-title">Nuevo acuerdo</h1>
        {params.state.kind === "loading" ? (
          <p>Leyendo los términos del protocolo (comisión y monedas aceptadas)…</p>
        ) : (
          <p className="notice notice-error">
            No se pudieron leer los términos del protocolo: {params.state.message}
          </p>
        )}
        <button type="button" className="button" onClick={() => go({ kind: "list" })}>
          Volver a la lista
        </button>
      </section>
    );
  }

  if (view.kind === "treasuries") {
    return <TreasuriesPage provider={provider} network={network} wallet={wallet} onBack={() => go({ kind: "list" })} />;
  }

  if (view.kind === "detail") {
    return (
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

  return (
    <AgreementList
      reading={agreements.state}
      network={network}
      testToken={deployment.testToken}
      justOpened={justOpened}
      now={now}
      onCreate={() => go({ kind: "create" })}
      onTreasuries={() => go({ kind: "treasuries" })}
    />
  );
}
