import { useEffect, useMemo, useState } from "react";

import type { ChainProvider } from "./chain";
import type { Network, ProviderSettings } from "./config";
import { isMember, type Organization, ORGANIZATION_ROLES, type Role } from "./organizations";
import { hashOf } from "./routes";
import { type Treasury, useForeignFunds, useTreasuries } from "./useWallet";
import type { WalletState } from "./wallet";
import { t } from "./i18n";

const roles = (): Record<Role, { name: string; does: string }> => ({
  sponsor: {
    name: t({
      es: "Patrocinador",
      en: "Sponsor",
      pt: "Patrocinador",
      fr: "Sponsor",
      it: "Sponsor",
    }),
    does: t({
      es: "Reserva su parte desde la tesorería del patrocinador.",
      en: "Reserves its share from the sponsor's treasury.",
      pt: "Reserva sua parte a partir da tesouraria do patrocinador.",
      fr: "Réserve sa part depuis la trésorerie du sponsor.",
      it: "Riserva la propria quota dalla tesoreria dello sponsor.",
    }),
  },
  community: {
    name: t({
      es: "Comunidad",
      en: "Community",
      pt: "Comunidade",
      fr: "Communauté",
      it: "Comunità",
    }),
    does: t({
      es: "Reserva su parte desde la tesorería de la comunidad.",
      en: "Reserves its share from the community's treasury.",
      pt: "Reserva sua parte a partir da tesouraria da comunidade.",
      fr: "Réserve sa part depuis la trésorerie de la communauté.",
      it: "Riserva la propria quota dalla tesoreria della comunità.",
    }),
  },
  supplier: {
    name: t({
      es: "Proveedor",
      en: "Supplier",
      pt: "Fornecedor",
      fr: "Fournisseur",
      it: "Fornitore",
    }),
    does: t({
      es: "Cobra la factura completa cuando el acuerdo se liquida.",
      en: "Is paid the whole invoice when the agreement settles.",
      pt: "Recebe a fatura inteira quando o acordo é liquidado.",
      fr: "Est payé de toute la facture quand l'accord est réglé.",
      it: "Riceve l'intera fattura quando l'accordo viene liquidato.",
    }),
  },
});

const ROLE_KEY = "cofi.role";

const storedRole = (): Role | null => {
  const role = localStorage.getItem(ROLE_KEY);
  return role !== null && role in roles() ? (role as Role) : null;
};

/**
 * Who the person is in the agreements. The role is a choice; what it allows is
 * not: reserving needs a wallet that is a member of that role's treasury.
 */
export function RolePanel({
  state,
  network,
  provider,
  settings,
  organizations,
}: {
  state: Extract<WalletState, { kind: "connected" }>;
  network: Network;
  provider: ChainProvider;
  settings: ProviderSettings;
  organizations: Organization[];
}) {
  const { account, wallet, stale } = state;
  const foreign = useForeignFunds(provider, settings.kind, account.fundingTxs);
  const treasuries = useTreasuries(provider, organizations);
  const [chosen, setChosen] = useState<Role | null>(storedRole);

  // Until the person chooses, the only treasury the wallet belongs to decides.
  const memberOf = useMemo(
    () =>
      ORGANIZATION_ROLES.filter((role) => {
        const treasury = treasuries[role];
        return treasury?.kind === "ok" && isMember(treasury.rule, account.keyHashes);
      }),
    [treasuries, account.keyHashes],
  );
  const suggested = memberOf.length === 1 ? memberOf[0]! : null;
  // Only once every demo treasury was read: a wallet of the team is not told to make its own.
  const outsider =
    memberOf.length === 0 && ORGANIZATION_ROLES.every((role) => treasuries[role]?.kind === "ok");
  const role = chosen ?? suggested;

  useEffect(() => {
    if (chosen !== null) localStorage.setItem(ROLE_KEY, chosen);
  }, [chosen]);

  return (
    <section className="panel" aria-labelledby="role-title">
      <h1 id="role-title">{t({
        es: "Tu rol en los acuerdos",
        en: "Your role in the agreements",
        pt: "Seu papel nos acordos",
        fr: "Votre rôle dans les accords",
        it: "Il tuo ruolo negli accordi",
      })}</h1>
      {foreign && (
        <p className="notice notice-error" role="alert">
          {t({
            es: `La red ${network} no conoce los fondos de esta wallet. Puede estar en otra red de prueba: revisá que ${wallet.name} esté en ${network}.`,
            en: `The ${network} network does not know this wallet's funds. It may be on another test network: check that ${wallet.name} is on ${network}.`,
            pt: `A rede ${network} não conhece os fundos desta carteira. Ela pode estar em outra rede de teste: confira se ${wallet.name} está em ${network}.`,
            fr: `Le réseau ${network} ne connaît pas les fonds de ce portefeuille. Il est peut-être sur un autre réseau de test : vérifiez que ${wallet.name} est sur ${network}.`,
            it: `La rete ${network} non conosce i fondi di questo wallet. Potrebbe essere su un'altra rete di test: controlla che ${wallet.name} sia su ${network}.`,
          })}
        </p>
      )}
      {stale && (
        <p className="notice notice-warn" role="status">
          {t({
            es: `${wallet.name} dejó de responder. Desbloqueala para actualizar el saldo.`,
            en: `${wallet.name} stopped answering. Unlock it to update the balance.`,
            pt: `${wallet.name} parou de responder. Desbloqueie para atualizar o saldo.`,
            fr: `${wallet.name} ne répond plus. Déverrouillez-le pour mettre à jour le solde.`,
            it: `${wallet.name} ha smesso di rispondere. Sbloccalo per aggiornare il saldo.`,
          })}
        </p>
      )}
      <fieldset className="roles">
        <legend>{t({
          es: "Elegí cómo participás con esta wallet.",
          en: "Choose how you take part with this wallet.",
          pt: "Escolha como você participa com esta carteira.",
          fr: "Choisissez comment vous participez avec ce portefeuille.",
          it: "Scegli come partecipi con questo wallet.",
        })}</legend>
        {(Object.keys(roles()) as Role[]).map((option) => (
          <label key={option} className="role">
            <input
              type="radio"
              name="role"
              value={option}
              checked={role === option}
              onChange={() => setChosen(option)}
            />
            <span className="role-name">{roles()[option].name}</span>
            <span className="role-does">{roles()[option].does}</span>
            <RoleAccess
              role={option}
              treasury={option === "supplier" ? undefined : treasuries[option]}
              keyHashes={account.keyHashes}
            />
          </label>
        ))}
      </fieldset>
      {outsider && (
        <p className="setup-lead">
          {t({
            es: "Las tesorerías de la demo solo aceptan las firmas del equipo. Para recorrer un acuerdo completo con tu wallet,",
            en: "The demo's treasuries only accept the team's signatures. To run a whole agreement with your wallet,",
            pt: "As tesourarias da demo só aceitam as assinaturas da equipe. Para percorrer um acordo completo com sua carteira,",
            fr: "Les trésoreries de la démo n'acceptent que les signatures de l'équipe. Pour mener un accord complet avec votre portefeuille,",
            it: "Le tesorerie della demo accettano solo le firme del team. Per completare un accordo intero con il tuo wallet,",
          })}{" "}
          <a className="cell-link" href={hashOf({ kind: "treasuries" })}>
            {t({
              es: "creá tus tesorerías",
              en: "create your treasuries",
              pt: "crie suas tesourarias",
              fr: "créez vos trésoreries",
              it: "crea le tue tesorerie",
            })}
          </a>
          {t({
            es: ": con tu wallet como miembro.",
            en: ": with your wallet as a member.",
            pt: ": com sua carteira como membro.",
            fr: " : votre portefeuille en est membre.",
            it: ": con il tuo wallet come membro.",
          })}
        </p>
      )}
    </section>
  );
}

