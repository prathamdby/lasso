import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

import { parse } from "postcss";
import type { AtRule, Declaration, Node, Root } from "postcss";

interface BundleFile {
  bytes: Uint8Array;
  path: string;
  relativePath: string;
  text: string;
}

interface TargetBundle {
  files: BundleFile[];
  name: string;
}

interface CssSource {
  css: string;
  name: string;
}

interface ParsedSheet {
  name: string;
  root: Root;
}

interface KeyframesInfo {
  propertyNames: string[];
}

const OUTPUT_ROOT = ".output";
const TARGET_NAMES = ["chrome-mv3", "firefox-mv3", "safari-mv3"] as const;
const OVERLAY_BUDGET_BYTES = 160 * 1024;
const BACKGROUND_BUDGET_BYTES = 60 * 1024;
const TEXT_DECODER = new TextDecoder();
const DELEGATE_EVENTS_PATTERN = /\bdelegateEvents\s*\(/u;
const DELEGATED_EVENT_PATTERN =
  /\$\$(?:click|dblclick|contextmenu|mousedown|mouseup|mousemove|mouseover|mouseout|pointerdown|pointerup|pointermove|pointerover|pointerout|pointerenter|pointerleave|pointercancel|input|change|keydown|keyup|keypress|focusin|focusout|submit|reset|select|toggle|touchstart|touchend|touchmove|scroll|wheel)\b/u;
const DEBUGGER_API_PATTERN =
  /(?:chrome|browser)\s*(?:\.\s*debugger\b|\[\s*["']debugger["']\s*\])/u;
const TEMPLATE_STRING_PATTERN = /`(?<value>(?:[^`\\]|\\.)*)`/gsu;
const DOUBLE_STRING_PATTERN = /"(?<value>(?:[^"\\]|\\.)*)"/gsu;
const SINGLE_STRING_PATTERN = /'(?<value>(?:[^'\\]|\\.)*)'/gsu;
const CSS_HINT_PATTERN =
  /:host\b|@media\b|@keyframes\b|@supports\b|\b(?:animation|transition|visibility)\s*:/u;
const ANIMATION_PROPERTIES = new Set([
  "animation",
  "animation-name",
  "transition",
  "transition-property",
]);
const TIME_PATTERN = /^-?(?:\d+|\d*\.\d+)(?:ms|s)$/u;
const NUMBER_PATTERN = /^-?(?:\d+|\d*\.\d+)$/u;
const ANIMATION_FUNCTION_PATTERN = /\b(?:cubic-bezier|steps|linear)\([^)]*\)/gu;
const ALL_VALUE_PATTERN = /(?:^|[\s,])all(?:[\s,]|$)/u;
const IMPORTANT_PATTERN = /\s*!\s*important\s*$/iu;
const VENDOR_PREFIX_PATTERN = /^-(?:webkit|moz|ms|o)-/u;
const ANIMATION_KEYWORDS = new Set([
  "alternate",
  "alternate-reverse",
  "backwards",
  "both",
  "ease",
  "ease-in",
  "ease-in-out",
  "ease-out",
  "forwards",
  "infinite",
  "linear",
  "none",
  "normal",
  "paused",
  "reverse",
  "running",
  "step-end",
  "step-start",
]);

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : "Unknown error";

const collectFiles = async (directory: string): Promise<string[]> => {
  const entries = await readdir(directory, { withFileTypes: true });
  const groups = await Promise.all(
    entries.map((entry) => {
      const fullPath = path.join(directory, entry.name);

      if (entry.isDirectory()) {
        return collectFiles(fullPath);
      }

      if (entry.isFile()) {
        return [fullPath];
      }

      return [];
    })
  );

  return groups.flat();
};

const readTarget = async (name: string): Promise<TargetBundle> => {
  const root = path.join(OUTPUT_ROOT, name);
  const paths = await collectFiles(root);
  const relevant = paths.filter((filePath) => {
    const extension = path.extname(filePath).toLowerCase();

    return (
      extension === ".js" ||
      extension === ".css" ||
      path.basename(filePath) === "manifest.json"
    );
  });
  const files = await Promise.all(
    relevant.map(async (filePath): Promise<BundleFile> => {
      const bytes = await readFile(filePath);

      return {
        bytes,
        path: filePath,
        relativePath: path.relative(root, filePath),
        text: TEXT_DECODER.decode(bytes),
      };
    })
  );

  return { files, name };
};

const escapeForLabel = (value: string): string => value.replaceAll("\\", "/");

const unescapeCss = (value: string): string =>
  value
    .replaceAll("\\n", "\n")
    .replaceAll("\\r", "\r")
    .replaceAll("\\t", "\t")
    .replaceAll("\\`", "`")
    .replaceAll('\\"', '"')
    .replaceAll("\\'", "'")
    .replaceAll("\\\\", "\\");

const looksLikeCss = (value: string): boolean =>
  value.includes("{") && value.includes("}") && CSS_HINT_PATTERN.test(value);

const extractInlineCss = (source: string): CssSource[] => {
  const sources: CssSource[] = [];
  const patterns = [
    TEMPLATE_STRING_PATTERN,
    DOUBLE_STRING_PATTERN,
    SINGLE_STRING_PATTERN,
  ];
  let index = 0;

  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) {
      const captured = match.groups?.value;

      if (captured === undefined) {
        continue;
      }

      const css = unescapeCss(captured);

      if (!looksLikeCss(css)) {
        continue;
      }

      index += 1;
      sources.push({ css, name: `inline-css-${index}` });
    }
  }

  return sources;
};

const collectCssSources = (bundle: TargetBundle): CssSource[] => {
  const sources: CssSource[] = [];

  for (const file of bundle.files) {
    if (path.extname(file.path).toLowerCase() === ".css") {
      sources.push({
        css: file.text,
        name: `${bundle.name}/${escapeForLabel(file.relativePath)}`,
      });
    }
  }

  for (const file of bundle.files) {
    if (path.basename(file.path) === "overlay.js") {
      for (const source of extractInlineCss(file.text)) {
        sources.push({
          css: source.css,
          name: `${bundle.name}/${escapeForLabel(file.relativePath)}#${source.name}`,
        });
      }
    }
  }

  return sources;
};

