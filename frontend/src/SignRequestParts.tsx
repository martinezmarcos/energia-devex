import { useId, useState } from "react";

import { FiatValue } from "./AdaPrice";
import { formatDate, shortKey, SigningLink } from "./AgreementDetail";
import { currencyInfo, formatAmount } from "./amounts";
import type { CofiDeployment } from "./deployment";
import { agreementView } from "./detailView";
import { t } from "./i18n";
import type { SigningRequest } from "./multisig";
import { type MergeResult, mergeLink, type OpenReview, type SigningPhase } from "./multisigReview";
import { addressToBech32 } from "./protocol/agreements";

// The pieces of the co-signer's screen (./SignRequest.tsx), for an order that
// passed every check.

const phaseText = (phase: SigningPhase): string =>
  ({
    checking: t({ es: "Verificando…", en: "Checking…", pt: "Verificando…", fr: "Vérification…", it: "Verifica…" }),
    signing: t({
      es: "Firmá en tu wallet…",
      en: "Sign in your wallet…",
      pt: "Assine na sua carteira…",
      fr: "Signez dans votre portefeuille…",
      it: "Firma nel tuo wallet…",
    }),
    sending: t({ es: "Enviando…", en: "Sending…", pt: "Enviando…", fr: "Envoi…", it: "Invio…" }),
  })[phase];

function refundAddress(review: OpenReview): string {
  try {
    return addressToBech32(review.agreement.datum.parties[review.summary.partyIx]!.refundTo, 0);
  } catch {
    return t({
      es: "dirección no estándar",
      en: "non-standard address",
      pt: "endereço fora do padrão",
      fr: "adresse non standard",
      it: "indirizzo non standard",
    });
  }
}

