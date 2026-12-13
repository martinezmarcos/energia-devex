import { shortKey } from "./AgreementDetail";
import { Field } from "./Field";
import type { TreasuryRule } from "./organizations";
import { MAX_MEMBERS } from "./treasuryMembers";
import { CopyAddress } from "./WalletMenu";
import { t } from "./i18n";

// The treasuries screen's part on signers: the form's optional co-signers, the
// connected wallet's address to be one, and a treasury's rule on its row.

/** "2 de 3 firmas". */
export const ruleLabel = ({ members, threshold }: TreasuryRule): string =>
  t({
    es: `${threshold} de ${members.length} ${members.length === 1 ? "firma" : "firmas"}`,
    en: `${threshold} of ${members.length} ${members.length === 1 ? "signature" : "signatures"}`,
    pt: `${threshold} de ${members.length} ${members.length === 1 ? "assinatura" : "assinaturas"}`,
    fr: `${threshold} ${threshold === 1 ? "signature" : "signatures"} sur ${members.length}`,
    it: `${threshold} ${threshold === 1 ? "firma" : "firme"} su ${members.length}`,
  });

/** A treasury's rule as the chain holds it. */
export function TreasuryRuleNote({ rule, keyHashes }: { rule: TreasuryRule; keyHashes: string[] }) {
  return (
    <span className="cell-note treasury-rule">
      {t({
        es: `${ruleLabel(rule)} para reservar`,
        en: `${ruleLabel(rule)} to reserve`,
        pt: `${ruleLabel(rule)} para reservar`,
        fr: `${ruleLabel(rule)} pour réserver\u00a0`,
        it: `${ruleLabel(rule)} per riservare`,
      })}
      :{" "}
      {rule.members.map((key) => (
        <span key={key}>
          <code className="multisig-key" title={key}>
            {shortKey(key)}
          </code>
          {keyHashes.includes(key) && t({ es: " (vos)", en: " (you)", pt: " (você)", fr: " (vous)", it: " (tu)" })}{" "}
        </span>
      ))}
    </span>
  );
}

/** What to give whoever wants this wallet among a treasury's signers. */
export function SignerAddress({ address }: { address: string }) {
  return (
    <div className="signer-address">
      <p>
        <strong>{t({
          es: "Tu dirección de firmante",
          en: "Your signer address",
          pt: "Seu endereço de signatário",
          fr: "Votre adresse de signataire",
          it: "Il tuo indirizzo di firmatario",
        })}</strong>
        <span className="cell-note">{t({
          es: "Pasásela a quien quiera sumarte como firmante de su tesorería.",
          en: "Give it to whoever wants to add you as a signer of their treasury.",
          pt: "Passe-o a quem quiser incluir você como signatário da tesouraria dele.",
          fr: "Donnez-la à qui veut vous ajouter comme signataire de sa trésorerie.",
          it: "Passalo a chi vuole aggiungerti come firmatario della sua tesoreria.",
        })}</span>
      </p>
      <code className="multisig-key">{address}</code>
      <CopyAddress text={address} />
    </div>
  );
}

