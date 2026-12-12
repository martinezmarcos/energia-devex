import { useEffect, useRef } from "react";
import { currencyInfo, formatAmount } from "./amounts";
import type { DemoTreasury, TestToken } from "./deployment";
import { agreementView, formatCountdown } from "./detailView";
import { featuredAgreement, heroFigures } from "./heroFigures";
import { PartsRing } from "./PartsRing";
import type { Agreement } from "./protocol/agreements";
import { hashOf } from "./routes";
import type { Reading } from "./useCofi";
import { numberFormat, t } from "./i18n";

const whole = { format: (value: number | bigint) => numberFormat().format(value) };

/**
 * The opening of the home page: what cofi does, the two ways in, and one live
 * agreement drawn as the ring its parties complete. Then the live figures and
 * how an agreement goes, in the same ring.
 */
export function Hero({
  reading,
  now,
  treasuries,
  testToken,
  onCreate,
  onTreasuries,
}: {
  reading: Reading<Agreement[]>;
  now: number;
  treasuries: DemoTreasury[];
  testToken: TestToken | undefined;
  onCreate: (() => void) | null;
  onTreasuries: () => void;
}) {
  const agreements = reading.kind === "ok" ? reading.value : [];
  const figures = reading.kind === "ok" ? heroFigures(agreements, now) : null;
  const featured = featuredAgreement(agreements, now);
  const stepsRef = useInView<HTMLOListElement>();

  return (
    <>
      <section className="hero" aria-labelledby="hero-title">
        <div className="hero-copy">
          <h1 id="hero-title" className="hero-title">
            {t({
              es: "Una factura, pagada entre varias instituciones.",
              en: "One invoice, paid by several institutions.",
              pt: "Uma fatura, paga entre várias instituições.",
              fr: "Une facture, payée à plusieurs institutions.",
              it: "Una fattura, pagata da più istituzioni.",
            })}
          </h1>
          <p className="hero-lead">
            {t({
              es: "Cada organización reserva su parte desde su tesorería. Cuando el círculo se completa, el proveedor cobra todo; si vence antes, cada una recupera lo suyo. Lo garantiza un contrato en Cardano, no un intermediario.",
              en: "Each organization reserves its share from its treasury. When the circle closes, the supplier is paid in full; if the deadline comes first, each one gets its share back. A contract on Cardano guarantees it, not an intermediary.",
              pt: "Cada organização reserva sua parte a partir da própria tesouraria. Quando o círculo se completa, o fornecedor recebe tudo; se vencer antes, cada uma recupera o que é seu. Quem garante é um contrato na Cardano, não um intermediário.",
              fr: "Chaque organisation réserve sa part depuis sa trésorerie. Quand le cercle est complet, le fournisseur est payé en entier ; si l'échéance arrive avant, chacune récupère la sienne. C'est un contrat sur Cardano qui le garantit, pas un intermédiaire.",
              it: "Ogni organizzazione riserva la propria quota dalla sua tesoreria. Quando il cerchio si chiude, il fornitore riceve tutto; se la scadenza arriva prima, ognuna recupera la propria. Lo garantisce un contratto su Cardano, non un intermediario.",
            })}
          </p>
          <div className="hero-actions">
            {onCreate !== null && (
              <button type="button" className="button button-primary button-large" onClick={onCreate}>
                {t({
                  es: "Nuevo acuerdo",
                  en: "New agreement",
                  pt: "Novo acordo",
                  fr: "Nouvel accord",
                  it: "Nuovo accordo",
                })}
              </button>
            )}
            <button type="button" className="button button-large" onClick={onTreasuries}>
              {t({
                es: "Tus tesorerías",
                en: "Your treasuries",
                pt: "Suas tesourarias",
                fr: "Vos trésoreries",
                it: "Le tue tesorerie",
              })}
            </button>
          </div>
        </div>
        <FeaturedRing
          agreement={featured}
          now={now}
          treasuries={treasuries}
          testToken={testToken}
          loading={reading.kind === "loading"}
        />
      </section>

      <dl className="figures" aria-live="polite" aria-busy={figures === null}>
        <div>
          <dt>{t({
            es: "Acuerdos vivos",
            en: "Live agreements",
            pt: "Acordos ativos",
            fr: "Accords en cours",
            it: "Accordi attivi",
          })}</dt>
          <dd><Counted value={figures?.live} /></dd>
        </div>
        <div>
          <dt>{t({
            es: "ADA en facturas abiertas",
            en: "ADA in open invoices",
            pt: "ADA em faturas abertas",
            fr: "ADA en factures ouvertes",
            it: "ADA in fatture aperte",
          })}</dt>
          <dd><Counted value={figures?.invoiced} /></dd>
        </div>
        <div>
          <dt>{t({
            es: "ADA ya reservados",
            en: "ADA already reserved",
            pt: "ADA já reservados",
            fr: "ADA déjà réservés",
            it: "ADA già riservati",
          })}</dt>
          <dd><Counted value={figures?.reserved} /></dd>
        </div>
        <div>
          <dt>{t({
            es: "Listos para pagar",
            en: "Ready to pay",
            pt: "Prontos para pagar",
            fr: "Prêts à payer",
            it: "Pronti da pagare",
          })}</dt>
          <dd><Counted value={figures?.ready} /></dd>
        </div>
      </dl>

      <section className="how-band" id="como-funciona" aria-labelledby="how-title">
        <h2 id="how-title" className="visually-hidden">
          {t({
            es: "Cómo funciona",
            en: "How it works",
            pt: "Como funciona",
            fr: "Fonctionnement",
            it: "Come funziona",
          })}
        </h2>
        <ol className="how" ref={stepsRef}>
          <li>
            <PartsRing size={44} thickness={16} gap={10} parts={STEP_RINGS[0]!} />
            <h3>{t({
              es: "Abrir",
              en: "Open",
              pt: "Abrir",
              fr: "Ouvrir",
              it: "Aprire",
            })}</h3>
            <p>
              {t({
                es: "Se cargan la factura y la parte de cada tesorería. El PDF no se sube: solo viaja su huella.",
                en: "The invoice and each treasury's share are entered. The PDF is not uploaded: only its fingerprint travels.",
                pt: "A fatura e a parte de cada tesouraria são cadastradas. O PDF não é enviado: só viaja sua impressão digital.",
                fr: "On saisit la facture et la part de chaque trésorerie. Le PDF n'est pas envoyé : seule son empreinte circule.",
                it: "Si inseriscono la fattura e la quota di ogni tesoreria. Il PDF non viene caricato: viaggia solo la sua impronta.",
              })}
            </p>
          </li>
          <li>
            <PartsRing size={44} thickness={16} gap={10} parts={STEP_RINGS[1]!} />
            <h3>{t({
              es: "Reservar",
              en: "Reserve",
              pt: "Reservar",
              fr: "Réserver",
              it: "Riserva",
            })}</h3>
            <p>
              {t({
                es: "Cada organización firma su parte. El dinero queda en el contrato, a la vista de todas.",
                en: "Each organization signs for its share. The money stays in the contract, in plain view of all.",
                pt: "Cada organização assina sua parte. O dinheiro fica no contrato, à vista de todas.",
                fr: "Chaque organisation signe pour sa part. L'argent reste dans le contrat, au vu de toutes.",
                it: "Ogni organizzazione firma la propria quota. Il denaro resta nel contratto, sotto gli occhi di tutte.",
              })}
            </p>
          </li>
          <li>
            <PartsRing size={44} thickness={16} gap={10} parts={STEP_RINGS[2]!} />
            <h3>{t({
              es: "Pagar o devolver",
              en: "Pay or refund",
              pt: "Pagar ou devolver",
              fr: "Payer ou rembourser",
              it: "Pagare o rimborsare",
            })}</h3>
            <p>
              {t({
                es: "Completo, el proveedor cobra. Vencido, cada una recupera su reserva. Cualquiera puede ejecutarlo.",
                en: "Complete, the supplier is paid. Past the deadline, each one gets its reserve back. Anyone can run it.",
                pt: "Completo, o fornecedor recebe. Vencido, cada uma recupera sua reserva. Qualquer um pode executá-lo.",
                fr: "Complet, le fournisseur est payé. Échu, chacune récupère sa réserve. N'importe qui peut l'exécuter.",
                it: "Completo, il fornitore viene pagato. Scaduto, ognuna recupera la propria riserva. Chiunque può eseguirlo.",
              })}
            </p>
          </li>
        </ol>
      </section>
    </>
  );
}