const parseSheets = (
  sources: readonly CssSource[],
  errors: string[]
): ParsedSheet[] => {
  const sheets: ParsedSheet[] = [];

  for (const source of sources) {
    try {
      sheets.push({ name: source.name, root: parse(source.css) });
    } catch (error) {
      errors.push(`${source.name}: invalid CSS (${errorMessage(error)})`);
    }
  }

  return sheets;
};

const normalizeProperty = (value: string): string =>
  value.trim().toLowerCase().replace(VENDOR_PREFIX_PATTERN, "");

const normalizeValue = (value: string): string =>
  value.replace(IMPORTANT_PATTERN, "").trim().toLowerCase();

const isAtRule = (node: Node): node is AtRule => node.type === "atrule";

const contextOf = (node: Node): "base" | "no-preference" | "reduce" => {
  let current: Node | undefined = node.parent;

  while (current !== undefined) {
    if (isAtRule(current) && current.name.toLowerCase() === "media") {
      const params = normalizeValue(current.params);

      if (
        params.includes("prefers-reduced-motion") &&
        params.includes("no-preference")
      ) {
        return "no-preference";
      }

      if (
        params.includes("prefers-reduced-motion") &&
        params.includes("reduce")
      ) {
        return "reduce";
      }
    }

    current = current.parent;
  }

  return "base";
};

const isInsideKeyframes = (node: Node): boolean => {
  let current: Node | undefined = node.parent;

  while (current !== undefined) {
    if (isAtRule(current) && current.name.toLowerCase().endsWith("keyframes")) {
      return true;
    }

    current = current.parent;
  }

  return false;
};

