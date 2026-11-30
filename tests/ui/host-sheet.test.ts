import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { parse } from "postcss";
import type { AtRule, ChildNode, Declaration, Node, Root, Rule } from "postcss";
import { describe, expect, it } from "vitest";

const styleDirectory = fileURLToPath(
  new URL("../../src/ui/styles/", import.meta.url)
);

const styleFiles = [
  "host.css",
  "tokens.css",
  "base.css",
  "motion.css",
  "overlay.css",
  "popup.css",
] as const;

type StyleFile = (typeof styleFiles)[number];

const readStyle = (file: StyleFile): string =>
  readFileSync(path.join(styleDirectory, file), "utf-8");

const parseStyle = (file: StyleFile): Root =>
  parse(readStyle(file), { from: path.join(styleDirectory, file) });

const isAtRule = (node: Node): node is AtRule => node.type === "atrule";

const isRule = (node: Node): node is Rule => node.type === "rule";

const ancestorAtRules = (node: ChildNode): AtRule[] => {
  const ancestors: AtRule[] = [];
  let current: Node | undefined = node.parent;
  while (current) {
    if (isAtRule(current)) {
      ancestors.push(current);
    }
    current = current.parent;
  }
  return ancestors;
};

const insideMedia = (node: ChildNode, fragment: string): boolean =>
  ancestorAtRules(node).some(
    (atRule) => atRule.name === "media" && atRule.params.includes(fragment)
  );

const insideKeyframes = (node: ChildNode): boolean =>
  ancestorAtRules(node).some((atRule) => atRule.name.endsWith("keyframes"));

const declarationsIn = (root: Root): Declaration[] => {
  const declarations: Declaration[] = [];
  root.walkDecls((declaration) => {
    declarations.push(declaration);
  });
  return declarations;
};

const rulesIn = (root: Root): Rule[] => {
  const rules: Rule[] = [];
  root.walkRules((rule) => {
    rules.push(rule);
  });
  return rules;
};

const keyframesIn = (root: Root): string[] => {
  const names: string[] = [];
  root.walkAtRules("keyframes", (atRule) => {
    names.push(atRule.params);
  });
  return names;
};

const requireKeyframes = (root: Root, name: string): AtRule => {
  let match: AtRule | undefined;
  root.walkAtRules("keyframes", (atRule) => {
    if (atRule.params === name) {
      match = atRule;
    }
  });
  if (match === undefined) {
    throw new Error(`Missing keyframes: ${name}`);
  }
  return match;
};

const findRule = (root: Root, selector: string): Rule | undefined => {
  let match: Rule | undefined;
  for (const rule of rulesIn(root)) {
    if (rule.selector === selector) {
      match = rule;
    }
  }
  return match;
};

const requireRule = (root: Root, selector: string): Rule => {
  const rule = findRule(root, selector);
  if (!rule) {
    throw new Error(`Missing rule: ${selector}`);
  }
  return rule;
};

const requireFirstRule = (root: Root, selector: string): Rule => {
  for (const rule of rulesIn(root)) {
    if (rule.selector === selector) {
      return rule;
    }
  }
  throw new Error(`Missing rule: ${selector}`);
};

const findDecl = (rule: Rule, property: string): Declaration | undefined => {
  for (const node of rule.nodes) {
    if (node.type === "decl" && node.prop === property) {
      return node;
    }
  }
  return undefined;
};

const requireDecl = (rule: Rule, property: string): Declaration => {
  const declaration = findDecl(rule, property);
  if (!declaration) {
    throw new Error(`Missing declaration: ${property}`);
  }
  return declaration;
};

const normalized = (value: string): string =>
  value.replaceAll(/\s+/gu, " ").trim();

const selectorsIn = (root: Root): string[] =>
  rulesIn(root).map((rule) => rule.selector);