/** What the co-signer approves, in one paragraph and in figures. */
export function OrderTerms({
  review,
  deployment,
  keyHashes,
  now,
}: {
  review: OpenReview;
  deployment: CofiDeployment;
  /** The connected wallet's. */
  keyHashes: string[];
  now: number;
}) {
  const { summary, agreement, treasury } = review;
  const info = currencyInfo(summary.currency, deployment.testToken);
  const { name, letter } = agreementView(agreement.datum, deployment.treasuries, now).parties[summary.partyIx]!;
  const amount = formatAmount(summary.deposit, info);
  const id = summary.agreementId.slice(0, 8);
  return (
    <>
      {/* The refund goes to `refund_to` (spec §5.9); a review is never open if that is the treasury itself. */}
      <p className="agreements-sub">
        {t({
          es: `Al firmar autorizás que salgan ${amount} de esta tesorería hacia el acuerdo #${id}, para pagarle al proveedor cuando todas las partes hayan reservado. Si el acuerdo vence sin liquidarse, se devuelven completos, comisión incluida, a la dirección de devolución que fija el acuerdo, no a la tesorería.`,
          en: `By signing you authorise ${amount} to leave this treasury into agreement #${id}, to pay the supplier once every party has reserved. If the agreement expires without being settled, they are refunded in full, fee included, to the refund address the agreement sets, not to the treasury.`,
          pt: `Ao assinar, você autoriza que saiam ${amount} desta tesouraria para o acordo #${id}, para pagar o fornecedor quando todas as partes tiverem reservado. Se o acordo vencer sem ser liquidado, são devolvidos por inteiro, taxa incluída, ao endereço de devolução fixado no acordo, não à tesouraria.`,
          fr: `En signant, vous autorisez la sortie de ${amount} de cette trésorerie vers l'accord #${id}, pour payer le fournisseur quand toutes les parties auront réservé. Si l'accord expire sans être réglé, ils sont remboursés en entier, commission comprise, à l'adresse de remboursement fixée par l'accord, pas à la trésorerie.`,
          it: `Firmando autorizzi l'uscita di ${amount} da questa tesoreria verso l'accordo #${id}, per pagare il fornitore quando tutte le parti avranno riservato. Se l'accordo scade senza essere liquidato, vengono rimborsati per intero, commissione inclusa, all'indirizzo di rimborso fissato dall'accordo, non alla tesoreria.`,
        })}
      </p>
      <table className="preview-table">
        <tbody>
          <tr>
            <th scope="row">{t({
              es: "Parte de la factura",
              en: "Share of the invoice",
              pt: "Parte da fatura",
              fr: "Part de la facture",
              it: "Quota della fattura",
            })}</th>
            <td>{formatAmount(summary.amount, info)}</td>
          </tr>
          <tr>
            <th scope="row">{t({
              es: "Comisión del protocolo",
              en: "Protocol fee",
              pt: "Taxa do protocolo",
              fr: "Commission du protocole",
              it: "Commissione del protocollo",
            })}</th>
            <td>{formatAmount(summary.fee, info)}</td>
          </tr>
        </tbody>
        <tfoot>
          <tr>
            <th scope="row">{t({
              es: "Sale de la tesorería",
              en: "Leaves the treasury",
              pt: "Sai da tesouraria",
              fr: "Sort de la trésorerie",
              it: "Esce dalla tesoreria",
            })}</th>
            <td>
              <strong>{amount}</strong>
              <FiatValue quantity={summary.deposit} info={info} />
            </td>
          </tr>
        </tfoot>
      </table>
      <dl className="agreement-facts sign-facts">
        <div>
          <dt>{t({
            es: "Parte y tesorería que paga",
            en: "Party and paying treasury",
            pt: "Parte e tesouraria que paga",
            fr: "Partie et trésorerie qui paie",
            it: "Parte e tesoreria che paga",
          })}</dt>
          <dd>
            {letter} · {name} <code>{treasury.address}</code>
          </dd>
        </div>
        <div>
          <dt>{t({ es: "Proveedor", en: "Supplier", pt: "Fornecedor", fr: "Fournisseur", it: "Fornitore" })}</dt>
          <dd>
            <code>{summary.supplier}</code>
          </dd>
        </div>
        <div>
          <dt>{t({
            es: "Dirección de devolución",
            en: "Refund address",
            pt: "Endereço de devolução",
            fr: "Adresse de remboursement",
            it: "Indirizzo di rimborso",
          })}</dt>
          <dd>
            <code>{refundAddress(review)}</code>
          </dd>
        </div>
        <div>
          <dt>{t({
            es: "Huella SHA-256 de la factura",
            en: "SHA-256 fingerprint of the invoice",
            pt: "Impressão digital SHA-256 da fatura",
            fr: "Empreinte SHA-256 de la facture",
            it: "Impronta SHA-256 della fattura",
          })}</dt>
          <dd>
            <code>{summary.invoiceHash}</code>
          </dd>
        </div>
        <div>
          <dt>{t({
            es: "El acuerdo vence",
            en: "The agreement is due",
            pt: "O acordo vence",
            fr: "Échéance de l'accord",
            it: "L'accordo scade",
          })}</dt>
          <dd>{formatDate.format(summary.deadline)}</dd>
        </div>
        <div>
          <dt>{t({
            es: "Se puede firmar y enviar hasta",
            en: "It can be signed and sent until",
            pt: "Pode ser assinado e enviado até",
            fr: "Signature et envoi possibles jusqu'au",
            it: "Si può firmare e inviare fino al",
          })}</dt>
          <dd>{formatDate.format(summary.validUntil)}</dd>
        </div>
        <div>
          <dt>{t({
            es: "Quién controla la tesorería",
            en: "Who controls the treasury",
            pt: "Quem controla a tesouraria",
            fr: "Qui contrôle la trésorerie",
            it: "Chi controlla la tesoreria",
          })}</dt>
          <dd>
            <code title={treasury.admin.hash}>{shortKey(treasury.admin.hash)}</code>{" "}
            {keyHashes.includes(treasury.admin.hash) && (
              <strong>{t({ es: "(vos)", en: "(you)", pt: "(você)", fr: "(vous)", it: "(tu)" })} </strong>
            )}
            {t({
              es: "La regla de firmas decide quién puede reservar. Esta clave, la de administración, puede cerrar la tesorería y llevarse sus fondos sin las demás firmas.",
              en: "The signing rule decides who can reserve. This key, the admin one, can close the treasury and take its funds without the other signatures.",
              pt: "A regra de assinaturas decide quem pode reservar. Esta chave, a de administração, pode fechar a tesouraria e levar seus fundos sem as outras assinaturas.",
              fr: "La règle de signature décide qui peut réserver. Cette clé, celle d'administration, peut fermer la trésorerie et emporter ses fonds sans les autres signatures.",
              it: "La regola delle firme decide chi può riservare. Questa chiave, quella di amministrazione, può chiudere la tesoreria e prenderne i fondi senza le altre firme.",
            })}
          </dd>
        </div>
      </dl>
    </>
  );
}

