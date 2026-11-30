import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import * as ts from "typescript";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(fileURLToPath(new URL("../../", import.meta.url)));
const INVARIANTS_PATH = "tests/arch/invariants.json";
const LEGACY_TITLES_PATH = "tests/core/geometry.legacy-titles.json";
const GEOMETRY_TEST_PATH = "tests/core/geometry.test.ts";
const INVARIANT_COUNT = 22;
const LEGACY_TITLE_COUNT = 64;
const TEST_FILE_PATTERN = /\.test\.(?:ts|tsx)$/u;
const INVARIANT_ID_PATTERN = /^I\d+$/u;
const INVARIANT_TAG_PATTERN = /\[(?<tags>[^\]]+)\]/gu;
const TAG_SEPARATOR_PATTERN = /[,\s]+/u;

interface InvariantOwner {
  readonly file: string;
  readonly tag: string;
}

interface Invariant {
  readonly id: string;
  readonly owners: readonly InvariantOwner[];
  readonly summary: string;
}

interface DiscoveredTest {
  readonly file: string;
  readonly fullTitle: string;
  readonly title: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const readJson = (rel: string): unknown => {
  const text = readFileSync(path.join(ROOT, rel), "utf-8");
  const parsed: unknown = JSON.parse(text);
  return parsed;
};

const collectTestFiles = (directory: string, files: string[]): void => {
  const absolute = path.join(ROOT, directory);
  const entries = readdirSync(absolute, { withFileTypes: true }).toSorted(
    (left, right) => left.name.localeCompare(right.name)
  );

  for (const entry of entries) {
    const rel = `${directory}/${entry.name}`;
    if (entry.isDirectory()) {
      collectTestFiles(rel, files);
    } else if (entry.isFile() && TEST_FILE_PATTERN.test(entry.name)) {
      files.push(rel);
    }
  }
};

const allTestFiles = (): string[] => {
  const files: string[] = [];
  collectTestFiles("tests", files);
  return files;
};

const calleeRoot = (expression: ts.Expression): string | null => {
  if (ts.isIdentifier(expression)) {
    return expression.text;
  }
  if (ts.isPropertyAccessExpression(expression)) {
    return calleeRoot(expression.expression);
  }
  if (ts.isCallExpression(expression)) {
    return calleeRoot(expression.expression);
  }
  return null;
};

const calleeMethod = (expression: ts.Expression): string | null => {
  if (ts.isPropertyAccessExpression(expression)) {
    return expression.name.text;
  }
  if (ts.isCallExpression(expression)) {
    return calleeMethod(expression.expression);
  }
  return null;
};

const firstStringArgument = (node: ts.CallExpression): string | null => {
  const [first] = node.arguments;
  if (first !== undefined && ts.isStringLiteralLike(first)) {
    return first.text;
  }
  return null;
};

const isSuiteCall = (root: string | null, method: string | null): boolean =>
  root === "describe" ||
  root === "suite" ||
  method === "describe" ||
  method === "suite";

const isTestCall = (root: string | null): boolean =>
  root === "it" || root === "test";

const testsInFile = (rel: string): DiscoveredTest[] => {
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
  const tests: DiscoveredTest[] = [];
  const suiteTitles: string[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const root = calleeRoot(node.expression);
      const method = calleeMethod(node.expression);
      const title = firstStringArgument(node);

      if (title !== null && isSuiteCall(root, method)) {
        suiteTitles.push(title);
        ts.forEachChild(node, visit);
        suiteTitles.pop();
        return;
      }

      if (title !== null && isTestCall(root)) {
        tests.push({
          file: rel,
          fullTitle: [...suiteTitles, title].join(" "),
          title,
        });
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sourceFile);

  return tests;
};

const allTests = (): DiscoveredTest[] => {
  const tests: DiscoveredTest[] = [];
  for (const rel of allTestFiles()) {
    tests.push(...testsInFile(rel));
  }
  return tests;
};

const parseOwner = (value: unknown, id: string): InvariantOwner => {
  if (!isRecord(value)) {
    throw new TypeError(`${id} has a malformed owner`);
  }
  const { file, tag } = value;
  if (typeof file !== "string" || file.length === 0) {
    throw new TypeError(`${id} has an owner without a file`);
  }
  if (typeof tag !== "string" || tag !== `[${id}]`) {
    throw new TypeError(`${id} has an owner without its exact tag`);
  }
  return { file, tag };
};

const parseInvariant = (value: unknown): Invariant => {
  if (!isRecord(value)) {
    throw new TypeError("Every invariant must be an object");
  }
  const { id, summary, owners } = value;
  if (typeof id !== "string" || !INVARIANT_ID_PATTERN.test(id)) {
    throw new TypeError("Every invariant needs an I-numbered id");
  }
  if (typeof summary !== "string" || summary.length === 0) {
    throw new TypeError(`${id} needs a summary`);
  }
  if (!Array.isArray(owners) || owners.length === 0) {
    throw new TypeError(`${id} needs at least one owner`);
  }
  return {
    id,
    owners: owners.map((owner: unknown) => parseOwner(owner, id)),
    summary,
  };
};

const invariants = (): Invariant[] => {
  const value = readJson(INVARIANTS_PATH);
  if (!isRecord(value)) {
    throw new TypeError("invariants.json must contain an invariants array");
  }
  const { invariants: entries } = value;
  if (!Array.isArray(entries)) {
    throw new TypeError("invariants.json must contain an invariants array");
  }
  return entries.map(parseInvariant);
};

const expectedInvariantIds = (): string[] =>
  Array.from({ length: INVARIANT_COUNT }, (_unused, index) => `I${index + 1}`);

const invariantIdsIn = (title: string): string[] => {
  const ids: string[] = [];
  for (const match of title.matchAll(INVARIANT_TAG_PATTERN)) {
    const tags = match.groups?.["tags"];
    if (tags === undefined) {
      continue;
    }
    for (const tag of tags.split(TAG_SEPARATOR_PATTERN)) {
      if (INVARIANT_ID_PATTERN.test(tag)) {
        ids.push(tag);
      }
    }
  }
  return ids;
};

const legacyTitles = (): string[] => {
  const value = readJson(LEGACY_TITLES_PATH);
  if (
    !Array.isArray(value) ||
    !value.every((title: unknown) => typeof title === "string")
  ) {
    throw new TypeError("geometry.legacy-titles.json must be a string array");
  }
  return value;
};

const titlesByFile = (
  tests: readonly DiscoveredTest[]
): Map<string, string[]> => {
  const byFile = new Map<string, string[]>();
  for (const test of tests) {
    const titles = byFile.get(test.file) ?? [];
    titles.push(test.fullTitle);
    byFile.set(test.file, titles);
  }
  return byFile;
};

describe("invariant ownership", () => {
  it("declares I1 through I22 exactly once", () => {
    const ids = invariants()
      .map((invariant) => invariant.id)
      .toSorted();

    expect(ids).toStrictEqual(expectedInvariantIds().toSorted());
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("gives every invariant a tagged test in an owning file", () => {
    const declared = invariants();
    const byFile = titlesByFile(allTests());
    const unowned: string[] = [];

    for (const invariant of declared) {
      const owned = invariant.owners.some((owner) =>
        (byFile.get(owner.file) ?? []).some((title) =>
          invariantIdsIn(title).includes(invariant.id)
        )
      );
      if (!owned) {
        unowned.push(invariant.id);
      }
    }

    expect(unowned).toStrictEqual([]);
  });

  it("uses only tags that name a declared invariant", () => {
    const declared = new Set(invariants().map((invariant) => invariant.id));
    const unknown: string[] = [];

    for (const test of allTests()) {
      for (const id of invariantIdsIn(test.fullTitle)) {
        if (!declared.has(id)) {
          unknown.push(`${test.file}: ${id} in ${test.title}`);
        }
      }
    }

    expect(unknown).toStrictEqual([]);
  });

  it("freezes all 64 legacy geometry titles without duplicates", () => {
    const titles = legacyTitles();

    expect(titles).toHaveLength(LEGACY_TITLE_COUNT);
    expect(new Set(titles).size).toBe(LEGACY_TITLE_COUNT);
  });

  it("keeps every legacy geometry title verbatim in geometry.test.ts", () => {
    const source = readFileSync(path.join(ROOT, GEOMETRY_TEST_PATH), "utf-8");
    const missing = legacyTitles().filter((title) => !source.includes(title));

    expect(missing).toStrictEqual([]);
  });
});