const expectHostReset = (rule: Rule): void => {
  for (const [property, value] of Object.entries(hostReset)) {
    const declaration = findDecl(rule, property);
    if (!declaration) {
      throw new Error(`Missing host declaration: ${property}`);
    }
    expect(normalized(declaration.value)).toBe(value);
    expect(declaration.important).toBeTruthy();
  }
};

const hostReset: Record<string, string> = {
  all: "initial",
  display: "block",
  position: "fixed",
  inset: "0",
  width: "auto",
  height: "auto",
  margin: "0",
  padding: "0",
  border: "0",
  background: "transparent",
  overflow: "visible",
  "z-index": "2147483647",
  "pointer-events": "none",
  "color-scheme": "dark",
};

const tokens: Record<string, string> = {
  "--v2-ground": "oklch(0.155 0.008 264)",
  "--v2-inset": "oklch(0.178 0.009 264)",
  "--v2-surface": "oklch(0.205 0.01 266)",
  "--v2-hover": "oklch(0.245 0.011 268)",
  "--v2-hover-2": "oklch(0.285 0.012 270)",
  "--v2-field": "oklch(0.26 0.011 268)",
  "--v2-line": "oklch(0.3 0.01 262)",
  "--v2-line-strong": "oklch(0.36 0.011 264)",
  "--v2-ink": "oklch(0.955 0.004 250)",
  "--v2-ink-2": "oklch(0.76 0.012 258)",
  "--v2-ink-3": "oklch(0.62 0.014 262)",
  "--v2-accent": "oklch(0.74 0.09 258)",
  "--v2-accent-tint": "oklch(0.74 0.09 258 / 0.14)",
  "--v2-green": "oklch(0.78 0.13 158)",
  "--v2-red": "oklch(0.72 0.14 22)",
  "--v2-red-tint": "oklch(0.72 0.14 22 / 0.16)",
  "--v2-edge": "oklch(1 0 0 / 0.07)",
  "--v2-edge-raised": "oklch(1 0 0 / 0.1)",
  "--v2-fill-quiet": "oklch(1 0 0 / 0.05)",
  "--v2-shade": "oklch(0.1 0.01 264 / 0.55)",
  "--v2-guide": "oklch(0.975 0.004 250)",
  "--v2-scrim": "oklch(0.12 0.01 264 / 0.56)",
  "--v2-r-chip": "6px",
  "--v2-r-card": "10px",
  "--v2-r-window": "14px",
  "--v2-r-row": "20px",
  "--v2-r-group": "24px",
  "--v2-r-pill": "999px",
  "--v2-font-sans":
    '"Lasso Geist", ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif',
  "--v2-font-mono":
    '"Lasso Geist Mono", ui-monospace, SFMono-Regular, Menlo, monospace',
  "--v2-text-xs": "11px",
  "--v2-text-chip": "11.5px",
  "--v2-text-sm": "12px",
  "--v2-text-btn": "12.5px",
  "--v2-text-md": "13px",
  "--v2-text-lg": "15px",
  "--v2-text-xl": "24px",
  "--v2-text-2xl": "34px",
  "--v2-lift": "0 1px 2px oklch(0 0 0 / 0.3)",
  "--v2-float":
    "0 0 0 1px var(--v2-shade), inset 0 0 0 1px var(--v2-edge-raised), inset 0 1px 0 var(--v2-fill-quiet), 0 2px 4px -1px oklch(0 0 0 / 0.2), 0 8px 28px oklch(0 0 0 / 0.34)",
  "--v2-ease-out-strong": "cubic-bezier(0.23, 1, 0.32, 1)",
};

const requiredComponents = [
  "v2-capsule",
  "v2-btn",
  "v2-chip",
  "v2-divider",
  "v2-segmented",
  "v2-pixel-loader",
  "v2-badge",
  "v2-loading-state",
  "v2-capture-hud",
  "v2-selection",
  "v2-hint-bar",
  "v2-notice",
  "v2-pop-row",
  "v2-setting-row",
  "v2-popup",
  "v2-sr-only",
];

