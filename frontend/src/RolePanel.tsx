import { useEffect, useMemo, useState } from "react";

import type { ChainProvider } from "./chain";
import type { Network, ProviderSettings } from "./config";
import { isMember, type Organization, ORGANIZATION_ROLES, type Role } from "./organizations";
import { hashOf } from "./routes";
import { type Treasury, useForeignFunds, useTreasuries } from "./useWallet";
import type { WalletState } from "./wallet";

const ROLES: Record<Role, { name: string; does: string }> = {
  sponsor: { name: "Patrocinador", does: "Reserva su parte desde la tesorería del patrocinador." },
  community: { name: "Comunidad", does: "Reserva su parte desde la tesorería de la comunidad." },
  supplier: { name: "Proveedor", does: "Cobra la factura completa cuando el acuerdo se liquida." },
};

const ROLE_KEY = "cofi.role";

const storedRole = (): Role | null => {
  const role = localStorage.getItem(ROLE_KEY);
  return role !== null && role in ROLES ? (role as Role) : null;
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
      <h1 id="role-title">Tu rol en los acuerdos</h1>
      {foreign && (
        <p className="notice notice-error" role="alert">
          La red {network} no conoce los fondos de esta wallet. Puede estar en otra red de prueba: revisá que{" "}
          {wallet.name} esté en {network}.
        </p>
      )}
      {stale && (
        <p className="notice notice-warn" role="status">
          {wallet.name} dejó de responder. Desbloqueala para actualizar el saldo.
        </p>
      )}
      <fieldset className="roles">
        <legend>Elegí cómo participás con esta wallet.</legend>
        {(Object.keys(ROLES) as Role[]).map((option) => (
          <label key={option} className="role">
            <input
              type="radio"
              name="role"
              value={option}
              checked={role === option}
              onChange={() => setChosen(option)}
            />
            <span className="role-name">{ROLES[option].name}</span>
            <span className="role-does">{ROLES[option].does}</span>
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
          Las tesorerías de la demo solo aceptan las firmas del equipo. Para recorrer un acuerdo completo con tu
          wallet,{" "}
          <a className="cell-link" href={hashOf({ kind: "treasuries" })}>
            creá tus tesorerías
          </a>
          : quedás como su único miembro.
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
  if (role === "supplier") return <span className="access">No necesita firmar nada.</span>;
  if (treasury === undefined) return <span className="access">Todavía no hay una tesorería en esta red.</span>;
  if (treasury.kind === "loading") return <span className="access">Verificando si tu wallet es miembro…</span>;
  if (treasury.kind === "unreadable") {
    return <span className="access">No se pudo leer la tesorería en la red. La app vuelve a probar sola.</span>;
  }
  if (!isMember(treasury.rule, keyHashes)) {
    return <span className="access access-no">Tu wallet no es miembro: no podés reservar.</span>;
  }
  const others = treasury.rule.threshold - 1;
  return (
    <span className="access access-yes">
      Tu wallet es miembro: podés reservar
      {others > 0 && ` con la firma de ${others} ${others === 1 ? "miembro" : "miembros"} más`}.
    </span>
  );
}
