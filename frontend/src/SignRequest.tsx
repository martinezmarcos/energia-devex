import type { IFetcher } from "@meshsdk/core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { type ChainProvider, describeChainError } from "./chain";
import { chainNow } from "./cofiActions";
import { describeTxError, explorerTxUrl, httpStatus, nextReadDelay } from "./cofiChain";
import type { Network, ProviderSettings } from "./config";
import type { CofiDeployment } from "./deployment";
import { agreementView, isContention } from "./detailView";
import { t } from "./i18n";
import { InvoiceCheck } from "./InvoiceCheck";
import { encodeRequest, type SigningRequest } from "./multisig";
import {
  type Blocked,
  type OrderFacts,
  type OrderProblemCode,
  type OrderReview,
  type OrderSource,
  type OrderStale,
  readLink,
  readOrder,
  reviewOrder,
  type SigningPhase,
  signOrder,
  submitOrder,
} from "./multisigReview";
import { browserStorage, dropOrder, keepOrder, recoverOrder } from "./pendingSignatures";
import { type Agreement, type CofiScript, partyLetter } from "./protocol/agreements";
import { signingUrl } from "./routes";
import { MergeLink, OrderTerms, SignatureList, SignerActions } from "./SignRequestParts";
import type { Reading } from "./useCofi";
import { walletStore } from "./useWallet";
import type { WalletState } from "./wallet";

// `#/firmar/<payload>`: what a treasury's co-signer sees (SCRUM-57). Every
// figure comes from the chain or from the transaction checked against it
// (./multisigReview.ts), never from the link. The payload lives in the URL:
// signing or merging replaces it there, so a reload keeps the signatures.

type Props = {
  payload: string;
  list: Reading<Agreement[]>;
  deployment: CofiDeployment;
  script: CofiScript;
  fetcher: Pick<IFetcher, "fetchAddressUTxOs">;
  provider: ChainProvider;
  settings: ProviderSettings;
  providerName: string;
  network: Network;
  wallet: WalletState;
  now: number;
  /** Put the same order with more signatures in the URL. */
  onReplace: (payload: string) => void;
  onOpen: (agreementId: string) => void;
  onBack: () => void;
  onChanged: () => void;
};

export function SignRequest(props: Props) {
  const { payload, network, onBack } = props;
  const link = useMemo(() => readLink(payload, network), [payload, network]);
  return (
    <section className="panel detail" aria-labelledby="sign-title">
      <div className="agreements-head">
        <button type="button" className="button" onClick={onBack}>
          ← {t({ es: "Acuerdos", en: "Agreements", pt: "Acordos", fr: "Accords", it: "Accordi" })}
        </button>
      </div>
      <h1 id="sign-title">{t({
        es: "Pedido de firma",
        en: "Signing request",
        pt: "Pedido de assinatura",
        fr: "Demande de signature",
        it: "Richiesta di firma",
      })}</h1>
      {link.ok ? (
        // Signatures do not change the id: the state below lasts while the
        // same order gathers them, and starts over for another one.
        <Order key={link.txId} {...props} request={link.request} txId={link.txId} />
      ) : (
        <p className="notice notice-error">{linkProblem(link.reason, network)}</p>
      )}
    </section>
  );
}

