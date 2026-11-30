import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import * as ts from "typescript";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(fileURLToPath(new URL("../../", import.meta.url)));
const SOURCE_ROOTS = ["src", "entrypoints"] as const;
const SOURCE_EXTENSIONS = new Set([".ts", ".tsx"]);
const ASSET_EXTENSIONS = new Set([
  ".css",
  ".html",
  ".json",
  ".png",
  ".svg",
  ".webp",
  ".woff2",
]);
const BYTES_MODULE = "src/protocol/bytes.ts";

const LEVEL_0 = 0;
const LEVEL_1 = 1;
const LEVEL_2 = 2;
const LEVEL_3 = 3;
const LEVEL_4 = 4;
const LEVEL_5 = 5;

const MESSAGE_PRIMITIVES = new Set([
  "BroadcastChannel",
  "onConnect",
  "onMessage",
  "onmessage",
  "postMessage",
  "sendMessage",
]);

const OFFSCREEN_MESSAGE_PRIMITIVES = new Set([
  "onMessage",
  "onmessage",
  "sendMessage",
]);

// Section 6 of docs/rewrite-plan.md, transcribed as data. Any same-level
// import between different modules must appear here exactly.
const ALLOWED_SAME_LEVEL_EDGES = new Set([
  "pacer->scope",
  "pacer->steps",
  "coverage->geometry",
  "output-plan->geometry",
  "png-stream->crc32",
  "capabilities->pixels",
  "tab-capture->capabilities",
  "tab-capture->pixels",
  "clipboard->protocol",
  "clipboard->capabilities",
  "downloads->protocol",
  "downloads->capabilities",
  "injector->capabilities",
  "page-agent->metrics",
  "page-agent->fixed-elements",
  "page-agent->chrome-visibility",
  "page-agent->style-ledger",
  "metrics->style-ledger",
  "fixed-elements->style-ledger",
  "chrome-visibility->host",
  "host->style-adopter",
  "host->fonts",
  "host->placement",
  "coordinator->engines",
  "coordinator->select",
  "coordinator->delivery",
  "select->engines",
  "engines->compositor",
  "engines->encode",
  "compositor->encode",
  "views->overlay-model",
  "views->components",
  "views->copy",
]);

interface ImportReference {
  readonly line: number;
  readonly specifier: string;
}

interface ParsedModule {
  readonly imports: readonly ImportReference[];
  readonly rel: string;
  readonly sourceFile: ts.SourceFile;
}

interface AnalyzedEdge {
  readonly from: string;
  readonly to: string;
}

interface Analysis {
  readonly bytesViolations: readonly string[];
  readonly browserViolations: readonly string[];
  readonly cycleViolations: readonly string[];
  readonly entrypointViolations: readonly string[];
  readonly messageViolations: readonly string[];
  readonly portalViolations: readonly string[];
  readonly sameLevelViolations: readonly string[];
  readonly selfImportViolations: readonly string[];
  readonly unclassifiedViolations: readonly string[];
  readonly unresolvedViolations: readonly string[];
  readonly upwardViolations: readonly string[];
}

type ImportResolution =
  | { readonly kind: "external" }
  | { readonly kind: "internal"; readonly target: string }
  | { readonly kind: "unresolved" };

const lineOf = (node: ts.Node, sourceFile: ts.SourceFile): number =>
  sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;

const addImport = (
  imports: ImportReference[],
  node: ts.Node,
  specifier: string,
  sourceFile: ts.SourceFile
): void => {
  imports.push({ line: lineOf(node, sourceFile), specifier });
};

