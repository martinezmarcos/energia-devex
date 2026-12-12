// Vite-only review page. Stable example amounts keep the four views comparable.
import "@fontsource-variable/instrument-sans";
import "@fontsource-variable/ibm-plex-sans";
import "@fontsource-variable/public-sans";
import "@fontsource-variable/encode-sans";
import "@fontsource-variable/jetbrains-mono";
import "./src/styles.css";
import { createRoot } from "react-dom/client";
import { GrainField } from "./src/GrainField";
import { Hero } from "./src/Hero";

const now = Date.now();
const parties = [640, 320, 240].map((amount, i) => ({
  amount: BigInt(amount) * 1_000_000n, deposited: i !== 1, fee: 0n, walletPolicy: i,
}));
const treasuries = ["Patrocinador", "Comunidad", "Fundación"].map((name, policyId) => ({ name, policyId }));
const datum = {
  currency: { policy: "", name: "" },
  deadline: now + 192_500_000,
  agreementId: "a".repeat(56),
  feeBps: 0n,
  feeMin: 0n,
  parties,
};
const ready = { ...datum, parties: parties.map((p) => ({ ...p, deposited: true })) };
const reading = { kind: "ok", value: [{ datum }, { datum: ready }] };
const fonts = ["IBM Plex Sans", "Public Sans", "Encode Sans", "Instrument Sans"];
const font = fonts[Number(location.search.slice(1))] ?? fonts[0];
const family = font + " Variable";

createRoot(document.querySelector("#root")).render(
  <>
    <div className="backdrop"><GrainField /></div>
    <div className="shell" style={{ "--text": family, "--display": family, fontFamily: family }}>
      <nav aria-label="Tipografías" style={{ display: "flex", flexWrap: "wrap", gap: 24, paddingTop: 24 }}>
        {fonts.map((name, i) => (
          <a key={name} href={"?" + i} aria-current={name === font ? "page" : undefined}
            style={{ textDecoration: name === font ? "underline" : "none" }}>
            {name}
          </a>
        ))}
        <small>Datos de ejemplo</small>
      </nav>
      <div inert>
        <Hero reading={reading} now={now} treasuries={treasuries} onCreate={() => {}} onTreasuries={() => {}} />
      </div>
    </div>
  </>,
);
