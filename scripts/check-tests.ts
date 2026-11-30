import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

interface AssertionResult {
  status: string;
  title: string;
}

interface SuiteResult {
  assertionResults: AssertionResult[];
  name: string;
}

interface ParsedReport {
  suites: SuiteResult[];
}

interface StatusCounts {
  failed: number;
  other: number;
  passed: number;
  pending: number;
  skipped: number;
  todo: number;
}

const TESTS_ROOT = path.resolve("tests");
const REPORT_PATH = path.resolve(".vitest/report.json");
const LEGACY_TITLES_PATH = path.resolve(
  "tests/core/geometry.legacy-titles.json"
);
const INVARIANTS_PATH = path.resolve("tests/arch/invariants.json");
const EXPECTED_LEGACY_TITLE_COUNT = 64;
const TEST_FILE_PATTERN = /\.test\.(?:ts|tsx|mts|cts)$/u;
const ONLY_PATTERN = /(?:^|[^\w$])(?:it|test|describe|suite)\.only\s*\(/u;
const INVARIANT_ID_PATTERN = /^I\d+$/u;
const INVARIANT_TAG_PATTERN = /\[(?<tag>[^\]]+)\]/gu;
const TAG_SEPARATOR_PATTERN = /[,\s]+/u;

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : "Unknown error";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

const readJson = async (filePath: string): Promise<unknown> => {
  const text = await readFile(filePath, "utf-8");
  const parsed: unknown = JSON.parse(text);

  return parsed;
};

const collectTestFiles = async (directory: string): Promise<string[]> => {
  const entries = await readdir(directory, { withFileTypes: true });
  const groups = await Promise.all(
    entries.map((entry) => {
      const fullPath = path.join(directory, entry.name);

      if (entry.isDirectory()) {
        return collectTestFiles(fullPath);
      }

      if (entry.isFile() && TEST_FILE_PATTERN.test(entry.name)) {
        return [fullPath];
      }

      return [];
    })
  );

  return groups.flat();
};

const parseReport = (value: unknown): ParsedReport => {
  if (!isRecord(value) || !Array.isArray(value.testResults)) {
    throw new Error("Vitest report has no testResults array");
  }

  const suites: SuiteResult[] = [];

  for (const suite of value.testResults) {
    if (
      !isRecord(suite) ||
      typeof suite.name !== "string" ||
      !Array.isArray(suite.assertionResults)
    ) {
      throw new Error("Vitest report contains a malformed test suite");
    }

    const assertions: AssertionResult[] = [];

    for (const assertion of suite.assertionResults) {
      if (
        !isRecord(assertion) ||
        typeof assertion.title !== "string" ||
        typeof assertion.status !== "string"
      ) {
        throw new Error(`Suite ${suite.name} contains a malformed assertion`);
      }

      assertions.push({
        status: assertion.status,
        title: assertion.title,
      });
    }

    suites.push({ assertionResults: assertions, name: suite.name });
  }

  return { suites };
};

const countStatuses = (report: ParsedReport): StatusCounts => {
  const counts: StatusCounts = {
    failed: 0,
    other: 0,
    passed: 0,
    pending: 0,
    skipped: 0,
    todo: 0,
  };

  for (const suite of report.suites) {
    for (const assertion of suite.assertionResults) {
      if (assertion.status === "passed") {
        counts.passed += 1;
      } else if (assertion.status === "failed") {
        counts.failed += 1;
      } else if (assertion.status === "skipped") {
        counts.skipped += 1;
      } else if (assertion.status === "pending") {
        counts.pending += 1;
      } else if (assertion.status === "todo") {
        counts.todo += 1;
      } else {
        counts.other += 1;
      }
    }
  }

  return counts;
};

const parseLegacyTitles = (value: unknown): string[] => {
  if (isStringArray(value)) {
    return value;
  }

  if (isRecord(value) && isStringArray(value.titles)) {
    return value.titles;
  }

  throw new Error(
    "geometry.legacy-titles.json must be a string array or { titles: string[] }"
  );
};

const collectInvariantIds = (value: unknown, ids: Set<string>): void => {
  if (Array.isArray(value)) {
    for (const item of value) {
      collectInvariantIds(item, ids);
    }

    return;
  }

  if (!isRecord(value)) {
    return;
  }

  for (const [key, child] of Object.entries(value)) {
    if (INVARIANT_ID_PATTERN.test(key)) {
      ids.add(key);
    }

    if (
      key === "id" &&
      typeof child === "string" &&
      INVARIANT_ID_PATTERN.test(child)
    ) {
      ids.add(child);
    }

    collectInvariantIds(child, ids);
  }
};

const hasInvariantTag = (title: string, id: string): boolean => {
  for (const match of title.matchAll(INVARIANT_TAG_PATTERN)) {
    const tag = match.groups?.tag;

    if (tag === undefined) {
      continue;
    }

    for (const part of tag.split(TAG_SEPARATOR_PATTERN)) {
      if (part === id) {
        return true;
      }
    }
  }

  return false;
};

const findOnlyUsages = async (files: readonly string[]): Promise<string[]> => {
  const groups = await Promise.all(
    files.map(async (file) => {
      const text = await readFile(file, "utf-8");

      return ONLY_PATTERN.test(text) ? [file] : [];
    })
  );

  return groups.flat();
};

const collectGeometryStatuses = (
  report: ParsedReport
): Map<string, string[]> => {
  const statuses = new Map<string, string[]>();

  for (const suite of report.suites) {
    if (!suite.name.includes("geometry.test.")) {
      continue;
    }

    for (const assertion of suite.assertionResults) {
      const current = statuses.get(assertion.title) ?? [];
      current.push(assertion.status);
      statuses.set(assertion.title, current);
    }
  }

  return statuses;
};