/** Who must sign this order, and who has. */
export function SignatureList({
  titleId,
  review,
  keyHashes,
}: {
  titleId: string;
  review: OpenReview;
  keyHashes: string[];
}) {
  const { status, summary } = review;
  // Every one of them must sign: as many as the threshold in the app's links.
  const total = summary.requiredSigners.length;
  return (
    <>
      <h2 id={titleId} className="multisig-title">
        {t({
          es: `${status.signed.length} de ${total} firmas`,
          en: `${status.signed.length} of ${total} signatures`,
          pt: `${status.signed.length} de ${total} assinaturas`,
          fr: `${status.signed.length} signatures sur ${total}`,
          it: `${status.signed.length} firme su ${total}`,
        })}
      </h2>
      <ul className="sign-keys">
        {summary.requiredSigners.map((key) => (
          <li key={key}>
            <code className="multisig-key" title={key}>
              {shortKey(key)}
            </code>{" "}
            {keyHashes.includes(key) && (
              <strong>{t({ es: "(vos)", en: "(you)", pt: "(você)", fr: "(vous)", it: "(tu)" })} </strong>
            )}
            {status.signed.includes(key)
              ? t({ es: "firmó", en: "signed", pt: "assinou", fr: "a signé", it: "ha firmato" })
              : t({ es: "falta que firme", en: "still to sign", pt: "falta assinar", fr: "doit encore signer", it: "deve ancora firmare" })}
          </li>
        ))}
      </ul>
    </>
  );
}