const handleDirections = ["nw", "n", "ne", "e", "se", "s", "sw", "w"];

describe("host sheet", () => {
  it("keeps the hidden rule after :host so the shutter never sees the overlay [I17]", () => {
    const root = parseStyle("host.css");
    const hostRule = requireRule(root, ":host");
    const hiddenRule = requireRule(root, ":host([data-lasso-hidden])");
    const backdropRule = requireRule(root, ":host::backdrop");

    expect([
      root.nodes.indexOf(hiddenRule) > root.nodes.indexOf(hostRule),
      root.nodes.indexOf(backdropRule) > root.nodes.indexOf(hiddenRule),
    ]).toStrictEqual([true, true]);
  });

  it("resets every host property with inner-context importance", () => {
    const hostRule = requireRule(parseStyle("host.css"), ":host");
    expect(hostRule.nodes.length).toBeGreaterThan(0);
    expectHostReset(hostRule);
  });

  it("hides with !important visibility and paints no backdrop", () => {
    const root = parseStyle("host.css");
    const hidden = requireDecl(
      requireRule(root, ":host([data-lasso-hidden])"),
      "visibility"
    );
    const backdropRule = requireRule(root, ":host::backdrop");
    const backdropBackground = requireDecl(backdropRule, "background");
    const backdropDisplay = requireDecl(backdropRule, "display");

    expect([normalized(hidden.value), hidden.important]).toStrictEqual([
      "hidden",
      true,
    ]);
    expect([
      normalized(backdropBackground.value),
      backdropBackground.important,
      normalized(backdropDisplay.value),
      backdropDisplay.important,
    ]).toStrictEqual(["transparent", true, "none", true]);
  });

  it("imports the host sheet first, then tokens, base, and motion", () => {
    const root = parseStyle("overlay.css");
    const imports = root.nodes
      .filter(
        (node): node is AtRule =>
          node.type === "atrule" && node.name === "import"
      )
      .map((atRule) => atRule.params);

    expect(imports).toStrictEqual([
      '"./host.css"',
      '"./tokens.css"',
      '"./base.css"',
      '"./motion.css"',
    ]);
  });
});