const checkLegacyTitles = (
  report: ParsedReport,
  titles: readonly string[],
  errors: string[]
): { missing: number; notPassed: number } => {
  const statuses = collectGeometryStatuses(report);

  if (titles.length !== EXPECTED_LEGACY_TITLE_COUNT) {
    errors.push(
      `geometry.legacy-titles.json has ${titles.length} titles, expected ${EXPECTED_LEGACY_TITLE_COUNT}`
    );
  }

  const missing: string[] = [];
  const notPassed: string[] = [];

  for (const title of titles) {
    const titleStatuses = statuses.get(title);

    if (titleStatuses === undefined) {
      missing.push(title);
    } else if (titleStatuses.some((status) => status !== "passed")) {
      notPassed.push(title);
    }
  }

  if (missing.length > 0) {
    errors.push(
      `${missing.length} legacy geometry title(s) missing from the report: ${missing.slice(0, 5).join(" | ")}`
    );
  }

  if (notPassed.length > 0) {
    errors.push(
      `${notPassed.length} legacy geometry title(s) did not pass: ${notPassed.slice(0, 5).join(" | ")}`
    );
  }

  return { missing: missing.length, notPassed: notPassed.length };
};

const collectStatusErrors = (
  counts: StatusCounts,
  onlyUsages: readonly string[]
): string[] => {
  const errors: string[] = [];

  if (counts.failed > 0 || counts.other > 0) {
    errors.push(
      `${counts.failed} failed and ${counts.other} non-passing test assertion(s)`
    );
  }

  if (counts.skipped > 0) {
    errors.push(`${counts.skipped} skipped test(s); skipping is forbidden`);
  }

  if (counts.pending > 0) {
    errors.push(`${counts.pending} pending test(s); nothing may be pending`);
  }

  if (counts.todo > 0) {
    errors.push(`${counts.todo} todo test(s); todo tests are forbidden`);
  }

  if (onlyUsages.length > 0) {
    errors.push(
      `${onlyUsages.length} test file(s) use .only: ${onlyUsages.join(", ")}`
    );
  }

  return errors;
};

const printSummary = (
  counts: StatusCounts,
  legacyListed: number,
  legacy: { missing: number; notPassed: number },
  invariantCount: number,
  unownedCount: number,
  onlyCount: number
): void => {
  const total =
    counts.passed +
    counts.failed +
    counts.skipped +
    counts.pending +
    counts.todo +
    counts.other;
  const legacyPassed = legacyListed - legacy.missing - legacy.notPassed;

  console.log(
    `tests: ${total} total, ${counts.passed} passed, ${counts.skipped} skipped, ${counts.pending} pending, ${counts.todo} todo, ${onlyCount} only`
  );
  console.log(
    `legacy geometry titles: ${legacyPassed}/${EXPECTED_LEGACY_TITLE_COUNT} passed (${legacyListed} listed)`
  );
  console.log(
    `invariants: ${invariantCount - unownedCount}/${invariantCount} have a passing [In] owner`
  );
};

const checkInvariants = (
  report: ParsedReport,
  ids: ReadonlySet<string>,
  errors: string[]
): number => {
  if (ids.size === 0) {
    errors.push("tests/arch/invariants.json defines no invariant ids");
    return 0;
  }

  const passingTitles: string[] = [];

  for (const suite of report.suites) {
    for (const assertion of suite.assertionResults) {
      if (assertion.status === "passed") {
        passingTitles.push(assertion.title);
      }
    }
  }

  const unowned: string[] = [];

  for (const id of ids) {
    const owned = passingTitles.some((title) => hasInvariantTag(title, id));

    if (!owned) {
      unowned.push(id);
    }
  }

  if (unowned.length > 0) {
    errors.push(`no passing [In] test owns: ${unowned.toSorted().join(", ")}`);
  }

  return unowned.length;
};

const run = async (): Promise<void> => {
  if (!existsSync(REPORT_PATH)) {
    throw new Error(
      `Missing ${REPORT_PATH}. Run bun run test before check:tests.`
    );
  }

  if (!existsSync(TESTS_ROOT)) {
    throw new Error(`Missing ${TESTS_ROOT}`);
  }

  const [reportValue, legacyValue, invariantsValue, testFiles] =
    await Promise.all([
      readJson(REPORT_PATH),
      readJson(LEGACY_TITLES_PATH),
      readJson(INVARIANTS_PATH),
      collectTestFiles(TESTS_ROOT),
    ]);
  const report = parseReport(reportValue);
  const counts = countStatuses(report);
  const legacyTitles = parseLegacyTitles(legacyValue);
  const invariantIds = new Set<string>();

  collectInvariantIds(invariantsValue, invariantIds);

  const onlyUsages = await findOnlyUsages(testFiles);
  const errors = collectStatusErrors(counts, onlyUsages);
  const legacy = checkLegacyTitles(report, legacyTitles, errors);
  const unownedCount = checkInvariants(report, invariantIds, errors);

  printSummary(
    counts,
    legacyTitles.length,
    legacy,
    invariantIds.size,
    unownedCount,
    onlyUsages.length
  );

  if (errors.length > 0) {
    for (const error of errors) {
      console.error(`- ${error}`);
    }

    throw new Error(`${errors.length} test policy issue(s)`);
  }

  console.log("Test policy checks passed.");
};

try {
  await run();
} catch (error) {
  console.error(`check-tests: ${errorMessage(error)}`);
  process.exitCode = 1;
}