function linkProblem(reason: "damaged" | "version" | "network", network: Network): string {
  switch (reason) {
    case "network":
      return t({
        es: `Este link es de otra red. Esta app trabaja en ${network}.`,
        en: `This link is for another network. This app works on ${network}.`,
        pt: `Este link é de outra rede. Este app funciona na ${network}.`,
        fr: `Ce lien concerne un autre réseau. Cette application fonctionne sur ${network}.`,
        it: `Questo link è di un'altra rete. Questa app funziona su ${network}.`,
      });
    case "version":
      return t({
        es: "Este link se hizo con otra versión de la app. Recargá la página o pedí uno nuevo.",
        en: "This link was made with another version of the app. Reload the page or ask for a new one.",
        pt: "Este link foi feito com outra versão do app. Recarregue a página ou peça um novo.",
        fr: "Ce lien a été créé avec une autre version de l'application. Rechargez la page ou demandez-en un nouveau.",
        it: "Questo link è stato creato con un'altra versione dell'app. Ricarica la pagina o chiedine uno nuovo.",
      });
    case "damaged":
      return t({
        es: "Este link está incompleto o dañado. Pedile a quien te lo mandó que lo copie de nuevo.",
        en: "This link is incomplete or damaged. Ask whoever sent it to copy it again.",
        pt: "Este link está incompleto ou danificado. Peça a quem o enviou que o copie de novo.",
        fr: "Ce lien est incomplet ou endommagé. Demandez à la personne qui l'a envoyé de le copier à nouveau.",
        it: "Questo link è incompleto o danneggiato. Chiedi a chi l'ha mandato di copiarlo di nuovo.",
      });
  }
}

function staleText(reason: OrderStale): string {
  switch (reason) {
    case "closed":
      return t({
        es: "Este acuerdo ya no está activo en la red: se liquidó, se devolvió o no existe. No hay nada que firmar.",
        en: "This agreement is no longer live on the network: it was settled, refunded or does not exist. There is nothing to sign.",
        pt: "Este acordo não está mais ativo na rede: foi liquidado, devolvido ou não existe. Não há nada para assinar.",
        fr: "Cet accord n'est plus actif sur le réseau : il a été réglé, remboursé ou n'existe pas. Il n'y a rien à signer.",
        it: "Questo accordo non è più attivo sulla rete: è stato liquidato, rimborsato o non esiste. Non c'è nulla da firmare.",
      });
    case "expired":
      return t({
        es: "Se terminó el plazo para firmar y enviar esta reserva. Pedile a quien la inició que genere un link nuevo.",
        en: "The time to sign and send this reserve has ended. Ask whoever started it to make a new link.",
        pt: "O prazo para assinar e enviar esta reserva terminou. Peça a quem a iniciou que gere um novo link.",
        fr: "Le délai pour signer et envoyer cette réserve est écoulé. Demandez à la personne qui l'a lancée de créer un nouveau lien.",
        it: "Il tempo per firmare e inviare questa riserva è scaduto. Chiedi a chi l'ha avviata di generare un nuovo link.",
      });
    case "agreement-changed":
      return t({
        es: "El acuerdo cambió desde que se hizo este link (otra parte reservó), así que ya no sirve. Pedile a quien lo inició que genere uno nuevo.",
        en: "The agreement changed since this link was made (another party reserved), so it no longer works. Ask whoever started it to make a new one.",
        pt: "O acordo mudou desde que este link foi feito (outra parte reservou), então ele não serve mais. Peça a quem o iniciou que gere um novo.",
        fr: "L'accord a changé depuis la création de ce lien (une autre partie a réservé) : il ne fonctionne plus. Demandez à la personne qui l'a lancé d'en créer un nouveau.",
        it: "L'accordo è cambiato da quando è stato creato questo link (un'altra parte ha riservato), quindi non funziona più. Chiedi a chi l'ha avviato di generarne uno nuovo.",
      });
    case "treasury-changed":
      return t({
        es: "La tesorería cambió desde que se hizo este link (su saldo o sus reglas), así que ya no sirve. Pedile a quien lo inició que genere uno nuevo.",
        en: "The treasury changed since this link was made (its balance or its rules), so it no longer works. Ask whoever started it to make a new one.",
        pt: "A tesouraria mudou desde que este link foi feito (o saldo ou as regras), então ele não serve mais. Peça a quem o iniciou que gere um novo.",
        fr: "La trésorerie a changé depuis la création de ce lien (son solde ou ses règles) : il ne fonctionne plus. Demandez à la personne qui l'a lancé d'en créer un nouveau.",
        it: "La tesoreria è cambiata da quando è stato creato questo link (il saldo o le regole), quindi non funziona più. Chiedi a chi l'ha avviato di generarne uno nuovo.",
      });
    case "payer-moved":
      return t({
        es: "Quien inició esta reserva ya usó los fondos con los que iba a pagar la comisión de la red, así que el link no sirve más. Pedile que genere uno nuevo.",
        en: "Whoever started this reserve has already used the funds meant to pay the network fee, so the link no longer works. Ask them to make a new one.",
        pt: "Quem iniciou esta reserva já usou os fundos com que pagaria a taxa da rede, então o link não serve mais. Peça que gere um novo.",
        fr: "La personne qui a lancé cette réserve a déjà utilisé les fonds prévus pour les frais de réseau : le lien ne fonctionne plus. Demandez-lui d'en créer un nouveau.",
        it: "Chi ha avviato questa riserva ha già usato i fondi con cui avrebbe pagato la commissione di rete, quindi il link non funziona più. Chiedigli di generarne uno nuovo.",
      });
  }
}