/** What the connected wallet can do now, or why it cannot. */
export function SignerActions({
  review,
  walletName,
  link,
  justSigned,
  busy,
  settled,
  onSign,
  onSend,
}: {
  review: OpenReview;
  walletName: string;
  link: string;
  /** The wallet signed on this screen: the link is not the one it was sent. */
  justSigned: boolean;
  busy: SigningPhase | null;
  settled: boolean;
  onSign: (andSend: boolean) => void;
  onSend: () => void;
}) {
  const { status, access, completes } = review;
  const button = (label: string, onClick: () => void) => (
    <button type="button" className="button button-primary" disabled={busy !== null || !settled} onClick={onClick}>
      {busy === null ? label : phaseText(busy)}
    </button>
  );
  if (status.ready) {
    return (
      <>
        <p className="cell-note">{t({
          es: "Ya están todas las firmas. Falta enviar la reserva a la red, y puede hacerlo cualquiera que tenga este link.",
          en: "Every signature is in. The reserve only has to be sent to the network, and anyone with this link can do it.",
          pt: "Já estão todas as assinaturas. Falta enviar a reserva à rede, e qualquer pessoa com este link pode fazer isso.",
          fr: "Toutes les signatures y sont. Il reste à envoyer la réserve au réseau, ce que peut faire toute personne ayant ce lien.",
          it: "Ci sono tutte le firme. Manca solo inviare la riserva alla rete, e può farlo chiunque abbia questo link.",
        })}</p>
        {button(t({ es: "Enviar", en: "Send", pt: "Enviar", fr: "Envoyer", it: "Invia" }), onSend)}
        <SigningLink id="sign-link" url={link} />
      </>
    );
  }
  if (access.kind === "can-sign") {
    return (
      <>
        <p className="cell-note">
          {completes
            ? t({
              es: "La tuya es la última firma: al firmar, la reserva se envía a la red.",
              en: "Yours is the last signature: once you sign, the reserve is sent to the network.",
              pt: "A sua é a última assinatura: ao assinar, a reserva é enviada à rede.",
              fr: "La vôtre est la dernière signature : dès que vous signez, la réserve est envoyée au réseau.",
              it: "La tua è l'ultima firma: quando firmi, la riserva viene inviata alla rete.",
            })
            : t({
              es: "Después de la tuya faltan más firmas: al firmar no se envía nada, te damos un link nuevo para pasar.",
              en: "More signatures are needed after yours: signing sends nothing, you get a new link to pass on.",
              pt: "Depois da sua faltam mais assinaturas: ao assinar nada é enviado, você recebe um novo link para passar adiante.",
              fr: "D'autres signatures sont nécessaires après la vôtre : signer n'envoie rien, vous recevez un nouveau lien à transmettre.",
              it: "Dopo la tua servono altre firme: firmando non si invia nulla, ricevi un nuovo link da passare.",
            })}
        </p>
        {button(
          completes
            ? t({ es: "Firmar y enviar", en: "Sign and send", pt: "Assinar e enviar", fr: "Signer et envoyer", it: "Firma e invia" })
            : t({ es: "Firmar", en: "Sign", pt: "Assinar", fr: "Signer", it: "Firma" }),
          () => onSign(completes),
        )}
      </>
    );
  }
  if (access.kind === "signed" || access.kind === "initiator") {
    return (
      <>
        <p className="cell-note">
          {access.kind === "initiator"
            ? t({
              es: "Vos iniciaste esta reserva y ya la firmaste. Todavía no se envió nada.",
              en: "You started this reserve and have already signed it. Nothing has been sent yet.",
              pt: "Você iniciou esta reserva e já a assinou. Ainda não foi enviado nada.",
              fr: "Vous avez lancé cette réserve et l'avez déjà signée. Rien n'a encore été envoyé.",
              it: "Hai avviato tu questa riserva e l'hai già firmata. Non è stato ancora inviato nulla.",
            })
            : t({
              es: "Ya firmaste esta reserva. Todavía no se envió nada.",
              en: "You have already signed this reserve. Nothing has been sent yet.",
              pt: "Você já assinou esta reserva. Ainda não foi enviado nada.",
              fr: "Vous avez déjà signé cette réserve. Rien n'a encore été envoyé.",
              it: "Hai già firmato questa riserva. Non è stato ancora inviato nulla.",
            })}{" "}
          {justSigned
            ? t({
              es: "Pasale ESTE link nuevo a quien falta: el que te mandaron no tiene tu firma.",
              en: "Pass THIS new link on to whoever is missing: the one you were sent does not have your signature.",
              pt: "Passe ESTE novo link para quem falta: o que lhe enviaram não tem a sua assinatura.",
              fr: "Transmettez CE nouveau lien à ceux qui manquent : celui que vous avez reçu ne contient pas votre signature.",
              it: "Passa QUESTO nuovo link a chi manca: quello che hai ricevuto non ha la tua firma.",
            })
            : t({
              es: "Pasale este link a quien falta.",
              en: "Pass this link on to whoever is missing.",
              pt: "Passe este link para quem falta.",
              fr: "Transmettez ce lien à ceux qui manquent.",
              it: "Passa questo link a chi manca.",
            })}
        </p>
        <SigningLink id="sign-link" url={link} />
      </>
    );
  }
  return (
    <p className="cell-note">
      {access.kind === "no-wallet"
        ? t({
          es: "Conectá tu wallet para firmar. El pedido queda abierto en esta pantalla.",
          en: "Connect your wallet to sign. The request stays open on this screen.",
          pt: "Conecte sua carteira para assinar. O pedido continua aberto nesta tela.",
          fr: "Connectez votre portefeuille pour signer. La demande reste ouverte sur cet écran.",
          it: "Collega il tuo wallet per firmare. La richiesta resta aperta in questa schermata.",
        })
        : access.kind === "not-chosen"
          ? t({
            es: `La cuenta de ${walletName} es miembro de esta tesorería, pero quien inició el pedido eligió a otros para firmarlo: tienen que firmar los de la lista.`,
            en: `${walletName}'s account is a member of this treasury, but whoever started the request chose others to sign it: the ones listed must sign.`,
            pt: `A conta de ${walletName} é membro desta tesouraria, mas quem iniciou o pedido escolheu outros para assiná-lo: quem está na lista precisa assinar.`,
            fr: `Le compte de ${walletName} est membre de cette trésorerie, mais la personne qui a lancé la demande a choisi d'autres signataires : ceux de la liste doivent signer.`,
            it: `L'account di ${walletName} è membro di questa tesoreria, ma chi ha avviato la richiesta ha scelto altri per firmarla: devono firmare quelli dell'elenco.`,
          })
          : t({
            es: `La cuenta de ${walletName} no es miembro de esta tesorería, así que no puede firmar. Si sos miembro con otra cuenta, cambiala en la wallet.`,
            en: `${walletName}'s account is not a member of this treasury, so it cannot sign. If you are a member with another account, switch to it in the wallet.`,
            pt: `A conta de ${walletName} não é membro desta tesouraria, então não pode assinar. Se você é membro com outra conta, troque na carteira.`,
            fr: `Le compte de ${walletName} n'est pas membre de cette trésorerie et ne peut donc pas signer. Si vous êtes membre avec un autre compte, changez-en dans le portefeuille.`,
            it: `L'account di ${walletName} non è membro di questa tesoreria, quindi non può firmare. Se sei membro con un altro account, cambialo nel wallet.`,
          })}
    </p>
  );
}