const collectImports = (sourceFile: ts.SourceFile): ImportReference[] => {
  const imports: ImportReference[] = [];

  const visit = (node: ts.Node): void => {
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteralLike(node.moduleSpecifier)
    ) {
      addImport(imports, node, node.moduleSpecifier.text, sourceFile);
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteralLike(node.moduleSpecifier)
    ) {
      addImport(imports, node, node.moduleSpecifier.text, sourceFile);
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      node.moduleReference.expression !== undefined &&
      ts.isStringLiteralLike(node.moduleReference.expression)
    ) {
      addImport(
        imports,
        node,
        node.moduleReference.expression.text,
        sourceFile
      );
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword
    ) {
      const [argument] = node.arguments;
      if (argument !== undefined && ts.isStringLiteralLike(argument)) {
        addImport(imports, node, argument.text, sourceFile);
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sourceFile);

  return imports;
};

const parseModule = (rel: string): ParsedModule => {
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

  return { imports: collectImports(sourceFile), rel, sourceFile };
};

const collectSourceFiles = (directory: string, files: string[]): void => {
  const absolute = path.join(ROOT, directory);
  if (!existsSync(absolute)) {
    return;
  }
  const entries = readdirSync(absolute, { withFileTypes: true }).toSorted(
    (left, right) => left.name.localeCompare(right.name)
  );

  for (const entry of entries) {
    const rel = directory === "" ? entry.name : `${directory}/${entry.name}`;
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

const allSourceFiles = (): string[] => {
  const files: string[] = [];
  for (const directory of SOURCE_ROOTS) {
    collectSourceFiles(directory, files);
  }
  return files;
};

const isAlias = (specifier: string): boolean =>
  specifier.startsWith("@/") ||
  specifier.startsWith("~/") ||
  specifier.startsWith("@@/") ||
  specifier.startsWith("~~/");

const stripAlias = (specifier: string): string => {
  if (specifier.startsWith("@@/")) {
    return specifier.slice(3);
  }
  if (specifier.startsWith("~~/")) {
    return specifier.slice(3);
  }
  return specifier.slice(2);
};

const candidatePaths = (base: string): string[] => {
  const candidates = [base];
  if (base.endsWith(".js")) {
    const stem = base.slice(0, -3);
    candidates.push(`${stem}.ts`, `${stem}.tsx`);
  }
  for (const suffix of [".ts", ".tsx"]) {
    candidates.push(`${base}${suffix}`, `${base}/index${suffix}`);
  }
  return candidates;
};

const resolveImport = (
  fromRel: string,
  specifier: string,
  files: ReadonlySet<string>
): ImportResolution => {
  const [pathPart = specifier] = specifier.split("?");
  const relativeSpecifier = pathPart.startsWith(".");
  if (!(relativeSpecifier || isAlias(pathPart))) {
    return { kind: "external" };
  }

  const base = relativeSpecifier
    ? path.posix.normalize(
        path.posix.join(path.posix.dirname(fromRel), pathPart)
      )
    : path.posix.normalize(stripAlias(pathPart));

  if (ASSET_EXTENSIONS.has(path.extname(base))) {
    return { kind: "external" };
  }

  if (base === ".." || base.startsWith("../")) {
    return { kind: "unresolved" };
  }

  for (const candidate of candidatePaths(base)) {
    if (files.has(candidate)) {
      return { kind: "internal", target: candidate };
    }
  }

  return { kind: "unresolved" };
};

const levelFor = (rel: string): number | null => {
  if (rel.startsWith("src/core/") || rel.startsWith("src/image/png/")) {
    return LEVEL_0;
  }
  if (
    rel.startsWith("src/protocol/") ||
    rel.startsWith("src/platform/") ||
    rel === "src/settings.ts"
  ) {
    return LEVEL_1;
  }
  if (rel.startsWith("src/page/") || rel.startsWith("src/ui/host/")) {
    return LEVEL_2;
  }
  if (
    rel === "src/image/compositor.ts" ||
    rel === "src/image/encode.ts" ||
    rel.startsWith("src/capture/")
  ) {
    return LEVEL_3;
  }
  if (rel.startsWith("src/ui/")) {
    return LEVEL_4;
  }
  if (rel.startsWith("entrypoints/")) {
    return LEVEL_5;
  }
  return null;
};

const moduleKeyFor = (rel: string): string | null => {
  const stem = path.basename(rel, path.extname(rel));

  if (rel.startsWith("src/core/") || rel.startsWith("src/image/png/")) {
    return stem;
  }
  if (rel === "src/image/compositor.ts" || rel === "src/image/encode.ts") {
    return stem;
  }
  if (rel.startsWith("src/protocol/")) {
    return "protocol";
  }
  if (rel.startsWith("src/platform/")) {
    return stem;
  }
  if (rel === "src/settings.ts") {
    return "settings";
  }
  if (rel.startsWith("src/page/")) {
    return rel.endsWith("/agent.ts") ? "page-agent" : stem;
  }
  if (rel.startsWith("src/ui/host/")) {
    return stem === "trusted-html" ? "host" : stem;
  }
  if (rel.startsWith("src/capture/engines/")) {
    return "engines";
  }
  if (rel.startsWith("src/capture/")) {
    return stem;
  }
  if (rel === "src/ui/state/overlay-model.ts") {
    return "overlay-model";
  }
  if (rel.startsWith("src/ui/components/")) {
    return "components";
  }
  if (rel.startsWith("src/ui/overlay/") || rel.startsWith("src/ui/popup/")) {
    return "views";
  }
  if (rel === "src/ui/copy.ts") {
    return "copy";
  }
  if (rel.startsWith("entrypoints/")) {
    return `entrypoint:${rel}`;
  }
  return null;
};

const isBrowserAdapter = (rel: string): boolean =>
  rel.startsWith("src/platform/") ||
  rel.startsWith("src/protocol/") ||
  rel === "src/settings.ts" ||
  rel.startsWith("entrypoints/");

const isBytesImporter = (rel: string): boolean =>
  rel === "src/platform/clipboard.ts" ||
  rel === "src/platform/downloads.ts" ||
  rel.startsWith("src/protocol/") ||
  rel.startsWith("entrypoints/popup/");

const isRuntimeExpression = (
  node: ts.Node,
  sourceFile: ts.SourceFile
): boolean => /(?:^|\.)runtime$/u.test(node.getText(sourceFile));

// Section 8.8 exception: the offscreen document owns its own runtime traffic.
const messagePrimitiveAllowed = (rel: string, name: string): boolean => {
  if (rel.startsWith("src/protocol/")) {
    return true;
  }
  return (
    rel.startsWith("entrypoints/offscreen/") &&
    OFFSCREEN_MESSAGE_PRIMITIVES.has(name)
  );
};

interface SpecialUsage {
  readonly browser: string[];
  readonly message: string[];
  readonly portal: string[];
}

const portalViolation = (
  node: ts.Node,
  rel: string,
  sourceFile: ts.SourceFile
): string | null => {
  if (
    !rel.startsWith("src/ui/overlay/") ||
    !ts.isImportDeclaration(node) ||
    !ts.isStringLiteralLike(node.moduleSpecifier)
  ) {
    return null;
  }

  const clause = node.importClause;
  const defaultName = clause?.name?.text;
  const bindings = clause?.namedBindings;
  const namedPortal =
    bindings !== undefined &&
    ts.isNamedImports(bindings) &&
    bindings.elements.some(
      (element) => (element.propertyName ?? element.name).text === "Portal"
    );
  const namespacePortal =
    bindings !== undefined &&
    ts.isNamespaceImport(bindings) &&
    bindings.name.text === "Portal";

  if (!(defaultName === "Portal" || namedPortal || namespacePortal)) {
    return null;
  }

  return `${rel}:${lineOf(node, sourceFile)} imports Portal from ${node.moduleSpecifier.text}`;
};

const messageViolation = (
  node: ts.Node,
  rel: string,
  sourceFile: ts.SourceFile
): string | null => {
  if (ts.isIdentifier(node)) {
    const { text } = node;
    if (MESSAGE_PRIMITIVES.has(text) && !messagePrimitiveAllowed(rel, text)) {
      return `${rel}:${lineOf(node, sourceFile)} touches ${text}`;
    }
  }

  if (
    ts.isPropertyAccessExpression(node) &&
    node.name.text === "connect" &&
    isRuntimeExpression(node.expression, sourceFile) &&
    !rel.startsWith("src/protocol/")
  ) {
    return `${rel}:${lineOf(node, sourceFile)} touches runtime.connect`;
  }

  return null;
};

const browserViolation = (
  node: ts.Node,
  rel: string,
  sourceFile: ts.SourceFile
): string | null => {
  if (
    !ts.isPropertyAccessExpression(node) ||
    !ts.isIdentifier(node.expression) ||
    (node.expression.text !== "browser" && node.expression.text !== "chrome") ||
    isBrowserAdapter(rel)
  ) {
    return null;
  }

  return `${rel}:${lineOf(node, sourceFile)} uses ${node.expression.text}.${node.name.text}`;
};

const scanSpecialUsage = (parsed: ParsedModule, output: SpecialUsage): void => {
  const { rel, sourceFile } = parsed;

  const visit = (node: ts.Node): void => {
    const portal = portalViolation(node, rel, sourceFile);
    if (portal !== null) {
      output.portal.push(portal);
    }

    const message = messageViolation(node, rel, sourceFile);
    if (message !== null) {
      output.message.push(message);
    }

    const browser = browserViolation(node, rel, sourceFile);
    if (browser !== null) {
      output.browser.push(browser);
    }

    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
};

const stackTop = (stack: readonly string[]): string | undefined => stack.at(-1);

const findCycles = (
  graph: ReadonlyMap<string, ReadonlySet<string>>
): string[] => {
  const nextIndexByNode = new Map<string, number>();
  const lowLinkByNode = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const components: string[][] = [];
  let nextIndex = 0;

  const strongConnect = (node: string): void => {
    nextIndexByNode.set(node, nextIndex);
    lowLinkByNode.set(node, nextIndex);
    nextIndex += 1;
    stack.push(node);
    onStack.add(node);

    for (const target of graph.get(node) ?? []) {
      if (!nextIndexByNode.has(target)) {
        strongConnect(target);
        const targetLow = lowLinkByNode.get(target);
        const nodeLow = lowLinkByNode.get(node);
        if (
          targetLow !== undefined &&
          nodeLow !== undefined &&
          targetLow < nodeLow
        ) {
          lowLinkByNode.set(node, targetLow);
        }
      } else if (onStack.has(target)) {
        const targetIndex = nextIndexByNode.get(target);
        const nodeLow = lowLinkByNode.get(node);
        if (
          targetIndex !== undefined &&
          nodeLow !== undefined &&
          targetIndex < nodeLow
        ) {
          lowLinkByNode.set(node, targetIndex);
        }
      }
    }

    const nodeLow = lowLinkByNode.get(node);
    const nodeIndex = nextIndexByNode.get(node);
    if (nodeLow !== nodeIndex) {
      return;
    }

    const component: string[] = [];
    const top = stackTop(stack);
    if (top === undefined) {
      return;
    }
    let member: string | undefined = top;
    while (member !== undefined) {
      stack.pop();
      onStack.delete(member);
      component.push(member);
      if (member === node) {
        break;
      }
      member = stackTop(stack);
    }
    if (component.length > 1) {
      components.push(component.toSorted());
    }
  };

  for (const node of [...graph.keys()].toSorted()) {
    if (!nextIndexByNode.has(node)) {
      strongConnect(node);
    }
  }

  return components.map((component) => component.join(" -> "));
};

interface ClassifiedModules {
  readonly keys: ReadonlyMap<string, string>;
  readonly levels: ReadonlyMap<string, number>;
  readonly unclassified: readonly string[];
}

interface ImportViolations {
  readonly bytes: string[];
  readonly cycleEdges: AnalyzedEdge[];
  readonly entrypoint: string[];
  readonly sameLevel: string[];
  readonly self: string[];
  readonly unresolved: string[];
  readonly upward: string[];
}

const classifyModules = (
  modules: readonly ParsedModule[]
): ClassifiedModules => {
  const levels = new Map<string, number>();
  const keys = new Map<string, string>();
  const unclassified: string[] = [];

  for (const parsed of modules) {
    const level = levelFor(parsed.rel);
    const key = moduleKeyFor(parsed.rel);
    if (level === null || key === null) {
      unclassified.push(parsed.rel);
      continue;
    }
    levels.set(parsed.rel, level);
    keys.set(parsed.rel, key);
  }

  return { keys, levels, unclassified };
};

const createImportViolations = (): ImportViolations => ({
  bytes: [],
  cycleEdges: [],
  entrypoint: [],
  sameLevel: [],
  self: [],
  unresolved: [],
  upward: [],
});

const pushImportViolations = (
  parsed: ParsedModule,
  reference: ImportReference,
  resolution: ImportResolution,
  classified: ClassifiedModules,
  violations: ImportViolations
): void => {
  if (resolution.kind === "external") {
    return;
  }
  if (resolution.kind === "unresolved") {
    violations.unresolved.push(
      `${parsed.rel}:${reference.line} cannot resolve ${reference.specifier}`
    );
    return;
  }

  const targetRel = resolution.target;
  if (targetRel === parsed.rel) {
    violations.self.push(`${parsed.rel}:${reference.line} imports itself`);
  }
  if (
    parsed.rel.startsWith("entrypoints/") &&
    targetRel.startsWith("entrypoints/")
  ) {
    violations.entrypoint.push(
      `${parsed.rel}:${reference.line} imports ${targetRel}`
    );
  }
  if (targetRel === BYTES_MODULE && !isBytesImporter(parsed.rel)) {
    violations.bytes.push(
      `${parsed.rel}:${reference.line} imports ${targetRel}`
    );
  }

  const sourceLevel = classified.levels.get(parsed.rel);
  const targetLevel = classified.levels.get(targetRel);
  const sourceKey = classified.keys.get(parsed.rel);
  const targetKey = classified.keys.get(targetRel);
  if (
    sourceLevel === undefined ||
    targetLevel === undefined ||
    sourceKey === undefined ||
    targetKey === undefined
  ) {
    return;
  }

  if (targetLevel > sourceLevel) {
    violations.upward.push(
      `${parsed.rel}:${reference.line} -> ${targetRel} (L${sourceLevel} -> L${targetLevel})`
    );
  }
  if (targetLevel === sourceLevel && sourceKey !== targetKey) {
    const edge = `${sourceKey}->${targetKey}`;
    if (!ALLOWED_SAME_LEVEL_EDGES.has(edge)) {
      violations.sameLevel.push(
        `${parsed.rel}:${reference.line} ${edge} (L${sourceLevel})`
      );
    }
  }
  if (sourceKey !== targetKey) {
    violations.cycleEdges.push({ from: sourceKey, to: targetKey });
  }
};

const checkImports = (
  modules: readonly ParsedModule[],
  files: ReadonlySet<string>,
  classified: ClassifiedModules
): ImportViolations => {
  const violations = createImportViolations();

  for (const parsed of modules) {
    for (const reference of parsed.imports) {
      const resolution = resolveImport(parsed.rel, reference.specifier, files);
      pushImportViolations(
        parsed,
        reference,
        resolution,
        classified,
        violations
      );
    }
  }

  return violations;
};

const buildGraph = (
  keys: ReadonlyMap<string, string>,
  edges: readonly AnalyzedEdge[]
): Map<string, Set<string>> => {
  const graph = new Map<string, Set<string>>();

  for (const key of keys.values()) {
    if (!graph.has(key)) {
      graph.set(key, new Set());
    }
  }
  for (const edge of edges) {
    graph.get(edge.from)?.add(edge.to);
  }

  return graph;
};

const scanAllSpecialUsage = (
  modules: readonly ParsedModule[]
): SpecialUsage => {
  const output: SpecialUsage = { browser: [], message: [], portal: [] };

  for (const parsed of modules) {
    scanSpecialUsage(parsed, output);
  }

  return output;
};

const analyze = (): Analysis => {
  const rels = allSourceFiles();
  const files = new Set(rels);
  const modules = rels.map(parseModule);
  const classified = classifyModules(modules);
  const violations = checkImports(modules, files, classified);
  const graph = buildGraph(classified.keys, violations.cycleEdges);
  const specialUsage = scanAllSpecialUsage(modules);

  return {
    bytesViolations: violations.bytes,
    browserViolations: specialUsage.browser,
    cycleViolations: findCycles(graph),
    entrypointViolations: violations.entrypoint,
    messageViolations: specialUsage.message,
    portalViolations: specialUsage.portal,
    sameLevelViolations: violations.sameLevel,
    selfImportViolations: violations.self,
    unclassifiedViolations: classified.unclassified,
    unresolvedViolations: violations.unresolved,
    upwardViolations: violations.upward,
  };
};

let cachedAnalysis: Analysis | undefined;

const analysis = (): Analysis => {
  if (cachedAnalysis === undefined) {
    cachedAnalysis = analyze();
  }
  return cachedAnalysis;
};

describe("uses hierarchy", () => {
  it("classifies every source module at one Parnas level", () => {
    expect(analysis().unclassifiedViolations).toStrictEqual([]);
  });

  it("resolves every internal import", () => {
    expect(analysis().unresolvedViolations).toStrictEqual([]);
  });

  it("never has an upward import", () => {
    expect(analysis().upwardViolations).toStrictEqual([]);
  });

  it("allows same-level imports only from the section 6 allow-list", () => {
    expect(analysis().sameLevelViolations).toStrictEqual([]);
  });

  it("keeps the module graph acyclic", () => {
    expect(analysis().cycleViolations).toStrictEqual([]);
  });

  it("has no self-importing module", () => {
    expect(analysis().selfImportViolations).toStrictEqual([]);
  });

  it("touches runtime messaging primitives only in protocol", () => {
    expect(analysis().messageViolations).toStrictEqual([]);
  });

  it("touches browser and chrome APIs only in adapters and entrypoints", () => {
    expect(analysis().browserViolations).toStrictEqual([]);
  });

  it("never imports another entrypoint", () => {
    expect(analysis().entrypointViolations).toStrictEqual([]);
  });

  it("never imports Portal under src/ui/overlay", () => {
    expect(analysis().portalViolations).toStrictEqual([]);
  });

  it("imports protocol/bytes only from its named callers", () => {
    expect(analysis().bytesViolations).toStrictEqual([]);
  });
});