describe("global style rules", () => {
  it("never declares visibility: visible", () => {
    const offenders: string[] = [];
    for (const file of styleFiles) {
      for (const declaration of declarationsIn(parseStyle(file))) {
        if (
          declaration.prop === "visibility" &&
          normalized(declaration.value).startsWith("visible")
        ) {
          offenders.push(`${file}: visibility: ${declaration.value}`);
        }
      }
    }
    expect(offenders).toStrictEqual([]);
  });

  it("never uses the all keyword for transitions", () => {
    const offenders: string[] = [];
    for (const file of styleFiles) {
      for (const declaration of declarationsIn(parseStyle(file))) {
        const isTransitionProperty =
          declaration.prop === "transition" ||
          declaration.prop.startsWith("transition-");
        if (isTransitionProperty && /\ball\b/u.test(declaration.value)) {
          offenders.push(`${file}: ${declaration.prop}: ${declaration.value}`);
        }
      }
    }
    expect(offenders).toStrictEqual([]);
  });

  it("uses px units only", () => {
    const offenders: string[] = [];
    for (const file of styleFiles) {
      for (const declaration of declarationsIn(parseStyle(file))) {
        if (/\b\d*\.?\d+rem\b/u.test(declaration.value)) {
          offenders.push(`${file}: ${declaration.prop}: ${declaration.value}`);
        }
      }
    }
    expect(offenders).toStrictEqual([]);
  });

  it("keeps every hover selector inside @media (hover: hover)", () => {
    const offenders: string[] = [];
    let hoverRuleCount = 0;
    for (const file of styleFiles) {
      for (const rule of rulesIn(parseStyle(file))) {
        if (!rule.selector.includes(":hover")) {
          continue;
        }
        hoverRuleCount += 1;
        if (!insideMedia(rule, "(hover: hover)")) {
          offenders.push(`${file}: ${rule.selector}`);
        }
      }
    }
    expect(offenders).toStrictEqual([]);
    expect(hoverRuleCount).toBeGreaterThan(0);
  });

  it("gates every animation and transition behind reduced motion [I17]", () => {
    const offenders: string[] = [];
    const allowlisted: string[] = [];
    let motionDeclarationCount = 0;

    for (const file of styleFiles) {
      for (const declaration of declarationsIn(parseStyle(file))) {
        if (
          !/^(?:animation|transition)(?:-|$)/u.test(declaration.prop) ||
          insideKeyframes(declaration)
        ) {
          continue;
        }

        motionDeclarationCount += 1;

        if (insideMedia(declaration, "prefers-reduced-motion: no-preference")) {
          continue;
        }

        const parentRule = declaration.parent;
        const isBadgeFade =
          insideMedia(declaration, "prefers-reduced-motion: reduce") &&
          declaration.prop === "transition" &&
          normalized(declaration.value) === "opacity 200ms ease-out" &&
          parentRule !== undefined &&
          isRule(parentRule) &&
          parentRule.selector === ".v2-badge";
        const isBadgeEnterFade =
          insideMedia(declaration, "prefers-reduced-motion: reduce") &&
          declaration.prop === "animation" &&
          normalized(declaration.value) === "v2-badge-fade 200ms ease-out" &&
          parentRule !== undefined &&
          isRule(parentRule) &&
          normalized(parentRule.selector) ===
            ".v2-badge--enter, .v2-badge--pop";

        if (isBadgeFade || isBadgeEnterFade) {
          allowlisted.push(`${file}: ${declaration.value}`);
          continue;
        }

        offenders.push(
          `${file}: ${declaration.prop}: ${declaration.value} (${parentRule?.type ?? "unknown"})`
        );
      }
    }

    expect(offenders).toStrictEqual([]);
    expect(motionDeclarationCount).toBeGreaterThan(0);
    expect(allowlisted).toStrictEqual([
      "motion.css: opacity 200ms ease-out",
      "motion.css: v2-badge-fade 200ms ease-out",
    ]);
  });

  it("keeps the reduced-motion badge fade opacity-only", () => {
    const fade = requireKeyframes(parseStyle("motion.css"), "v2-badge-fade");
    const properties: string[] = [];
    fade.walkDecls((declaration) => {
      properties.push(declaration.prop);
    });

    expect(properties).toStrictEqual(["opacity", "opacity"]);
  });

  it("defines the required keyframes", () => {
    const keyframes = keyframesIn(parseStyle("motion.css"));
    expect(keyframes.slice(0, 5)).toStrictEqual([
      "v2-pixel-on",
      "v2-shimmer-text",
      "v2-badge-pop",
      "v2-toolbar-enter",
      "v2-hud-exit",
    ]);
  });

  it("applies the documented durations and easings", () => {
    const root = parseStyle("motion.css");
    const animations = [
      ".v2-badge--pop",
      ".v2-toolbar--enter",
      ".v2-capture-hud--exit",
    ].map((selector) =>
      normalized(requireDecl(requireRule(root, selector), "animation").value)
    );

    expect(animations).toStrictEqual([
      "v2-badge-pop 200ms var(--v2-ease-out-strong) both",
      "v2-toolbar-enter 220ms var(--v2-ease-out-strong) both",
      "v2-hud-exit 140ms var(--v2-ease-out-strong) forwards",
    ]);
  });
});

describe("tokens", () => {
  it("commits every V2 token verbatim on :host, :root", () => {
    const root = parseStyle("tokens.css");
    const declared = new Map<string, string>();
    for (const declaration of declarationsIn(root)) {
      if (declaration.prop.startsWith("--v2-")) {
        declared.set(declaration.prop, normalized(declaration.value));
      }
    }

    for (const [name, value] of Object.entries(tokens)) {
      expect(declared.get(name)).toBe(value);
    }

    const selector = selectorsIn(root).join(" ");
    expect(selector).toContain(":host");
    expect(selector).toContain(":root");
  });
});

