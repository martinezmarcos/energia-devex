import { useEffect, useRef, useState } from "react";

import {
  adaToFiat,
  type AdaQuote,
  FIATS,
  fiatName,
  formatFiat,
  setFiat,
  useAdaQuote,
  useFiat,
} from "./fiat";
import type { CurrencyInfo } from "./amounts";
import { t } from "./i18n";
import { useDismiss } from "./useDismiss";

/** The time of the moment, every few seconds while `active`, so "hace 2 min" keeps up. */
function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 5_000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

/** "hace 40 s", "hace 3 min", "hace 2 h". */
function ago(time: number, now: number): string {
  const seconds = Math.max(0, Math.round((now - time) / 1000));
  const unit =
    seconds < 60 ? `${seconds} s` : seconds < 3600 ? `${Math.round(seconds / 60)} min` : `${Math.round(seconds / 3600)} h`;
  return t({ es: `hace ${unit}`, en: `${unit} ago`, pt: `há ${unit}`, fr: `il y a ${unit}`, it: `${unit} fa` });
}

const referenceNote = ({ source }: AdaQuote) =>
  t({
    es: `Precio del ADA en mainnet según ${source}, como referencia: los tADA de las redes de prueba no valen nada.`,
    en: `Mainnet ADA's price from ${source}, for reference: the tADA of the test networks are worth nothing.`,
    pt: `Preço do ADA na mainnet segundo ${source}, como referência: os tADA das redes de teste não valem nada.`,
    fr: `Prix de l'ADA sur le mainnet selon ${source}, à titre indicatif : les tADA des réseaux de test ne valent rien.`,
    it: `Prezzo dell'ADA sulla mainnet secondo ${source}, come riferimento: i tADA delle reti di prova non valgono nulla.`,
  });

/** The header's price of one ADA, and the panel with the four currencies, where the person picks one. */
export function AdaQuoteMenu() {
  const { quote, error } = useAdaQuote();
  const current = useFiat();
  const [open, setOpen] = useState(false);
  const now = useNow(open);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  useDismiss(open, setOpen, root, button);

  return (
    <div className="quote" ref={root}>
      <button
        ref={button}
        type="button"
        className="quote-button"
        aria-expanded={open}
        aria-controls="quote-menu"
        title={quote === null ? undefined : referenceNote(quote)}
        onClick={() => setOpen((was) => !was)}
      >
        <span className="quote-unit">ADA</span>
        <span className="quote-price">
          {quote !== null ? formatFiat(quote.prices[current], current) : error !== null ? "—" : "…"}
        </span>
        <span className="visually-hidden">
          {quote === null
            ? t({
                es: " sin cotización",
                en: ": no price",
                pt: ": sem cotação",
                fr: " : pas de cours",
                it: ": nessuna quotazione",
              })
            : ` ${current}`}
          {t({
            es: ", ver la cotización y cambiar la moneda",
            en: ", see the price and change the currency",
            pt: ", ver a cotação e mudar a moeda",
            fr: ", voir le cours et changer de devise",
            it: ", vedere la quotazione e cambiare valuta",
          })}
        </span>
      </button>
      {open && (
        <div className="quote-menu" id="quote-menu">
          <fieldset className="quote-list">
            <legend>{t({ es: "1 ADA vale", en: "1 ADA is worth", pt: "1 ADA vale", fr: "1 ADA vaut", it: "1 ADA vale" })}</legend>
            {FIATS.map((code) => (
              <label key={code} className="quote-row">
                <input type="radio" name="fiat" value={code} checked={code === current} onChange={() => setFiat(code)} />
                <span className="quote-code">{code}</span>
                <span className="quote-name">{fiatName(code)}</span>
                <span className="quote-value">{quote === null ? "—" : formatFiat(quote.prices[code], code)}</span>
              </label>
            ))}
          </fieldset>
          {error !== null && (
            <p className="notice notice-error" title={error}>
              {quote === null
                ? t({
                    es: "No se pudo leer la cotización: ni CoinGecko ni Binance respondieron. Se vuelve a intentar sola.",
                    en: "The price could not be read: neither CoinGecko nor Binance answered. It tries again by itself.",
                    pt: "Não foi possível ler a cotação: nem a CoinGecko nem a Binance responderam. Tenta de novo sozinha.",
                    fr: "Impossible de lire le cours : ni CoinGecko ni Binance n'ont répondu. Nouvel essai automatique.",
                    it: "Impossibile leggere la quotazione: né CoinGecko né Binance hanno risposto. Riprova da sola.",
                  })
                : t({
                    es: "La última lectura falló: se muestra la anterior. Se vuelve a intentar sola.",
                    en: "The last read failed: the previous price is shown. It tries again by itself.",
                    pt: "A última leitura falhou: mostra-se a anterior. Tenta de novo sozinha.",
                    fr: "La dernière lecture a échoué : le cours précédent reste affiché. Nouvel essai automatique.",
                    it: "L'ultima lettura non è riuscita: si mostra la precedente. Riprova da sola.",
                  })}
            </p>
          )}
          <p className="quote-note">
            {t({
              es: "La moneda elegida se usa también junto a los montos en ADA.",
              en: "The chosen currency is also used next to ADA amounts.",
              pt: "A moeda escolhida também aparece junto aos valores em ADA.",
              fr: "La devise choisie s'affiche aussi à côté des montants en ADA.",
              it: "La valuta scelta compare anche accanto agli importi in ADA.",
            })}
            {quote !== null && (
              <>
                {" "}
                {referenceNote(quote)} {t({ es: "Actualizado", en: "Updated", pt: "Atualizado", fr: "Mis à jour", it: "Aggiornato" })} {ago(quote.at, now)}.
              </>
            )}
          </p>
        </div>
      )}
    </div>
  );
}

/**
 * About what an ADA amount is worth in the chosen currency: "≈ $ 41.000,00".
 * Nothing for amounts in other currencies (tUSD), nor while there is no price.
 */
export function FiatValue({
  quantity,
  info,
  label,
  block = false,
  className,
}: {
  /** In the currency's smallest unit: lovelace, when it is ADA. */
  quantity: bigint;
  /** The amount's currency; without it, the amount is ADA. */
  info?: Pick<CurrencyInfo, "currency">;
  /** Words before the figure, such as "Factura". */
  label?: string;
  /** A paragraph of its own, rather than a span. */
  block?: boolean;
  className?: string;
}) {
  const { quote } = useAdaQuote();
  const current = useFiat();
  if (quote === null || (info !== undefined && info.currency.policy !== "")) return null;
  const Tag = block ? "p" : "span";
  return (
    <Tag className={className === undefined ? "fiat" : `fiat ${className}`} title={referenceNote(quote)}>
      {label !== undefined && `${label} `}
      <span aria-hidden="true">≈ </span>
      <span className="visually-hidden">
        {t({ es: "unos ", en: "about ", pt: "cerca de ", fr: "environ ", it: "circa " })}
      </span>
      {formatFiat(adaToFiat(quantity, quote.prices[current]), current)}
    </Tag>
  );
}
