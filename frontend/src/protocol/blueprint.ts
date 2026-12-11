// The on-chain blueprint (../../../blueprint/plutus.json, written by the
// on-chain build) and the lookups the transaction builders share. It is the
// only on-chain → frontend contract (AGENTS.md, golden rule 1): the app loads
// it through `virtual:cofi-blueprint` (see ../../vite.config.ts), and every
// builder takes it as an argument.

/** Plutus language version the on-chain validators are compiled to. */
export const LANGUAGE_VERSION = "V3" as const;

/**
 * Shape of the CIP-57 blueprint produced by the on-chain `aiken build`. Only
 * the fields this module reads are named; the index signatures tolerate the
 * many other fields a real plutus.json carries (preamble, redeemer, datum, …).
 */
export type Blueprint = {
  validators: { title: string; compiledCode: string; [key: string]: unknown }[];
  [key: string]: unknown;
};

/** The blueprint in a parsed plutus.json, or null when there is none or it is not one. */
export function parseBlueprint(value: unknown): Blueprint | null {
  const validators = (value as { validators?: unknown } | null)?.validators;
  if (!Array.isArray(validators)) return null;
  const ok = validators.every(
    (v) => typeof v?.title === "string" && typeof v?.compiledCode === "string",
  );
  return ok ? (value as Blueprint) : null;
}

// Aiken prefixes validator titles with their module name, e.g.
// "cofi.cofi.spend". We match on the "<validator>.<purpose>" suffix so the
// lookup is independent of the module (file) name.
export function findValidator(blueprint: Blueprint, suffix: string): string {
  const validator = blueprint.validators.find(
    (v) => v.title === suffix || v.title.endsWith(`.${suffix}`),
  );
  if (!validator) {
    const known = blueprint.validators.map((v) => v.title).join(", ");
    throw new Error(`Validator "${suffix}" not found in blueprint. Available: ${known}`);
  }
  return validator.compiledCode;
}