describe("component coverage", () => {
  it("styles every component class across base, overlay, and popup", () => {
    const selectors = [
      ...selectorsIn(parseStyle("base.css")),
      ...selectorsIn(parseStyle("overlay.css")),
      ...selectorsIn(parseStyle("popup.css")),
    ].join(" ");

    for (const component of requiredComponents) {
      expect(selectors).toContain(`.${component}`);
    }
  });

  it("gives all eight handles 24px hit targets", () => {
    const root = parseStyle("overlay.css");
    const selectors = selectorsIn(root).join(" ");
    for (const direction of handleDirections) {
      expect(selectors).toContain(`.v2-handle--${direction}`);
    }

    const handle = requireRule(root, ".v2-handle");
    expect(normalized(requireDecl(handle, "width").value)).toBe("24px");
    expect(normalized(requireDecl(handle, "height").value)).toBe("24px");
    expect(normalized(requireDecl(handle, "pointer-events").value)).toBe(
      "auto"
    );
  });

  it("draws a 1.5px accent focus-visible ring", () => {
    const rings: string[] = [];
    for (const file of styleFiles) {
      for (const rule of rulesIn(parseStyle(file))) {
        if (!rule.selector.includes(":focus-visible")) {
          continue;
        }
        const outline = findDecl(rule, "outline");
        if (outline) {
          rings.push(normalized(outline.value));
        }
      }
    }

    expect(rings).toContain("1.5px solid var(--v2-accent)");
  });
});