/** The optional co-signers of a new treasury: their addresses and how many must sign. */
export function CoSignersField({
  rows,
  threshold,
  problems,
  disabled,
  onRows,
  onThreshold,
}: {
  rows: string[];
  threshold: number;
  /** One per row; null when it is fine or not to be shown yet. */
  problems: (string | null)[];
  disabled: boolean;
  onRows: (rows: string[]) => void;
  onThreshold: (threshold: number) => void;
}) {
  const total = rows.length + 1;
  return (
    <div className="co-signers">
      <p className="cell-note">
        {t({
          es: "Vos sos siempre el primer miembro. Pedile a cada persona su «dirección de firmante»: la ve en esta misma pantalla al conectar su wallet. Otra dirección que esa wallet no le muestre a la app no le va a permitir firmar.",
          en: "You are always the first member. Ask each person for their “signer address”: they see it on this same screen when they connect their wallet. Another address, which that wallet does not show the app, will not let them sign.",
          pt: "Você é sempre o primeiro membro. Peça a cada pessoa o “endereço de signatário” dela: ela o vê nesta mesma tela ao conectar a carteira. Outro endereço, que essa carteira não mostre ao app, não permitirá que ela assine.",
          fr: "Vous êtes toujours le premier membre. Demandez à chaque personne son « adresse de signataire » : elle la voit sur ce même écran en connectant son portefeuille. Une autre adresse, que ce portefeuille ne montre pas à l'application, ne lui permettra pas de signer.",
          it: "Tu sei sempre il primo membro. Chiedi a ogni persona il suo «indirizzo di firmatario»: lo vede in questa stessa schermata collegando il suo wallet. Un altro indirizzo, che quel wallet non mostra all'app, non le permetterà di firmare.",
        })}
      </p>
      {rows.map((row, i) => (
        <div className="co-signer" key={i}>
          <Field
            label={`${t({ es: "Firmante", en: "Signer", pt: "Signatário", fr: "Signataire", it: "Firmatario" })} ${i + 2}`}
            error={problems[i] ?? undefined}
          >
            {(id, describedBy) => (
              <input
                id={id}
                aria-describedby={describedBy}
                className="input input-mono"
                value={row}
                placeholder="addr_test1…"
                spellCheck={false}
                autoComplete="off"
                disabled={disabled}
                onChange={(e) => onRows(rows.map((r, j) => (j === i ? e.target.value : r)))}
              />
            )}
          </Field>
          {rows.length > 1 && (
            <button
              type="button"
              className="link-button"
              disabled={disabled}
              onClick={() => onRows(rows.filter((_, j) => j !== i))}
            >
              {t({ es: "Quitar", en: "Remove", pt: "Remover", fr: "Retirer", it: "Rimuovi" })}
            </button>
          )}
        </div>
      ))}
      {total < MAX_MEMBERS ? (
        <button type="button" className="button" disabled={disabled} onClick={() => onRows([...rows, ""])}>
          {t({
            es: "Agregar firmante",
            en: "Add signer",
            pt: "Adicionar signatário",
            fr: "Ajouter un signataire",
            it: "Aggiungi firmatario",
          })}
        </button>
      ) : (
        <p className="cell-note">
          {t({
            es: `Hasta ${MAX_MEMBERS} miembros: con más, las firmas podrían no entrar en una transacción.`,
            en: `Up to ${MAX_MEMBERS} members: with more, the signatures might not fit in one transaction.`,
            pt: `Até ${MAX_MEMBERS} membros: com mais, as assinaturas poderiam não caber em uma transação.`,
            fr: `${MAX_MEMBERS} membres au maximum : au-delà, les signatures pourraient ne pas tenir dans une transaction.`,
            it: `Al massimo ${MAX_MEMBERS} membri: con di più, le firme potrebbero non entrare in una transazione.`,
          })}
        </p>
      )}
      <Field
        label={t({
          es: "Firmas necesarias",
          en: "Signatures needed",
          pt: "Assinaturas necessárias",
          fr: "Signatures nécessaires",
          it: "Firme necessarie",
        })}
        hint={
          threshold === total
            ? t({
              es: "Tienen que firmar todos: si uno pierde su wallet, la tesorería no puede reservar.",
              en: "Everyone has to sign: if one loses their wallet, the treasury cannot reserve.",
              pt: "Todos têm que assinar: se um perder a carteira, a tesouraria não pode reservar.",
              fr: "Tout le monde doit signer : si l'un perd son portefeuille, la trésorerie ne peut plus réserver.",
              it: "Devono firmare tutti: se uno perde il suo wallet, la tesoreria non può riservare.",
            })
            : threshold === 1
              ? t({
                es: "Con una sola firma, cualquier miembro puede reservar por su cuenta.",
                en: "With a single signature, any member can reserve on their own.",
                pt: "Com uma só assinatura, qualquer membro pode reservar por conta própria.",
                fr: "Avec une seule signature, n'importe quel membre peut réserver seul.",
                it: "Con una sola firma, qualsiasi membro può riservare da solo.",
              })
              : undefined
        }
      >
        {(id, describedBy) => (
          <select
            id={id}
            aria-describedby={describedBy}
            className="input"
            value={threshold}
            disabled={disabled}
            onChange={(e) => onThreshold(Number(e.target.value))}
          >
            {Array.from({ length: total }, (_, i) => i + 1).map((m) => (
              <option key={m} value={m}>
                {t({
                  es: `${m} de ${total}`,
                  en: `${m} of ${total}`,
                  pt: `${m} de ${total}`,
                  fr: `${m} sur ${total}`,
                  it: `${m} su ${total}`,
                })}
              </option>
            ))}
          </select>
        )}
      </Field>
      <div className="notice notice-warn">
        <strong>{t({
          es: "Antes de ponerle fondos",
          en: "Before you put funds in it",
          pt: "Antes de colocar fundos nela",
          fr: "Avant d'y mettre des fonds",
          it: "Prima di metterci dei fondi",
        })}</strong>
        <ul>
          <li>{t({
            es: "Quien la crea conserva el control: con su sola clave los contratos le permiten cambiar los miembros y las firmas necesarias, o cerrar la tesorería y llevarse todo. Las firmas múltiples no protegen a los demás de vos.",
            en: "Whoever creates it keeps control: with their key alone the contracts let them change the members and the signatures needed, or close the treasury and take everything. Several signatures do not protect the others from you.",
            pt: "Quem a cria mantém o controle: só com a própria chave, os contratos permitem mudar os membros e as assinaturas necessárias, ou fechar a tesouraria e levar tudo. As assinaturas múltiplas não protegem os outros de você.",
            fr: "La personne qui la crée garde le contrôle : avec sa seule clé, les contrats lui permettent de changer les membres et les signatures nécessaires, ou de fermer la trésorerie et de tout emporter. Les signatures multiples ne protègent pas les autres de vous.",
            it: "Chi la crea mantiene il controllo: con la sua sola chiave i contratti gli permettono di cambiare i membri e le firme necessarie, o di chiudere la tesoreria e prendersi tutto. Le firme multiple non proteggono gli altri da te.",
          })}</li>
          <li>{t({
            es: "En confi los fondos solo salen para reservar en un acuerdo: no hay un botón para retirarlos.",
            en: "In confi the funds only leave to reserve in an agreement: there is no button to withdraw them.",
            pt: "No confi os fundos só saem para reservar em um acordo: não há um botão para retirá-los.",
            fr: "Dans confi, les fonds ne sortent que pour réserver dans un accord : il n'y a pas de bouton pour les retirer.",
            it: "In confi i fondi escono solo per riservare in un accordo: non c'è un pulsante per ritirarli.",
          })}</li>
          <li>{t({
            es: "Si un acuerdo vence, lo reservado no vuelve a la tesorería: va a la dirección de devolución del acuerdo, que por defecto es la tuya.",
            en: "If an agreement expires, what was reserved does not return to the treasury: it goes to the agreement's refund address, yours by default.",
            pt: "Se um acordo vencer, o valor reservado não volta para a tesouraria: vai para o endereço de devolução do acordo, que por padrão é o seu.",
            fr: "Si un accord expire, la somme réservée ne revient pas à la trésorerie : elle va à l'adresse de remboursement de l'accord, la vôtre par défaut.",
            it: "Se un accordo scade, quanto riservato non torna alla tesoreria: va all'indirizzo di rimborso dell'accordo, che di norma è il tuo.",
          })}</li>
        </ul>
      </div>
    </div>
  );
}
