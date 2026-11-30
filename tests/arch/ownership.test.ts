import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import * as ts from "typescript";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(fileURLToPath(new URL("../../", import.meta.url)));
const SOURCE_ROOT = "src";
const SOURCE_EXTENSIONS = new Set([".ts", ".tsx"]);

const LEGACY_ONLY_EXPORTS = new Set(["viewportSizedIndices"]);
const SCREENSHOT_CHUNKS = "screenshotChunks";
const FOURTH_ARGUMENT = 4;

interface SourceFileRecord {
  readonly rel: string;
  readonly sourceFile: ts.SourceFile;
}

interface ImportedSymbols {
  readonly screenshotChunksAliases: ReadonlySet<string>;
  readonly legacyImports: readonly string[];
}

const collectSourceFiles = (directory: string, files: string[]): void => {
  const absolute = path.join(ROOT, directory);
  const entries = readdirSync(absolute, { withFileTypes: true }).toSorted(
    (left, right) => left.name.localeCompare(right.name)
  );

  for (const entry of entries) {
    const rel = `${directory}/${entry.name}`;
    if (entry.isDirectory()) {
      collectSourceFiles(rel, files);
    } else if (
      entry.isFile() &&
      SOURCE_EXTENSIONS.has(path.extname(entry.name))
    ) {
      files.push(rel);
    }
  }
};

const parseSource = (rel: string): SourceFileRecord => {
  const text = readFileSync(path.join(ROOT, rel), "utf-8");
  const scriptKind = rel.endsWith(".tsx")
    ? ts.ScriptKind.TSX
    : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(
    rel,
    text,
    ts.ScriptTarget.Latest,
    true,
    scriptKind
  );

  return { rel, sourceFile };
};

const lineOf = (node: ts.Node, sourceFile: ts.SourceFile): number =>
  sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;

const importedName = (element: ts.ImportSpecifier): string =>
  (element.propertyName ?? element.name).text;

const importedSymbols = (sourceFile: ts.SourceFile): ImportedSymbols => {
  const aliases = new Set<string>();
  const legacyImports: string[] = [];

  const visit = (node: ts.Node): void => {
    if (
      ts.isImportDeclaration(node) &&
      node.importClause !== undefined &&
      node.importClause.namedBindings !== undefined &&
      ts.isNamedImports(node.importClause.namedBindings)
    ) {
      for (const element of node.importClause.namedBindings.elements) {
        const name = importedName(element);
        if (name === SCREENSHOT_CHUNKS) {
          aliases.add(element.name.text);
        }
        if (LEGACY_ONLY_EXPORTS.has(name)) {
          legacyImports.push(name);
        }
      }
    }

    if (
      ts.isExportDeclaration(node) &&
      node.exportClause !== undefined &&
      ts.isNamedExports(node.exportClause)
    ) {
      for (const element of node.exportClause.elements) {
        const name = (element.propertyName ?? element.name).text;
        if (LEGACY_ONLY_EXPORTS.has(name)) {
          legacyImports.push(name);
        }
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sourceFile);

  return { legacyImports, screenshotChunksAliases: aliases };
};

const calleeName = (expression: ts.Expression): string | null => {
  if (ts.isIdentifier(expression)) {
    return expression.text;
  }
  if (ts.isPropertyAccessExpression(expression)) {
    return expression.name.text;
  }
  return null;
};

const screenshotChunkCalls = (
  record: SourceFileRecord,
  imported: ImportedSymbols
): string[] => {
  const violations: string[] = [];
  const { rel, sourceFile } = record;

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const name = calleeName(node.expression);
      const isScreenshotChunks =
        name === SCREENSHOT_CHUNKS ||
        (name !== null && imported.screenshotChunksAliases.has(name));
      if (isScreenshotChunks && node.arguments.length >= FOURTH_ARGUMENT) {
        violations.push(
          `${rel}:${lineOf(node, sourceFile)} passes ${node.arguments.length} arguments`
        );
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sourceFile);

  return violations;
};

const legacyExportUses = (record: SourceFileRecord): string[] => {
  const { rel, sourceFile } = record;
  const violations: string[] = [];

  const visit = (node: ts.Node): void => {
    if (
      ts.isPropertyAccessExpression(node) &&
      LEGACY_ONLY_EXPORTS.has(node.name.text)
    ) {
      violations.push(
        `${rel}:${lineOf(node, sourceFile)} uses ${node.name.text}`
      );
    }

    ts.forEachChild(node, visit);
  };

  visit(sourceFile);

  return violations;
};

const sourceFiles = (): SourceFileRecord[] => {
  const rels: string[] = [];
  collectSourceFiles(SOURCE_ROOT, rels);
  return rels.map(parseSource);
};

describe("source ownership", () => {
  it("calls screenshotChunks with exactly three arguments", () => {
    const violations: string[] = [];

    for (const record of sourceFiles()) {
      const imported = importedSymbols(record.sourceFile);
      violations.push(...screenshotChunkCalls(record, imported));
    }

    expect(violations).toStrictEqual([]);
  });

  it("never imports a legacy-only geometry export", () => {
    const violations: string[] = [];

    for (const record of sourceFiles()) {
      const imported = importedSymbols(record.sourceFile);
      for (const name of imported.legacyImports) {
        violations.push(`${record.rel} imports ${name}`);
      }
      violations.push(...legacyExportUses(record));
    }

    expect(violations).toStrictEqual([]);
  });
});