/** What the connected wallet can do in a role. */
function RoleAccess({
  role,
  treasury,
  keyHashes,
}: {
  role: Role;
  treasury: Treasury | undefined;
  keyHashes: string[];
}) {
  if (role === "supplier") return <span className="access">{t({
    es: "No necesita firmar nada.",
    en: "Needs to sign nothing.",
    pt: "Não precisa assinar nada.",
    fr: "N'a rien à signer.",
    it: "Non deve firmare nulla.",
  })}</span>;
  if (treasury === undefined) {
    return <span className="access">{t({
      es: "Todavía no hay una tesorería en esta red.",
      en: "There is no treasury on this network yet.",
      pt: "Ainda não há uma tesouraria nesta rede.",
      fr: "Pas encore de trésorerie sur ce réseau.",
      it: "Non c'è ancora una tesoreria su questa rete.",
    })}</span>;
  }
  if (treasury.kind === "loading") {
    return <span className="access">{t({
      es: "Verificando si tu wallet es miembro…",
      en: "Checking whether your wallet is a member…",
      pt: "Verificando se sua carteira é membro…",
      fr: "Vérification de l'appartenance de votre portefeuille…",
      it: "Verifica dell'appartenenza del tuo wallet…",
    })}</span>;
  }
  if (treasury.kind === "unreadable") {
    return (
      <span className="access">
        {t({
          es: "No se pudo leer la tesorería en la red. La app vuelve a probar sola.",
          en: "The treasury could not be read on the network. The app tries again by itself.",
          pt: "Não foi possível ler a tesouraria na rede. O app tenta de novo sozinho.",
          fr: "Impossible de lire la trésorerie sur le réseau. L'application réessaie toute seule.",
          it: "Impossibile leggere la tesoreria sulla rete. L'app riprova da sola.",
        })}
      </span>
    );
  }
  if (!isMember(treasury.rule, keyHashes)) {
    return (
      <span className="access access-no">
        {t({
          es: "Tu wallet no es miembro: no podés reservar.",
          en: "Your wallet is not a member: you cannot reserve.",
          pt: "Sua carteira não é membro: você não pode reservar.",
          fr: "Votre portefeuille n'est pas membre : vous ne pouvez pas réserver.",
          it: "Il tuo wallet non è membro: non puoi riservare.",
        })}
      </span>
    );
  }
  const others = treasury.rule.threshold - 1;
  return (
    <span className="access access-yes">
      {t({
        es: "Tu wallet es miembro: podés reservar",
        en: "Your wallet is a member: you can reserve",
        pt: "Sua carteira é membro: você pode reservar",
        fr: "Votre portefeuille est membre : vous pouvez réserver",
        it: "Il tuo wallet è membro: puoi riservare",
      })}
      {others > 0 &&
        t({
          es: ` con la firma de ${others} ${others === 1 ? "miembro" : "miembros"} más`,
          en: ` with the signature of ${others} more ${others === 1 ? "member" : "members"}`,
          pt: ` com a assinatura de mais ${others} ${others === 1 ? "membro" : "membros"}`,
          fr: ` avec la signature de ${others} ${others === 1 ? "autre membre" : "autres membres"}`,
          it: ` con la firma di altri ${others} ${others === 1 ? "membro" : "membri"}`,
        })}
      .
    </span>
  );
}
