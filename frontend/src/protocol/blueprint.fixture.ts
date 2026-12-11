import { existsSync, readFileSync } from "node:fs";

import { type Blueprint, parseBlueprint } from "./blueprint";

// For tests only: the blueprint of the last on-chain build, read from disk, or
// null before the first one (the tests that need it skip then).

const file = new URL("../../../blueprint/plutus.json", import.meta.url);

export const testBlueprint: Blueprint | null = existsSync(file)
  ? parseBlueprint(JSON.parse(readFileSync(file, "utf8")))
  : null;