const collectKeyframes = (root: Root): Map<string, KeyframesInfo> => {
  const keyframes = new Map<string, KeyframesInfo>();

  root.walkAtRules((atRule) => {
    if (!atRule.name.toLowerCase().endsWith("keyframes")) {
      return;
    }

    const name = atRule.params
      .trim()
      .replace(/^["']/u, "")
      .replace(/["']$/u, "");
    const propertyNames: string[] = [];

    atRule.walkDecls((declaration) => {
      propertyNames.push(normalizeProperty(declaration.prop));
    });

    keyframes.set(name, { propertyNames });
  });

  return keyframes;
};

const transitionOnlyOpacity = (value: string): boolean => {
  const normalized = normalizeValue(value);

  if (normalized === "none") {
    return true;
  }

  for (const part of normalized.split(",")) {
    const [first] = part.trim().split(/\s+/u);

    if (first === undefined) {
      return false;
    }

    if (first.replace(VENDOR_PREFIX_PATTERN, "") !== "opacity") {
      return false;
    }
  }

  return true;
};

const extractAnimationNames = (value: string): string[] => {
  const names: string[] = [];

  for (const part of normalizeValue(value).split(",")) {
    const withoutFunctions = part.replaceAll(ANIMATION_FUNCTION_PATTERN, " ");
    const tokens = withoutFunctions.trim().split(/\s+/u);

    for (const token of tokens) {
      const clean = token.replace(/^["']/u, "").replace(/["']$/u, "");

      if (clean === "" || ANIMATION_KEYWORDS.has(clean)) {
        continue;
      }

      if (TIME_PATTERN.test(clean) || NUMBER_PATTERN.test(clean)) {
        continue;
      }

      names.push(clean);
      break;
    }
  }

  return names;
};

const animationOnlyOpacity = (
  value: string,
  keyframes: ReadonlyMap<string, KeyframesInfo>
): boolean => {
  const normalized = normalizeValue(value);

  if (normalized === "none") {
    return true;
  }

  const names = extractAnimationNames(normalized);

  if (names.length === 0) {
    return false;
  }

  for (const name of names) {
    const info = keyframes.get(name);

    if (info === undefined) {
      return false;
    }

    for (const property of info.propertyNames) {
      if (property !== "opacity") {
        return false;
      }
    }
  }

  return true;
};

const checkDeclarations = (
  sheet: ParsedSheet,
  keyframes: ReadonlyMap<string, KeyframesInfo>,
  errors: string[]
): void => {
  sheet.root.walkDecls((declaration: Declaration) => {
    const property = normalizeProperty(declaration.prop);
    const value = normalizeValue(declaration.value);

    if (property === "visibility" && value.startsWith("visible")) {
      errors.push(`${sheet.name}: visibility: visible is forbidden`);
    }

    if (
      (property === "transition" || property === "transition-property") &&
      ALL_VALUE_PATTERN.test(value)
    ) {
      errors.push(`${sheet.name}: ${property}: all is forbidden`);
    }

    if (!ANIMATION_PROPERTIES.has(property) || isInsideKeyframes(declaration)) {
      return;
    }

    const context = contextOf(declaration);

    if (context === "no-preference") {
      return;
    }

    if (context === "base") {
      errors.push(
        `${sheet.name}: ${property} is outside @media (prefers-reduced-motion: no-preference)`
      );
      return;
    }

    const opacityOnly =
      property === "animation" || property === "animation-name"
        ? animationOnlyOpacity(value, keyframes)
        : transitionOnlyOpacity(value);

    if (!opacityOnly) {
      errors.push(
        `${sheet.name}: reduced-motion ${property} must animate only opacity`
      );
    }
  });
};

const checkHostOrder = (
  sources: readonly CssSource[],
  errors: string[]
): void => {
  const overlaySources = sources.filter((source) =>
    source.css.includes(":host")
  );

  if (overlaySources.length === 0) {
    errors.push("overlay CSS: :host rule is missing");
    return;
  }

  const combined = overlaySources.map((source) => source.css).join("\n");
  let root: Root;

  try {
    root = parse(combined);
  } catch (error) {
    errors.push(
      `overlay CSS: cannot parse host sheet (${errorMessage(error)})`
    );
    return;
  }

  let hostIndex = -1;
  let hiddenIndex = -1;
  let ruleIndex = 0;

  root.walkRules((rule) => {
    const selectors = new Set(
      rule.selectors.map((selector) => selector.replaceAll(/\s+/gu, ""))
    );

    if (selectors.has(":host")) {
      hostIndex = ruleIndex;
    }

    if (selectors.has(":host([data-lasso-hidden])")) {
      hiddenIndex = ruleIndex;
    }

    ruleIndex += 1;
  });

  if (hostIndex === -1) {
    errors.push("overlay CSS: :host rule is missing");
    return;
  }

  if (hiddenIndex === -1) {
    errors.push("overlay CSS: :host([data-lasso-hidden]) rule is missing");
    return;
  }

  if (hiddenIndex <= hostIndex) {
    errors.push(
      "overlay CSS: :host([data-lasso-hidden]) must follow :host in the overlay sheet"
    );
  }
};

const checkCss = (bundle: TargetBundle, errors: string[]): void => {
  const sources = collectCssSources(bundle);
  const sheets = parseSheets(sources, errors);
  const keyframes = new Map<string, KeyframesInfo>();

  for (const sheet of sheets) {
    for (const [name, info] of collectKeyframes(sheet.root)) {
      keyframes.set(name, info);
    }
  }

  for (const sheet of sheets) {
    checkDeclarations(sheet, keyframes, errors);
  }

  checkHostOrder(sources, errors);
};

const checkScripts = (bundle: TargetBundle, errors: string[]): void => {
  const overlays = bundle.files.filter(
    (file) => path.basename(file.path) === "overlay.js"
  );
  const backgrounds = bundle.files.filter(
    (file) => path.basename(file.path) === "background.js"
  );

  if (overlays.length === 0) {
    errors.push(`${bundle.name}: overlay.js is missing`);
  }

  if (backgrounds.length === 0) {
    errors.push(`${bundle.name}: background.js is missing`);
  }

  for (const file of bundle.files) {
    if (path.extname(file.path).toLowerCase() !== ".js") {
      continue;
    }

    if (DEBUGGER_API_PATTERN.test(file.text)) {
      errors.push(
        `${bundle.name}/${escapeForLabel(file.relativePath)}: references a debugger API`
      );
    }
  }

  for (const file of overlays) {
    if (DELEGATE_EVENTS_PATTERN.test(file.text)) {
      errors.push(
        `${bundle.name}/${escapeForLabel(file.relativePath)}: contains delegateEvents(`
      );
    }

    if (DELEGATED_EVENT_PATTERN.test(file.text)) {
      errors.push(
        `${bundle.name}/${escapeForLabel(file.relativePath)}: contains a delegated $$ event handler`
      );
    }
  }
};

const checkManifest = (bundle: TargetBundle, errors: string[]): void => {
  const manifests = bundle.files.filter(
    (file) => path.basename(file.path) === "manifest.json"
  );

  if (manifests.length === 0) {
    errors.push(`${bundle.name}: manifest.json is missing`);
    return;
  }

  for (const file of manifests) {
    if (file.text.includes('"debugger"')) {
      errors.push(
        `${bundle.name}/${escapeForLabel(file.relativePath)}: declares the "debugger" permission`
      );
    }
  }
};

const checkBudget = (
  bundle: TargetBundle,
  fileName: string,
  budget: number,
  errors: string[]
): void => {
  const files = bundle.files.filter(
    (file) => path.basename(file.path) === fileName
  );

  if (files.length === 0) {
    return;
  }

  for (const file of files) {
    if (file.bytes.length > budget) {
      errors.push(
        `${bundle.name}/${escapeForLabel(file.relativePath)}: ${(file.bytes.length / 1024).toFixed(1)} KB exceeds the ${(budget / 1024).toFixed(0)} KB budget`
      );
    }
  }
};

const main = async (): Promise<void> => {
  const errors: string[] = [];
  const missing = TARGET_NAMES.filter(
    (name) => !existsSync(path.join(OUTPUT_ROOT, name))
  );

  if (missing.length > 0) {
    throw new Error(
      `Missing build output for ${missing.join(", ")}. Run bun run build, build:firefox, and build:safari first.`
    );
  }

  const targets = await Promise.all(TARGET_NAMES.map(readTarget));

  for (const bundle of targets) {
    checkScripts(bundle, errors);
    checkManifest(bundle, errors);
    checkCss(bundle, errors);
    checkBudget(bundle, "overlay.js", OVERLAY_BUDGET_BYTES, errors);
    checkBudget(bundle, "background.js", BACKGROUND_BUDGET_BYTES, errors);

    const overlay = bundle.files.find(
      (file) => path.basename(file.path) === "overlay.js"
    );
    const background = bundle.files.find(
      (file) => path.basename(file.path) === "background.js"
    );

    console.log(
      `${bundle.name}: overlay.js ${overlay === undefined ? "missing" : `${(overlay.bytes.length / 1024).toFixed(1)} KB`}, background.js ${background === undefined ? "missing" : `${(background.bytes.length / 1024).toFixed(1)} KB`}`
    );
  }

  if (errors.length > 0) {
    for (const error of errors) {
      console.error(`- ${error}`);
    }

    throw new Error(`${errors.length} bundle issue(s)`);
  }

  console.log("Bundle checks passed.");
};

try {
  await main();
} catch (error) {
  console.error(`check-bundle: ${errorMessage(error)}`);
  process.exitCode = 1;
}
