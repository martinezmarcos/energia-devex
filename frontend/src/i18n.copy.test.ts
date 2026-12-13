import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import ts from "typescript";
import { describe, expect, it } from "vitest";

// Copy left in Spanish outside `t({ … })` shows up in Spanish in every
// language. This reads the sources for it.

const SPANISH =
  /[áéíóúñ¿¡]|\b(el|la|los|las|una|del|para|con|por|sin|este|esta|tesorería|factura|acuerdo|firma|red|proveedor|despliegue)\b/i;
/** Not copy: a language's own name, and a route. */
const ALLOWED = new Set(["Español", "#/acuerdo/"]);

const sources = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "testing" ? [] : sources(path);
    return /\.tsx?$/.test(entry.name) && !/\.test\.ts$/.test(entry.name) ? [path] : [];
  });

function untranslated(path: string): string[] {
  const file = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    // Everything inside t({ … }) has its five versions: the types check it.
    if (ts.isCallExpression(node) && node.expression.getText(file) === "t") return;
    const isText =
      ts.isStringLiteralLike(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddleOrTemplateTail(node) ||
      ts.isJsxText(node);
    if (isText && SPANISH.test(node.text) && !ALLOWED.has(node.text)) {
      const { line } = file.getLineAndCharacterOfPosition(node.getStart(file));
      found.push(`${path}:${line + 1} ${node.text.trim()}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

describe("the copy", () => {
  it("has no Spanish outside its translations", () => {
    expect(sources(import.meta.dirname).flatMap(untranslated)).toEqual([]);
  });
});
