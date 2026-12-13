import { t } from "./i18n";

/** While a wallet's window is open, or should be: what to do when it is nowhere to be seen. */
export function SigningHint({ walletName }: { walletName: string }) {
  return (
    <p className="cell-note wallet-hint" role="status">
      {t({
        es: `¿No ves la ventana de ${walletName}? Puede estar detrás de esta. Si no, tocá su ícono en la barra del navegador y permití las ventanas emergentes de este sitio.`,
        en: `Can't see the ${walletName} window? It may be behind this one. Otherwise, click its icon in the browser's toolbar and allow pop-ups for this site.`,
        pt: `Não vê a janela da ${walletName}? Ela pode estar atrás desta. Se não, clique no ícone dela na barra do navegador e permita os pop-ups deste site.`,
        fr: `Vous ne voyez pas la fenêtre de ${walletName} ? Elle est peut-être derrière celle-ci. Sinon, cliquez sur son icône dans la barre du navigateur et autorisez les pop-ups de ce site.`,
        it: `Non vedi la finestra di ${walletName}? Potrebbe essere dietro questa. Altrimenti, clicca sulla sua icona nella barra del browser e consenti i pop-up di questo sito.`,
      })}
    </p>
  );
}

/** While the network confirms. */
export function ConfirmingHint() {
  return (
    <p className="cell-note wallet-hint" role="status">
      {t({
        es: "Puede tardar un par de minutos. No cierres ni recargues esta página.",
        en: "It can take a couple of minutes. Do not close or reload this page.",
        pt: "Pode levar alguns minutos. Não feche nem recarregue esta página.",
        fr: "Cela peut prendre quelques minutes. Ne fermez pas et ne rechargez pas cette page.",
        it: "Può richiedere un paio di minuti. Non chiudere né ricaricare questa pagina.",
      })}
    </p>
  );
}
