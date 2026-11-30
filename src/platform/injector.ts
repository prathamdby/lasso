/**
 * How the overlay enters a tab.
 *
 * Injection is attempted only for a URL class the browser can script, and the
 * injection error is the final authority: a tab can navigate between the URL
 * read and the script call, so a failure is reclassified against the live tab
 * before it is reported. A live session always wins over a fresh injection.
 */

import { browser } from "wxt/browser";

import type { BrowserKind } from "./capabilities";

export type UrlClass = "allowed" | "browser-protected" | "file-needs-access";

export type RestrictedReason =
  | Exclude<UrlClass, "allowed">
  | "styles-blocked"
  | "gone";

export interface UrlClassification {
  readonly kind: UrlClass;
  readonly directCaptureAllowed: boolean;
}

export interface ClassifyOptions {
  readonly fileSchemeAccess?: boolean;
}

export interface OverlayLive {
  readonly ok: true;
  readonly state: "live" | "booted" | "present" | "reconnected";
  readonly nonce: string;
}

export interface OverlayRestricted {
  readonly ok: false;
  readonly reason: RestrictedReason;
}

export type EnsureOverlayResult = OverlayLive | OverlayRestricted;

export interface InjectorTab {
  readonly url?: string;
}

export interface InjectionTarget {
  readonly tabId: number;
  readonly frameIds: readonly number[];
}

export interface ScriptInjection {
  readonly target: InjectionTarget;
  readonly files: readonly string[];
}

export interface InjectionResult {
  readonly result?: unknown;
}

export interface InjectorBrowser {
  readonly tabs: {
    readonly get: (tabId: number) => Promise<InjectorTab>;
  };
  readonly scripting: {
    readonly executeScript: (
      injection: ScriptInjection
    ) => Promise<readonly InjectionResult[]>;
  };
  readonly extension?: {
    readonly isAllowedFileSchemeAccess?: () => boolean | Promise<boolean>;
  };
}

export type FileSchemeAccessCheck = () => boolean | Promise<boolean>;

export interface EnsureOverlayDeps {
  readonly browser?: InjectorBrowser;
  readonly browserKind?: BrowserKind;
  /** Returns the live nonce for `tabId`, or undefined when no session exists. */
  readonly hasLiveSession?: (tabId: number) => string | undefined;
  readonly isAllowedFileSchemeAccess?: FileSchemeAccessCheck;
}

export const OVERLAY_SCRIPT = "/overlay.js";

const OVERLAY_STYLES_BLOCKED_STATE = "styles-blocked";

// One alternation replaces twelve set entries and four host conditionals.
const BROWSER_UI_PROTOCOLS =
  /^(?:about|brave|chrome|chrome-extension|chrome-search|chrome-untrusted|devtools|edge|moz-extension|resource|safari-web-extension|view-source):$/u;
const FIREFOX_RESTRICTED_HOSTS =
  /^(?:(?:accounts-static|content)\.cdn\.mozilla\.net|(?:accounts|api\.accounts|oauth\.accounts|profile\.accounts)\.firefox\.com|(?:addons|install|support|discovery\.addons)\.mozilla\.org|sync\.services\.mozilla\.com)$/u;
const STORE_URL =
  /^(?:chromewebstore\.google\.com|addons\.mozilla\.org)(?:\/|$)|^(?:chrome\.google\.com\/webstore|microsoftedge\.microsoft\.com\/addons)/iu;
const LIVE_STATE = /^(?:booted|present|reconnected)$/u;

const STYLES_BLOCKED_PATTERN =
  /styles?(?:-blocked|heet)|adopt(?:ing)? styles/iu;
const FILE_ACCESS_PATTERN =
  /file:|\bfile (?:scheme|url|access)\b|isallowedfileschemeaccess/iu;
const GONE_PATTERN =
  /no tab|invalid tab|tab (?:was|has been|is) closed|no frame|frame .*? (?:removed|not found)|could not establish connection|receiving end|extension context invalidated|document .*? not found/iu;
const PROTECTED_PATTERN =
  /cannot access|cannot be scripted|not allowed|blocked|restricted|permission/iu;

const PROTECTED_URL: UrlClassification = {
  directCaptureAllowed: false,
  kind: "browser-protected",
};

const extensionBrowser = browser as unknown as InjectorBrowser | undefined;

const classification = (
  kind: UrlClass,
  directCaptureAllowed: boolean
): UrlClassification => ({ kind, directCaptureAllowed });

const restricted = (reason: RestrictedReason): OverlayRestricted => ({
  ok: false,
  reason,
});