function refusedText(problems: OrderProblemCode[]): string {
  if (problems.includes("own-funds")) {
    return t({
      es: "Esta transacción gastaría fondos de tu propia wallet, y firmar como miembro nunca hace eso.",
      en: "This transaction would spend funds from your own wallet, which signing as a member never does.",
      pt: "Esta transação gastaria fundos da sua própria carteira, e assinar como membro nunca faz isso.",
      fr: "Cette transaction dépenserait des fonds de votre propre portefeuille, ce que signer en tant que membre ne fait jamais.",
      it: "Questa transazione spenderebbe fondi del tuo wallet, e firmare come membro non lo fa mai.",
    });
  }
  if (problems.includes("treasury")) {
    return t({
      es: "No se pudo comprobar que la tesorería de este acuerdo sea una Smart Wallet que la app conoce.",
      en: "It could not be verified that this agreement's treasury is a Smart Wallet the app knows.",
      pt: "Não foi possível comprovar que a tesouraria deste acordo é uma Smart Wallet que o app conhece.",
      fr: "Impossible de vérifier que la trésorerie de cet accord est une Smart Wallet connue de l'application.",
      it: "Non è stato possibile verificare che la tesoreria di questo accordo sia una Smart Wallet nota all'app.",
    });
  }
  if (problems.includes("refund-address")) {
    return t({
      es: "Si este acuerdo vence, la devolución iría a una dirección de la que no se puede recuperar.",
      en: "If this agreement expires, the refund would go to an address it cannot be recovered from.",
      pt: "Se este acordo vencer, a devolução iria para um endereço do qual não pode ser recuperada.",
      fr: "Si cet accord expire, le remboursement irait à une adresse d'où il ne peut pas être récupéré.",
      it: "Se questo accordo scade, il rimborso andrebbe a un indirizzo da cui non si può recuperare.",
    });
  }
  if (problems.includes("signatures") || problems.includes("payer-unsigned")) {
    return t({
      es: "Las firmas que trae este link no son válidas o falta la de quien lo inició.",
      en: "The signatures in this link are not valid, or the one of whoever started it is missing.",
      pt: "As assinaturas deste link não são válidas ou falta a de quem o iniciou.",
      fr: "Les signatures de ce lien ne sont pas valides, ou celle de la personne qui l'a lancé manque.",
      it: "Le firme di questo link non sono valide, o manca quella di chi l'ha avviato.",
    });
  }
  return t({
    es: "La transacción de este link no hace exactamente lo que fija el acuerdo.",
    en: "This link's transaction does not do exactly what the agreement sets.",
    pt: "A transação deste link não faz exatamente o que o acordo fixa.",
    fr: "La transaction de ce lien ne fait pas exactement ce que prévoit l'accord.",
    it: "La transazione di questo link non fa esattamente ciò che l'accordo stabilisce.",
  });
}

/** What failed, kept apart from its words so that they follow the language. */
type Problem = { during: "sign" | "send"; error: unknown } | { during: "check" };

