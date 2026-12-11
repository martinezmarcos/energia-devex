import blueprintJson from "virtual:cofi-blueprint";

import { type Blueprint, parseBlueprint } from "./blueprint";

// The blueprint the app was built (or served) with, or null when there is
// none: the app then shows that agreements cannot be opened or paid, and
// still reads what it can. Not imported by unit tests (they run without Vite's
// plugins), which use ./blueprint.fixture.ts.

export const appBlueprint: Blueprint | null = parseBlueprint(blueprintJson);