export const classifyUrl = (
  url: string | undefined,
  browserKind: BrowserKind = "unknown",
  options: ClassifyOptions = {}
): UrlClassification => {
  const raw = url?.trim() ?? "";
  if (raw.length === 0) {
    return PROTECTED_URL;
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return PROTECTED_URL;
  }

  const protocol = parsed.protocol.toLowerCase();

  if (protocol === "file:") {
    return options.fileSchemeAccess === true
      ? classification("allowed", true)
      : classification("file-needs-access", false);
  }

  if (protocol === "http:" || protocol === "https:") {
    const host = parsed.hostname.toLowerCase();
    const path = parsed.pathname.toLowerCase();
    if (
      STORE_URL.test(host + path) ||
      (browserKind === "firefox" && FIREFOX_RESTRICTED_HOSTS.test(host))
    ) {
      return PROTECTED_URL;
    }
    return path.endsWith(".pdf")
      ? classification("browser-protected", true)
      : classification("allowed", true);
  }

  return BROWSER_UI_PROTOCOLS.test(protocol)
    ? classification("browser-protected", true)
    : PROTECTED_URL;
};

const resolveFileAccess = async (
  deps: EnsureOverlayDeps,
  api: InjectorBrowser
): Promise<boolean> => {
  const check =
    deps.isAllowedFileSchemeAccess ??
    api.extension?.isAllowedFileSchemeAccess ??
    extensionBrowser?.extension?.isAllowedFileSchemeAccess;
  if (typeof check !== "function") {
    return false;
  }
  try {
    return (await check()) === true;
  } catch {
    return false;
  }
};

const classifyTab = async (
  url: string | undefined,
  browserKind: BrowserKind,
  deps: EnsureOverlayDeps,
  api: InjectorBrowser
): Promise<UrlClassification> =>
  classifyUrl(url, browserKind, {
    fileSchemeAccess:
      url !== undefined && url.startsWith("file:")
        ? await resolveFileAccess(deps, api)
        : false,
  });

const reclassifyCurrentTab = async (
  api: InjectorBrowser,
  tabId: number,
  browserKind: BrowserKind,
  deps: EnsureOverlayDeps
): Promise<RestrictedReason> => {
  try {
    const tab = await api.tabs.get(tabId);
    const classified = await classifyTab(tab.url, browserKind, deps, api);
    if (classified.kind !== "allowed") {
      return classified.kind;
    }
  } catch {
    return "gone";
  }
  return "browser-protected";
};

const classifyInjectionError = async (
  error: unknown,
  api: InjectorBrowser,
  tabId: number,
  browserKind: BrowserKind,
  deps: EnsureOverlayDeps
): Promise<RestrictedReason> => {
  const message = error instanceof Error ? error.message : String(error);
  if (STYLES_BLOCKED_PATTERN.test(message)) {
    return "styles-blocked";
  }
  if (FILE_ACCESS_PATTERN.test(message)) {
    return "file-needs-access";
  }
  if (GONE_PATTERN.test(message)) {
    return "gone";
  }
  if (PROTECTED_PATTERN.test(message)) {
    return "browser-protected";
  }
  return await reclassifyCurrentTab(api, tabId, browserKind, deps);
};

export const ensureOverlay = async (
  tabId: number,
  deps: EnsureOverlayDeps = {}
): Promise<EnsureOverlayResult> => {
  const liveNonce = deps.hasLiveSession?.(tabId);
  if (liveNonce !== undefined) {
    return { nonce: liveNonce, ok: true, state: "live" };
  }

  const api = deps.browser ?? extensionBrowser;
  if (api === undefined) {
    throw new Error("browser scripting API unavailable");
  }
  const browserKind = deps.browserKind ?? "unknown";

  let tab: InjectorTab;
  try {
    tab = await api.tabs.get(tabId);
  } catch {
    return restricted("gone");
  }

  const classified = await classifyTab(tab.url, browserKind, deps, api);
  if (classified.kind !== "allowed") {
    return restricted(classified.kind);
  }

  let results: readonly InjectionResult[];
  try {
    results = await api.scripting.executeScript({
      files: [OVERLAY_SCRIPT],
      target: { frameIds: [0], tabId },
    });
  } catch (error) {
    return restricted(
      await classifyInjectionError(error, api, tabId, browserKind, deps)
    );
  }

  const value = results.find((entry) => entry.result !== undefined)?.result;
  const response =
    typeof value === "object" && value !== null
      ? (value as Record<string, unknown>)
      : undefined;
  if (response?.state === OVERLAY_STYLES_BLOCKED_STATE) {
    return restricted("styles-blocked");
  }
  const { nonce, state } = response ?? {};
  if (
    typeof nonce !== "string" ||
    nonce.length === 0 ||
    typeof state !== "string" ||
    !LIVE_STATE.test(state)
  ) {
    return restricted("gone");
  }
  return {
    nonce,
    ok: true,
    state: state as OverlayLive["state"],
  };
};