const STEP_RINGS = [
  [
    { weight: 6n, done: false },
    { weight: 3n, done: false },
    { weight: 2n, done: false },
  ],
  [
    { weight: 6n, done: true },
    { weight: 3n, done: false },
    { weight: 2n, done: false },
  ],
  [
    { weight: 6n, done: true },
    { weight: 3n, done: true },
    { weight: 2n, done: true },
  ],
];

/** Marks the element with `is-in` the first time most of it is on screen. */
function useInView<T extends Element>() {
  const ref = useRef<T>(null);
  useEffect(() => {
    const el = ref.current;
    if (el === null) return;
    if (typeof IntersectionObserver !== "function") {
      el.classList.add("is-in");
      return;
    }
    const seen = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) {
          el.classList.add("is-in");
          seen.disconnect();
        }
      },
      { threshold: 0.6 },
    );
    seen.observe(el);
    return () => seen.disconnect();
  }, []);
  return ref;
}

/** Announce only the final figure, not the temporary frames. */
function Counted({ value }: { value: number | bigint | undefined }) {
  const counter = useRef<HTMLSpanElement>(null);
  const played = useRef(false);
  useEffect(() => {
    const element = counter.current;
    if (!element || value === undefined || played.current) return;
    const reduced = matchMedia("(prefers-reduced-motion: reduce)");
    if (reduced.matches) {
      played.current = true;
      return;
    }
    const target = BigInt(value);
    const start = performance.now() + 1550;
    let frame = 0;
    function update(now: number) {
      const t = reduced.matches ? 1 : Math.min(1, Math.max(0, (now - start) / 900));
      const progress = BigInt(Math.round(1000 * (1 - (1 - t) ** 3)));
      element!.textContent = whole.format(target * progress / 1000n);
      if (t < 1) frame = requestAnimationFrame(update);
      else played.current = true;
    }
    element.textContent = "0";
    const timer = window.setTimeout(() => { frame = requestAnimationFrame(update); }, 1550);
    return () => {
      clearTimeout(timer);
      cancelAnimationFrame(frame);
    };
  }, [value]);

  if (value === undefined) return "–";
  return (
    <>
      <span className="visually-hidden">{whole.format(value)}</span>
      <span aria-hidden="true" ref={counter}>{whole.format(value)}</span>
    </>
  );
}