function problemText(problem: Problem, walletName: string): string {
  if (problem.during === "check") {
    return t({
      es: "Algo cambió desde que se abrió esta pantalla, así que no se envió nada. Abajo está el estado actual.",
      en: "Something changed since this screen was opened, so nothing was sent. The current state is below.",
      pt: "Algo mudou desde que esta tela foi aberta, então nada foi enviado. Abaixo está o estado atual.",
      fr: "Quelque chose a changé depuis l'ouverture de cet écran : rien n'a été envoyé. L'état actuel est ci-dessous.",
      it: "Qualcosa è cambiato da quando è stata aperta questa schermata, quindi non è stato inviato nulla. Sotto c'è lo stato attuale.",
    });
  }
  const { error, during } = problem;
  if (during === "sign") {
    const failed = t({
      es: "No se pudo firmar",
      en: "It could not be signed",
      pt: "Não foi possível assinar",
      fr: "La signature a échoué",
      it: "Non è stato possibile firmare",
    });
    return describeTxError(error, walletName, { failed, lowFunds: `${failed}.` });
  }
  const what = isContention(error)
    ? t({
      es: "La red no la aceptó porque algo se movió antes: alguien ya envió esta misma reserva, otra parte reservó o quien la inició usó sus fondos. Se vuelve a leer el estado.",
      en: "The network did not accept it because something moved first: someone already sent this same reserve, another party reserved, or whoever started it used their funds. The state is being read again.",
      pt: "A rede não a aceitou porque algo mudou antes: alguém já enviou esta mesma reserva, outra parte reservou ou quem a iniciou usou seus fundos. O estado está sendo lido de novo.",
      fr: "Le réseau ne l'a pas acceptée car quelque chose a bougé avant : quelqu'un a déjà envoyé cette même réserve, une autre partie a réservé, ou la personne qui l'a lancée a utilisé ses fonds. L'état est relu.",
      it: "La rete non l'ha accettata perché qualcosa si è mosso prima: qualcuno ha già inviato questa stessa riserva, un'altra parte ha riservato, o chi l'ha avviata ha usato i suoi fondi. Lo stato viene riletto.",
    })
    : describeTxError(error, walletName, {
      failed: t({
        es: "No se pudo enviar la reserva",
        en: "The reserve could not be sent",
        pt: "Não foi possível enviar a reserva",
        fr: "Impossible d'envoyer la réserve",
        it: "Impossibile inviare la riserva",
      }),
      lowFunds: t({
        es: "La red rechazó la reserva por falta de fondos.",
        en: "The network rejected the reserve for lack of funds.",
        pt: "A rede rejeitou a reserva por falta de fundos.",
        fr: "Le réseau a rejeté la réserve, faute de fonds.",
        it: "La rete ha rifiutato la riserva per mancanza di fondi.",
      }),
    });
  return `${what} ${t({
    es: "Las firmas no se pierden: siguen en el link de esta página.",
    en: "The signatures are not lost: they are still in this page's link.",
    pt: "As assinaturas não se perdem: continuam no link desta página.",
    fr: "Les signatures ne sont pas perdues : elles restent dans le lien de cette page.",
    it: "Le firme non vanno perse: restano nel link di questa pagina.",
  })}`;
}

type Facts =
  | { kind: "loading" }
  | { kind: "ok"; value: OrderFacts }
  | { kind: "error"; error: unknown };

const outRef = (agreement: Agreement) => `${agreement.utxo.input.txHash}#${agreement.utxo.input.outputIndex}`;

