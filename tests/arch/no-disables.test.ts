import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import * as ts from "typescript";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(fileURLToPath(new URL("../../", import.meta.url)));
const SCAN_ROOTS = ["src", "entrypoints", "scripts", "tests"] as const;
const SELF = "tests/arch/no-disables.test.ts";
const OXLINT_CONFIG = "oxlint.config.ts";
const TEXT_EXTENSIONS = new Set([
  ".cjs",
  ".css",
  ".html",
  ".js",
  ".json",
  ".jsx",
  ".mjs",
  ".ts",
  ".tsx",
]);

const FORBIDDEN_DIRECTIVES = [
  ["oxlint", "disable"],
  ["eslint", "disable"],
  ["biome", "ignore"],
  ["@ts", "ignore"],
  ["@ts", "expect-error"],
  ["@ts", "nocheck"],
].map((parts) => parts.join("-"));

const collectTextFiles = (directory: string, files: string[]): void => {
  const absolute = path.join(ROOT, directory);
  if (!existsSync(absolute)) {
    return;
  }

  const entries = readdirSync(absolute, { withFileTypes: true }).toSorted(
    (left, right) => left.name.localeCompare(right.name)
  );

  for (const entry of entries) {
    const rel = `${directory}/${entry.name}`;
    if (entry.isDirectory()) {
      collectTextFiles(rel, files);
    } else if (
      entry.isFile() &&
      TEXT_EXTENSIONS.has(path.extname(entry.name))
    ) {
      files.push(rel);
    }
  }
};

const scannedFiles = (): string[] => {
  const files: string[] = [];
  for (const directory of SCAN_ROOTS) {
    collectTextFiles(directory, files);
  }
  return files;
};

const lineOf = (node: ts.Node, sourceFile: ts.SourceFile): number =>
  sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;

const findInlineDisables = (): string[] => {
  const violations: string[] = [];

  for (const rel of scannedFiles()) {
    if (rel === SELF) {
      continue;
    }

    const text = readFileSync(path.join(ROOT, rel), "utf-8");
    const lines = text.split(/\r?\n/u);
    for (const [index, line] of lines.entries()) {
      for (const directive of FORBIDDEN_DIRECTIVES) {
        if (line.includes(directive)) {
          violations.push(`${rel}:${index + 1} ${directive}`);
        }
      }
    }
  }

  return violations;
};

const propertyName = (node: ts.PropertyAssignment): string | null => {
  if (ts.isIdentifier(node.name) || ts.isStringLiteralLike(node.name)) {
    return node.name.text;
  }
  return null;
};

const isDisabledValue = (value: ts.Expression): boolean => {
  if (ts.isStringLiteralLike(value)) {
    return value.text.toLowerCase() === "off";
  }
  if (ts.isNumericLiteral(value)) {
    return Number(value.text) === 0;
  }
  if (ts.isArrayLiteralExpression(value)) {
    const [first] = value.elements;
    return first !== undefined && isDisabledValue(first);
  }
  return false;
};

const findDisabledRules = (): string[] => {
  const text = readFileSync(path.join(ROOT, OXLINT_CONFIG), "utf-8");
  const sourceFile = ts.createSourceFile(
    OXLINT_CONFIG,
    text,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS
  );
  const violations: string[] = [];

  const visit = (node: ts.Node): void => {
    if (
      ts.isPropertyAssignment(node) &&
      propertyName(node) === "rules" &&
      ts.isObjectLiteralExpression(node.initializer)
    ) {
      for (const property of node.initializer.properties) {
        if (
          ts.isPropertyAssignment(property) &&
          isDisabledValue(property.initializer)
        ) {
          const name =
            propertyName(property) ?? property.initializer.getText(sourceFile);
          violations.push(
            `${OXLINT_CONFIG}:${lineOf(property, sourceFile)} ${name} is off`
          );
        }
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sourceFile);

  return violations;
};

describe("lint policy", () => {
  it("contains no inline disable directives", () => {
    expect(findInlineDisables()).toStrictEqual([]);
  });

  it("sets no oxlint rule to off or 0", () => {
    expect(findDisabledRules()).toStrictEqual([]);
  });
});