/** Where each party's label sits around the ring, in party order. */
const CHIP_SPOTS = ["chip-spot-1", "chip-spot-2", "chip-spot-3", "chip-spot-4"];

/** One live agreement as its ring, labelled with its parties and its time left. */
function FeaturedRing({
  agreement,
  now,
  treasuries,
  testToken,
  loading,
}: {
  agreement: Agreement | undefined;
  now: number;
  treasuries: DemoTreasury[];
  testToken: TestToken | undefined;
  loading: boolean;
}) {
  if (agreement === undefined) {
    // While the agreements are being read, only the bare track: the ring draws
    // itself in once, when there is something to draw.
    return (
      <div className="hero-ring">
        <PartsRing size={420} thickness={11} gap={2.5} animate={!loading} parts={loading ? [] : STEP_RINGS[1]!}>
          <span className="ring-figure">{loading ? "…" : "0"}</span>
          <span className="ring-caption">
            {loading
              ? t({
                es: "leyendo los acuerdos",
                en: "reading the agreements",
                pt: "lendo os acordos",
                fr: "lecture des accords",
                it: "lettura degli accordi",
              })
              : t({
                es: "acuerdos vivos: abrí el primero",
                en: "live agreements: open the first one",
                pt: "acordos ativos: abra o primeiro",
                fr: "accords en cours : ouvrez le premier",
                it: "accordi attivi: apri il primo",
              })}
          </span>
        </PartsRing>
      </div>
    );
  }
  const { datum } = agreement;
  const view = agreementView(datum, treasuries, now);
  const info = currencyInfo(datum.currency, testToken);
  const live = view.remainingMs > 0;
  return (
    <a
      className="hero-ring"
      href={hashOf({ kind: "detail", agreementId: datum.agreementId })}
      aria-label={t({
        es: `Acuerdo #${datum.agreementId.slice(0, 8)}: ${formatAmount(view.reserved, info)} de ${formatAmount(view.total, info)} reservados. Ver el acuerdo.`,
        en: `Agreement #${datum.agreementId.slice(0, 8)}: ${formatAmount(view.reserved, info)} of ${formatAmount(view.total, info)} reserved. See the agreement.`,
        pt: `Acordo #${datum.agreementId.slice(0, 8)}: ${formatAmount(view.reserved, info)} de ${formatAmount(view.total, info)} reservados. Ver o acordo.`,
        fr: `Accord #${datum.agreementId.slice(0, 8)} : ${formatAmount(view.reserved, info)} sur ${formatAmount(view.total, info)} réservés. Voir l'accord.`,
        it: `Accordo #${datum.agreementId.slice(0, 8)}: ${formatAmount(view.reserved, info)} di ${formatAmount(view.total, info)} riservati. Vedi l'accordo.`,
      })}
    >
      <PartsRing
        size={420}
        thickness={11}
        gap={2.5}
        animate
        parts={view.parties.map((p) => ({ weight: p.amount, done: p.deposited }))}
      >
        <span className="ring-figure">{formatAmount(view.reserved, { ...info, label: "" }).trim()}</span>
        <span className="ring-caption">
          {t({
            es: `de ${formatAmount(view.total, info)} reservados`,
            en: `of ${formatAmount(view.total, info)} reserved`,
            pt: `de ${formatAmount(view.total, info)} reservados`,
            fr: `sur ${formatAmount(view.total, info)} réservés`,
            it: `di ${formatAmount(view.total, info)} riservati`,
          })}
        </span>
      </PartsRing>
      {view.parties.slice(0, CHIP_SPOTS.length).map((party) => (
        <span key={party.index} className={`chip ${CHIP_SPOTS[party.index]}`} aria-hidden="true">
          <i className={`swatch party-${party.index}`}>{party.letter}</i>
          <span>
            <b>{party.name}</b>
            {formatAmount(party.amount, info)}, {party.deposited ? t({
              es: "reservado",
              en: "reserved",
              pt: "reservado",
              fr: "réservé",
              it: "riservato",
            }) : t({
              es: "pendiente",
              en: "pending",
              pt: "pendente",
              fr: "en attente",
              it: "in attesa",
            })}
          </span>
        </span>
      ))}
      <span className="chip chip-time" aria-hidden="true">
        <span>
          <b className="chip-clock">{live ? formatCountdown(view.remainingMs) : t({
            es: "vencido",
            en: "expired",
            pt: "vencido",
            fr: "échu",
            it: "scaduto",
          })}</b>
          {live ? t({
            es: "para el vencimiento",
            en: "until the deadline",
            pt: "até o vencimento",
            fr: "avant l'échéance",
            it: "alla scadenza",
          }) : t({
            es: "se devuelve lo reservado",
            en: "the reserves are refunded",
            pt: "as reservas são devolvidas",
            fr: "les réserves sont remboursées",
            it: "le riserve vengono rimborsate",
          })}
        </span>
      </span>
    </a>
  );
}