describe("component recipes", () => {
  it("keeps the divider an <hr> hairline with no UA chrome", () => {
    const divider = requireRule(parseStyle("base.css"), ".v2-divider");
    const expected: Record<string, string> = {
      border: "0",
      margin: "0 4px",
      width: "1px",
      height: "16px",
      background: "var(--v2-line-strong)",
    };

    for (const [property, value] of Object.entries(expected)) {
      expect(normalized(requireDecl(divider, property).value)).toBe(value);
    }
  });

  it("sizes the segmented sm track at 28px and md at 32px", () => {
    const root = parseStyle("base.css");
    const base = requireFirstRule(root, ".v2-segmented");
    const sm = requireRule(root, ".v2-segmented--sm");
    const md = requireRule(root, ".v2-segmented--md");

    expect(normalized(requireDecl(base, "padding").value)).toBe("2px");
    expect(normalized(requireDecl(sm, "height").value)).toBe("28px");
    expect(normalized(requireDecl(md, "height").value)).toBe("32px");
  });

  it("keeps popup rows and setting rows at 40px", () => {
    const root = parseStyle("base.css");
    const popRow = requireRule(root, ".v2-pop-row");
    const settingRow = requireRule(root, ".v2-setting-row");

    expect(normalized(requireDecl(popRow, "height").value)).toBe("40px");
    expect(normalized(requireDecl(settingRow, "min-height").value)).toBe(
      "40px"
    );
  });

  it("styles all three notice tones", () => {
    const selectors = selectorsIn(parseStyle("base.css")).join(" ");

    for (const tone of ["info", "warning", "critical"]) {
      expect(selectors).toContain(`.v2-notice--${tone}`);
    }
  });

  it("shares the HUD recipe in base and keeps only the dock in overlay", () => {
    const base = requireFirstRule(parseStyle("base.css"), ".v2-capture-hud");
    const dock = requireFirstRule(parseStyle("overlay.css"), ".v2-capture-hud");

    expect(normalized(requireDecl(base, "box-shadow").value)).toBe(
      "0 0 0 1px var(--v2-shade), inset 0 0 0 1px var(--v2-edge-raised), inset 0 1px 0 var(--v2-fill-quiet), 0 2px 4px -1px oklch(0 0 0 / 0.2), 0 8px 28px oklch(0 0 0 / 0.34)"
    );
    expect(normalized(requireDecl(base, "display").value)).toBe("inline-flex");
    expect(normalized(requireDecl(dock, "position").value)).toBe("fixed");
    expect(normalized(requireDecl(dock, "bottom").value)).toBe("24px");
    expect(normalized(requireDecl(dock, "transform").value)).toBe(
      "translateX(-50%)"
    );
  });

  it("keeps the inline popup HUD compact in 320px", () => {
    const root = parseStyle("popup.css");
    const hud = requireRule(root, ".v2-popup .v2-capture-hud");

    expect(normalized(requireDecl(hud, "width").value)).toBe("100%");
    expect(normalized(requireDecl(hud, "max-width").value)).toBe("none");
    expect(normalized(requireDecl(hud, "flex-wrap").value)).toBe("wrap");
  });

  it("paints the guide line and scrims outside the selection", () => {
    const root = parseStyle("overlay.css");
    const selection = requireRule(root, ".v2-selection");
    const hover = requireRule(root, '.v2-selection[data-tone="hover"]');
    const member = requireRule(root, '.v2-selection[data-tone="member"]');

    expect({
      hoverShadow: normalized(requireDecl(hover, "box-shadow").value),
      memberOutline: normalized(requireDecl(member, "outline").value),
      pointerEvents: normalized(requireDecl(selection, "pointer-events").value),
      selectionShadow: normalized(requireDecl(selection, "box-shadow").value),
      scrimSelectors: selectorsIn(root).filter(
        (selector) => selector === ".v2-scrim"
      ),
    }).toStrictEqual({
      hoverShadow:
        "0 0 0 1px var(--v2-accent), 0 0 0 3px var(--v2-accent-tint)",
      memberOutline: "1px dashed var(--v2-accent)",
      pointerEvents: "none",
      selectionShadow:
        "0 0 0 1px var(--v2-guide), 0 0 0 2px color-mix(in oklch, var(--v2-shade) 50%, transparent), 0 0 0 4000px var(--v2-scrim)",
      scrimSelectors: [],
    });
  });

  it("paints directional handle pills and corner squares", () => {
    const root = parseStyle("overlay.css");
    const ruleFor = (fragment: string): Rule => {
      for (const rule of rulesIn(root)) {
        if (rule.selector.includes(fragment)) {
          return rule;
        }
      }
      throw new Error(`Missing rule containing: ${fragment}`);
    };
    const corner = ruleFor(".v2-handle::after");
    const vertical = ruleFor(".v2-handle--n::after");
    const horizontal = ruleFor(".v2-handle--e::after");

    expect({
      cornerBackground: normalized(requireDecl(corner, "background").value),
      cornerHeight: normalized(requireDecl(corner, "height").value),
      cornerWidth: normalized(requireDecl(corner, "width").value),
      horizontalHeight: normalized(requireDecl(horizontal, "height").value),
      horizontalWidth: normalized(requireDecl(horizontal, "width").value),
      verticalHeight: normalized(requireDecl(vertical, "height").value),
      verticalWidth: normalized(requireDecl(vertical, "width").value),
    }).toStrictEqual({
      cornerBackground: "var(--v2-guide)",
      cornerHeight: "8px",
      cornerWidth: "8px",
      horizontalHeight: "16px",
      horizontalWidth: "4px",
      verticalHeight: "4px",
      verticalWidth: "16px",
    });
  });

  it("places the quick preview at 76px and the popup at 320px", () => {
    const preview = requireRule(parseStyle("overlay.css"), ".v2-quick-preview");
    const body = requireRule(parseStyle("popup.css"), "body");

    expect(normalized(requireDecl(preview, "top").value)).toBe("76px");
    expect(normalized(requireDecl(body, "width").value)).toBe("320px");
  });
});
