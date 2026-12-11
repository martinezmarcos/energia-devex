/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_NETWORK?: string;
  readonly VITE_PROVIDER?: string;
  readonly VITE_DEMETER_URL?: string;
  readonly VITE_DEMETER_KEY?: string;
  readonly VITE_KOIOS_URL?: string;
  readonly VITE_KOIOS_TOKEN?: string;
  readonly VITE_COFI_DEPLOYMENT?: string;
}

/** The cofi deployment JSON named by VITE_COFI_DEPLOYMENT (see ../vite.config.ts). */
declare module "virtual:cofi-deployment" {
  /** The parsed file, or null while there is none. */
  const deployment: unknown;
  export default deployment;
  /** The path as configured, relative to frontend/. */
  export const path: string;
}

/** blueprint/plutus.json, the on-chain build's output (see ../vite.config.ts). */
declare module "virtual:cofi-blueprint" {
  /** The parsed file, or null before the first on-chain build. */
  const blueprint: unknown;
  export default blueprint;
  export const path: string;
}
