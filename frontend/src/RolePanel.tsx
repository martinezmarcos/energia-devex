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
    name: t("Patrocinador", "Sponsor"),
    does: t("Reserva su parte desde la tesorería del patrocinador.", "Reserves its share from the sponsor's treasury."),
  },
  community: {
    name: t("Comunidad", "Community"),
    does: t("Reserva su parte desde la tesorería de la comunidad.", "Reserves its share from the community's treasury."),
  },
  supplier: {
    name: t("Proveedor", "Supplier"),
    does: t("Cobra la factura completa cuando el acuerdo se liquida.", "Is paid the whole invoice when the agreement settles."),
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
      <h1 id="role-title">{t("Tu rol en los acuerdos", "Your role in the agreements")}</h1>
      {foreign && (
        <p className="notice notice-error" role="alert">
          {t(
            `La red ${network} no conoce los fondos de esta wallet. Puede estar en otra red de prueba: revisá que ${wallet.name} esté en ${network}.`,
            `The ${network} network does not know this wallet's funds. It may be on another test network: check that ${wallet.name} is on ${network}.`,
          )}
        </p>
      )}
      {stale && (
        <p className="notice notice-warn" role="status">
          {t(
            `${wallet.name} dejó de responder. Desbloqueala para actualizar el saldo.`,
            `${wallet.name} stopped answering. Unlock it to update the balance.`,
          )}
        </p>
      )}
      <fieldset className="roles">
        <legend>{t("Elegí cómo participás con esta wallet.", "Choose how you take part with this wallet.")}</legend>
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
          {t(
            "Las tesorerías de la demo solo aceptan las firmas del equipo. Para recorrer un acuerdo completo con tu wallet,",
            "The demo's treasuries only accept the team's signatures. To run a whole agreement with your wallet,",
          )}{" "}
          <a className="cell-link" href={hashOf({ kind: "treasuries" })}>
            {t("creá tus tesorerías", "create your treasuries")}
          </a>
          {t(": quedás como su único miembro.", ": you are their only member.")}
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
  if (role === "supplier") return <span className="access">{t("No necesita firmar nada.", "Needs to sign nothing.")}</span>;
  if (treasury === undefined) {
    return <span className="access">{t("Todavía no hay una tesorería en esta red.", "There is no treasury on this network yet.")}</span>;
  }
  if (treasury.kind === "loading") {
    return <span className="access">{t("Verificando si tu wallet es miembro…", "Checking whether your wallet is a member…")}</span>;
  }
  if (treasury.kind === "unreadable") {
    return (
      <span className="access">
        {t(
          "No se pudo leer la tesorería en la red. La app vuelve a probar sola.",
          "The treasury could not be read on the network. The app tries again by itself.",
        )}
      </span>
    );
  }
  if (!isMember(treasury.rule, keyHashes)) {
    return (
      <span className="access access-no">
        {t("Tu wallet no es miembro: no podés reservar.", "Your wallet is not a member: you cannot reserve.")}
      </span>
    );
  }
  const others = treasury.rule.threshold - 1;
  return (
    <span className="access access-yes">
      {t("Tu wallet es miembro: podés reservar", "Your wallet is a member: you can reserve")}
      {others > 0 &&
        t(
          ` con la firma de ${others} ${others === 1 ? "miembro" : "miembros"} más`,
          ` with the signature of ${others} more ${others === 1 ? "member" : "members"}`,
        )}
      .
    </span>
  );
}