function Order({
  request,
  txId,
  payload,
  list,
  deployment,
  script,
  fetcher,
  provider,
  settings,
  providerName,
  network,
  wallet,
  now,
  onReplace,
  onOpen,
  onChanged,
}: Props & { request: SigningRequest; txId: string }) {
  const source = useMemo(
    (): OrderSource => ({
      network,
      cofi: script,
      fetcher,
      outputs: provider,
      submitter: provider,
      now: () => chainNow({ provider, providerKind: settings.kind }),
    }),
    [network, script, fetcher, provider, settings.kind],
  );
  const connected = wallet.kind === "connected" ? wallet : null;
  const keys = connected?.account.keyHashes.join() ?? null;

  const [facts, setFacts] = useState<Facts>({ kind: "loading" });
  const [reviewed, setReviewed] = useState<{ review: OrderReview; tx: string; keys: string | null } | null>(null);
  const [busy, setBusy] = useState<SigningPhase | null>(null);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [sent, setSent] = useState(false);
  const [justSigned, setJustSigned] = useState(false);
  // One action at a time, whatever the clicks: the state shows a render late.
  const acting = useRef(false);

  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // Signatures this browser holds for the order and its link does not: one
  // given after leaving the screen, for instance.
  const storage = useMemo(browserStorage, []);
  const replace = useRef(onReplace);
  replace.current = onReplace;
  useEffect(() => {
    let active = true;
    void recoverOrder(storage, request).then((found) => {
      if (active && found.tx !== request.tx) replace.current(encodeRequest(found));
    });
    return () => {
      active = false;
    };
  }, [storage, request]);

  // The order is read when the screen opens, when the agreement moves and
  // after a failure: signing and sending read it again by themselves. What is
  // read depends on the transaction's body only, so not on new signatures.
  const [turn, setTurn] = useState(0);
  const readAgain = useCallback(() => setTurn((n) => n + 1), []);
  const failures = useRef(0);
  const latest = useRef(request);
  latest.current = request;
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    readOrder(source, latest.current).then(
      (value) => {
        if (!active) return;
        failures.current = 0;
        setFacts({ kind: "ok", value });
      },
      (error: unknown) => {
        if (!active) return;
        // A failed read does not erase the last good one.
        setFacts((was) => (was.kind === "ok" ? was : { kind: "error", error }));
        timer = setTimeout(readAgain, nextReadDelay(++failures.current));
      },
    );
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [source, turn, readAgain]);

  const live =
    list.kind === "ok" ? list.value.find((a) => a.datum.agreementId === request.agreementId) : undefined;
  const liveRef = list.kind !== "ok" ? null : live === undefined ? "closed" : outRef(live);
  const seenRef = useRef<string | null>(null);
  useEffect(() => {
    if (liveRef === null || liveRef === seenRef.current) return;
    if (seenRef.current !== null) readAgain();
    seenRef.current = liveRef;
  }, [liveRef, readAgain]);

  useEffect(() => {
    if (facts.kind !== "ok") return;
    let active = true;
    void reviewOrder(network, request, facts.value, keys === null ? null : keys.split(",")).then((review) => {
      if (active) setReviewed({ review, tx: request.tx, keys });
    });
    return () => {
      active = false;
    };
  }, [facts, network, request, keys]);

  // Not when it is only stale: a provider that lags may say so for a moment.
  const landed = reviewed?.review.kind === "done";
  useEffect(() => {
    if (landed) dropOrder(storage, txId);
  }, [landed, storage, txId]);

  // A sent order is confirmed once the chain shows the party's reserve. One
  // the network refused for a race may be this same order, sent by another.
  const watching = sent || (problem?.during === "send" && isContention(problem.error));
  useEffect(() => {
    if (!watching || landed) return;
    const timers = [8_000, 20_000, 40_000, 80_000].map((ms) =>
      setTimeout(() => {
        onChanged();
        readAgain();
      }, ms),
    );
    return () => timers.forEach(clearTimeout);
  }, [watching, landed, onChanged, readAgain]);

  const blocked = (result: Blocked) => {
    setFacts({ kind: "ok", value: result.facts });
    if (result.review.kind !== "done") setProblem({ during: "check" });
    // The wallet's account may be what changed.
    void walletStore.refresh();
    onChanged();
  };

  const send = async (order: SigningRequest) => {
    try {
      const result = await submitOrder(source, order, setBusy);
      if (result.kind === "blocked") return blocked(result);
      setSent(true);
      onChanged();
    } catch (error) {
      setProblem({ during: "send", error });
      onChanged();
      readAgain();
    }
  };

  const act = async (work: () => Promise<void>) => {
    if (acting.current) return;
    acting.current = true;
    setProblem(null);
    setBusy("checking");
    try {
      await work();
    } finally {
      acting.current = false;
      setBusy(null);
    }
  };

  const sign = (andSend: boolean) =>
    act(async () => {
      if (connected === null) return;
      let signed: SigningRequest;
      let ready: boolean;
      try {
        const result = await signOrder(source, request, connected.api, setBusy);
        if (result.kind === "blocked") return blocked(result);
        signed = result.request;
        ready = result.status.ready;
        // Kept before anything is sent: a failure loses no signature. Once
        // the person has left this screen the URL is another's, and opening
        // the link again recovers it from this browser.
        await keepOrder(storage, signed, Date.now());
        if (mounted.current) onReplace(result.payload);
        setJustSigned(true);
      } catch (error) {
        setProblem({ during: "sign", error });
        // It may have been locked, or have changed accounts.
        void walletStore.refresh();
        return;
      }
      // Only what the button said: otherwise sending is the person's next step.
      if (andSend && ready) await send(signed);
    });

  const seeAgreement = (
    <button type="button" className="button" onClick={() => onOpen(request.agreementId)}>
      {t({ es: "Ver el acuerdo", en: "See the agreement", pt: "Ver o acordo", fr: "Voir l'accord", it: "Vedi l'accordo" })}
    </button>
  );
  const explorer = (
    <a href={explorerTxUrl(network, txId)} target="_blank" rel="noreferrer">
      {t({
        es: "ver en el explorador",
        en: "see it in the explorer",
        pt: "ver no explorador",
        fr: "la voir dans l'explorateur",
        it: "vedila nell'explorer",
      })}
    </a>
  );
  const race = problem?.during === "check" || (problem?.during === "send" && isContention(problem.error));
  const alert = problem !== null && (
    <p className={`notice ${race ? "notice-warn" : "notice-error"}`} role="alert">
      {problemText(problem, connected?.wallet.name ?? "Wallet")}
    </p>
  );

  if (facts.kind === "error") {
    const { error } = facts;
    return (
      <>
        <p className="notice notice-error" role="alert">
          {t({
            es: "No se pudo leer el acuerdo de la red, así que todavía no se puede firmar:",
            en: "The agreement could not be read from the network, so it cannot be signed yet:",
            pt: "Não foi possível ler o acordo da rede, então ainda não dá para assinar:",
            fr: "Impossible de lire l'accord sur le réseau ; il n'est pas encore possible de signer :",
            it: "Non è stato possibile leggere l'accordo dalla rete, quindi non si può ancora firmare:",
          })}{" "}
          {error instanceof Error && httpStatus(error) === undefined
            ? error.message
            : describeChainError(error, providerName)}
        </p>
        <div className="detail-actions">
          <button type="button" className="button" onClick={readAgain}>
            {t({ es: "Reintentar", en: "Try again", pt: "Tentar de novo", fr: "Réessayer", it: "Riprova" })}
          </button>
        </div>
      </>
    );
  }
  if (reviewed === null) {
    return (
      <p className="agreements-sub">{t({
        es: "Verificando el pedido contra la red…",
        en: "Checking the request against the network…",
        pt: "Verificando o pedido contra a rede…",
        fr: "Vérification de la demande auprès du réseau…",
        it: "Verifica della richiesta sulla rete…",
      })}</p>
    );
  }

  const { review } = reviewed;
  if (review.kind === "done") {
    const { name } = agreementView(review.agreement.datum, deployment.treasuries, now).parties[request.partyIx]!;
    const letter = partyLetter(request.partyIx);
    return (
      <>
        <p className="notice notice-ok" role="status">
          {t({
            es: `La parte ${letter} (${name}) ya está reservada. No hace falta firmar nada más.`,
            en: `Party ${letter} (${name}) is already reserved. There is nothing more to sign.`,
            pt: `A parte ${letter} (${name}) já está reservada. Não é preciso assinar mais nada.`,
            fr: `La partie ${letter} (${name}) est déjà réservée. Il n'y a plus rien à signer.`,
            it: `La parte ${letter} (${name}) è già riservata. Non serve firmare altro.`,
          })}
          {(sent || review.txHash !== undefined) && <> {t({
            es: "La transacción:",
            en: "The transaction:",
            pt: "A transação:",
            fr: "La transaction :",
            it: "La transazione:",
          })} {explorer}.</>}
        </p>
        <div className="detail-actions">{seeAgreement}</div>
      </>
    );
  }

  // The clock here only takes the button away early; the chain's decides.
  const stale: OrderStale | null =
    review.kind === "stale"
      ? review.reason
      : review.kind === "open" && review.summary.validUntil <= now
        ? "expired"
        : null;
  // Once sent, the funds it spends go away a moment before the reserve shows.
  if (sent && (stale === null || stale === "payer-moved" || stale === "treasury-changed")) {
    return (
      <>
        <p className="notice notice-ok" role="status">
          {t({
            es: "Reserva enviada. Confirmando en la red (suele tardar menos de un minuto):",
            en: "Reserve sent. Confirming on the network (usually under a minute):",
            pt: "Reserva enviada. Confirmando na rede (costuma levar menos de um minuto):",
            fr: "Réserve envoyée. Confirmation sur le réseau en cours (moins d'une minute en général) :",
            it: "Riserva inviata. Conferma sulla rete in corso (di solito meno di un minuto):",
          })}{" "}
          {explorer}.
        </p>
        <div className="detail-actions">{seeAgreement}</div>
      </>
    );
  }
  if (stale !== null) {
    return (
      <>
        {alert}
        <p className="notice notice-warn" role="status">
          {staleText(stale)}
          {sent && <> {explorer}.</>}
        </p>
        <div className="detail-actions">{seeAgreement}</div>
      </>
    );
  }
  if (review.kind !== "open") {
    const problems = review.kind === "refused" ? review.problems : [];
    return (
      <>
        {alert}
        <div className="notice notice-error" role="alert">
          <strong>{t({
            es: "No firmes este pedido.",
            en: "Do not sign this request.",
            pt: "Não assine este pedido.",
            fr: "Ne signez pas cette demande.",
            it: "Non firmare questa richiesta.",
          })}</strong>{" "}
          {refusedText(problems)}
          <span className="cell-note">
            {t({
              es: "Hablá con quien te lo mandó. Detalle técnico:",
              en: "Talk to whoever sent it to you. Technical detail:",
              pt: "Fale com quem o enviou. Detalhe técnico:",
              fr: "Parlez-en à la personne qui vous l'a envoyée. Détail technique :",
              it: "Parlane con chi te l'ha mandata. Dettaglio tecnico:",
            })}{" "}
            <code>{problems.join(", ")}</code>
          </span>
        </div>
        <div className="detail-actions">{seeAgreement}</div>
      </>
    );
  }

  return (
    <>
      <OrderTerms
        review={review}
        deployment={deployment}
        keyHashes={connected?.account.keyHashes ?? []}
        now={now}
      />
      <section className="detail-actions multisig" aria-labelledby="sign-progress">
        <SignatureList titleId="sign-progress" review={review} keyHashes={connected?.account.keyHashes ?? []} />
        <SignerActions
          review={review}
          walletName={connected?.wallet.name ?? ""}
          link={signingUrl(window.location, payload)}
          justSigned={justSigned}
          busy={busy}
          // Not while the review shown is of an older link or another account.
          settled={reviewed.tx === request.tx && reviewed.keys === keys}
          onSign={(andSend) => void sign(andSend)}
          onSend={() => void act(() => send(request))}
        />
        {/* Below the button: it goes on the next click, and must not move what is under the pointer. */}
        {alert}
        {review.status.threshold > 2 && !review.status.ready && (
          <MergeLink
            request={request}
            payerKeys={review.summary.payerKeyHashes}
            disabled={busy !== null}
            onMerged={(merged, mergedPayload) => {
              void keepOrder(storage, merged, Date.now());
              onReplace(mergedPayload);
            }}
          />
        )}
        {seeAgreement}
      </section>
      <InvoiceCheck expected={review.summary.invoiceHash} />
    </>
  );
}