function mergeText(result: MergeResult): string {
  if (result.kind === "merged") {
    return t({
      es: "Se sumaron las firmas de ese link.",
      en: "That link's signatures were added.",
      pt: "As assinaturas desse link foram somadas.",
      fr: "Les signatures de ce lien ont été ajoutées.",
      it: "Le firme di quel link sono state aggiunte.",
    });
  }
  if (result.kind === "nothing-new") {
    return t({
      es: "Ese link no tiene ninguna firma que falte acá.",
      en: "That link has no signature missing here.",
      pt: "Esse link não tem nenhuma assinatura que falte aqui.",
      fr: "Ce lien ne contient aucune signature manquante ici.",
      it: "Quel link non ha nessuna firma che manchi qui.",
    });
  }
  if (result.reason === "other-order") {
    return t({
      es: "Ese link es de otro pedido: sus firmas no sirven para este.",
      en: "That link is for another request: its signatures do not work for this one.",
      pt: "Esse link é de outro pedido: as assinaturas dele não servem para este.",
      fr: "Ce lien concerne une autre demande : ses signatures ne valent pas pour celle-ci.",
      it: "Quel link è di un'altra richiesta: le sue firme non valgono per questa.",
    });
  }
  return t({
    es: "Ese link está incompleto, dañado o es de otra red o versión. Copialo de nuevo entero.",
    en: "That link is incomplete, damaged, or for another network or version. Copy all of it again.",
    pt: "Esse link está incompleto, danificado ou é de outra rede ou versão. Copie-o inteiro de novo.",
    fr: "Ce lien est incomplet, endommagé, ou d'un autre réseau ou d'une autre version. Copiez-le à nouveau en entier.",
    it: "Quel link è incompleto, danneggiato o di un'altra rete o versione. Copialo di nuovo per intero.",
  });
}

/** Two people may sign the same link separately: add the other one's signatures. */
export function MergeLink({
  request,
  payerKeys,
  disabled,
  onMerged,
}: {
  request: SigningRequest;
  payerKeys: string[];
  disabled: boolean;
  onMerged: (request: SigningRequest, payload: string) => void;
}) {
  const id = useId();
  const [text, setText] = useState("");
  const [result, setResult] = useState<MergeResult | null>(null);
  const merge = async () => {
    const merged = await mergeLink(request, text, payerKeys);
    setResult(merged);
    if (merged.kind === "merged") {
      setText("");
      onMerged(merged.request, merged.payload);
    }
  };
  return (
    <>
      <label className="cell-note" htmlFor={id}>
        {t({
          es: "¿Tenés otro link con firmas? Pegalo acá",
          en: "Have another link with signatures? Paste it here",
          pt: "Tem outro link com assinaturas? Cole aqui",
          fr: "Vous avez un autre lien avec des signatures ? Collez-le ici",
          it: "Hai un altro link con firme? Incollalo qui",
        })}
      </label>
      <div className="multisig-link">
        <input
          id={id}
          className="input input-mono"
          autoComplete="off"
          disabled={disabled}
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            setResult(null);
          }}
        />
        <button type="button" className="button" disabled={disabled || text.trim() === ""} onClick={() => void merge()}>
          {t({
            es: "Sumar firmas",
            en: "Add signatures",
            pt: "Somar assinaturas",
            fr: "Ajouter les signatures",
            it: "Aggiungi firme",
          })}
        </button>
      </div>
      {result !== null && (
        <p className={`notice ${result.kind === "error" ? "notice-error" : "notice-ok"}`} role="status">
          {mergeText(result)}
        </p>
      )}
    </>
  );
}
