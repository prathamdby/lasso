/**
 * CSP-safe style adoption for the closed overlay shadow root.
 *
 * The branch is selected by probing the runtime, never by a browser version:
 * constructable sheets first, the Firefox 128-152 Xray unwrap second, and a
 * `<style>` element last. A sentinel rule is appended to the caller's CSS and
 * read back through `getComputedStyle`, so a page that silently blocks every
 * branch reports `styles-blocked` instead of mounting an unstyled overlay.
 */

export const STYLE_PROBE_ATTRIBUTE = "data-lasso-style-probe";
export const STYLE_PROBE_PROPERTY = "--lasso-style-probe";
export const STYLE_PROBE_VALUE = "lasso-styles-applied";

const STYLE_PROBE_RULE = `[${STYLE_PROBE_ATTRIBUTE}] { display: none; ${STYLE_PROBE_PROPERTY}: ${STYLE_PROBE_VALUE}; }`;
const SENTINEL_TAG = "span";
const STYLE_TAG = "style";

export type StyleAdoptionMethod = "adopted" | "wrapped-js" | "style-tag";

export type StyleAdoptionResult =
  | { readonly method: StyleAdoptionMethod; readonly ok: true }
  | { readonly ok: false; readonly reason: "styles-blocked" };

/**
 * Firefox exposes `wrappedJSObject` on its Xray-wrapped adopted-sheet array.
 * Declaring it as part of the target type keeps the unwrap branch assertion
 * free while every ordinary `CSSStyleSheet[]` stays assignable.
 */
export interface XrayStyleSheetArray extends Array<CSSStyleSheet> {
  readonly wrappedJSObject?: CSSStyleSheet[];
}

export interface AdoptStylesShadow {
  adoptedStyleSheets: XrayStyleSheetArray;
  readonly append: (...nodes: (Node | string)[]) => void;
  readonly host?: Element | undefined;
  readonly ownerDocument: Document;
}

export interface AdoptStylesOptions {
  readonly cssText: string;
  readonly createSheet?: (() => CSSStyleSheet) | undefined;
  readonly doc?: Document | undefined;
  readonly readProperty?:
    | ((element: Element, property: string) => string)
    | undefined;
  readonly shadow: AdoptStylesShadow;
  readonly win?: Window | undefined;
}

const blocked = (): StyleAdoptionResult => ({
  ok: false,
  reason: "styles-blocked",
});

const createDefaultSheet = (): CSSStyleSheet => new CSSStyleSheet();

const buildSheet = (
  cssText: string,
  createSheet: () => CSSStyleSheet
): CSSStyleSheet | undefined => {
  try {
    const sheet = createSheet();
    sheet.replaceSync(cssText);
    return sheet;
  } catch (error) {
    void error;
    return undefined;
  }
};

const pushStandardSheet = (
  shadow: AdoptStylesShadow,
  sheet: CSSStyleSheet
): boolean => {
  try {
    const existing = shadow.adoptedStyleSheets;
    if (typeof existing.push === "function") {
      existing.push(sheet);
      return true;
    }
    shadow.adoptedStyleSheets = [...existing, sheet];
    return true;
  } catch (error) {
    void error;
    return false;
  }
};

const pushWrappedSheet = (
  shadow: AdoptStylesShadow,
  sheet: CSSStyleSheet
): boolean => {
  try {
    const wrapped = shadow.adoptedStyleSheets.wrappedJSObject;
    if (wrapped === undefined) {
      return false;
    }
    wrapped.push(sheet);
    return true;
  } catch (error) {
    void error;
    return false;
  }
};

const appendStyleTag = (
  shadow: AdoptStylesShadow,
  doc: Document,
  cssText: string
): boolean => {
  try {
    const style = doc.createElement(STYLE_TAG);
    style.textContent = cssText;
    shadow.append(style);
    return true;
  } catch (error) {
    void error;
    return false;
  }
};

const readProbe = (
  sentinel: Element,
  property: string,
  options: AdoptStylesOptions,
  doc: Document
): boolean => {
  try {
    const { readProperty } = options;
    if (readProperty !== undefined) {
      return readProperty(sentinel, property).trim() === STYLE_PROBE_VALUE;
    }

    const win = options.win ?? doc.defaultView;
    if (win === null) {
      return false;
    }
    return (
      win.getComputedStyle(sentinel).getPropertyValue(property).trim() ===
      STYLE_PROBE_VALUE
    );
  } catch (error) {
    void error;
    return false;
  }
};

/**
 * Computed styles only resolve for a shadow tree that is in a document. When
 * the caller adopts before insertion, connect the host for the synchronous
 * probe and remove it again; the sheet is already in place, so no unstyled
 * frame exists and a blocked result leaves the host outside the document.
 */
const probeConnected = (
  shadow: AdoptStylesShadow,
  doc: Document,
  probe: () => boolean
): boolean => {
  const { host } = shadow;
  if (host === undefined || host.isConnected) {
    return probe();
  }

  try {
    doc.documentElement.append(host);
  } catch (error) {
    void error;
    return probe();
  }

  try {
    return probe();
  } finally {
    host.remove();
  }
};

/**
 * Adopt `cssText` into `shadow` and verify that the rules actually took effect.
 * The three mechanisms run in fallback order; the wrapped-JS branch is only
 * tried when the standard push throws, matching the Firefox Xray failure mode.
 */
export const adoptStyles = (
  options: AdoptStylesOptions
): StyleAdoptionResult => {
  const doc = options.doc ?? options.shadow.ownerDocument;
  const probeCss = `${options.cssText}\n${STYLE_PROBE_RULE}`;
  const sentinel = doc.createElement(SENTINEL_TAG);
  sentinel.setAttribute(STYLE_PROBE_ATTRIBUTE, "");

  try {
    options.shadow.append(sentinel);
  } catch (error) {
    void error;
    return blocked();
  }

  try {
    const verify = (): boolean =>
      probeConnected(options.shadow, doc, () =>
        readProbe(sentinel, STYLE_PROBE_PROPERTY, options, doc)
      );
    const createSheet = options.createSheet ?? createDefaultSheet;
    const sheet = buildSheet(probeCss, createSheet);
    let standardPushed = false;

    if (sheet !== undefined) {
      standardPushed = pushStandardSheet(options.shadow, sheet);
      if (standardPushed && verify()) {
        return { method: "adopted", ok: true };
      }
    }

    if (
      sheet !== undefined &&
      !standardPushed &&
      pushWrappedSheet(options.shadow, sheet) &&
      verify()
    ) {
      return { method: "wrapped-js", ok: true };
    }

    if (appendStyleTag(options.shadow, doc, probeCss) && verify()) {
      return { method: "style-tag", ok: true };
    }

    return blocked();
  } finally {
    sentinel.remove();
  }
};
