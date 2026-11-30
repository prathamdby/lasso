/**
 * Browser identity and feature probes.
 *
 * Every capability is decided by feature detection, never by a version number.
 * The clipboard and download paths differ per engine, and canvas encoders
 * silently fall back to PNG for unsupported formats, so the encoder probe
 * records the MIME type the browser actually returned (§8.5).
 */

import { MAX_CANVAS_AREA, MAX_CANVAS_DIM } from "../core/geometry";
import type { ImageMime, PixelBackend, Surface } from "./pixels";
import { createBrowserPixelBackend } from "./pixels";

export type BrowserKind = "chrome" | "firefox" | "safari" | "edge" | "unknown";

export type ClipboardStrategy =
  | "sw-navigator"
  | "firefox-image-data"
  | "page-promise";

export type DownloadStrategy = "offscreen" | "background-url" | "page-anchor";

export interface Encoders {
  readonly jpeg: boolean;
  readonly webp: boolean;
}

export interface CapabilityLimits {
  readonly maxCanvasDim: number;
  readonly maxCanvasArea: number;
  readonly maxRectChunkDevicePx: number;
}

export interface Capabilities {
  readonly browser: BrowserKind;
  readonly clipboard: ClipboardStrategy;
  readonly downloads: DownloadStrategy;
  readonly rectCapture: boolean;
  readonly encoders: Encoders;
  readonly limits: CapabilityLimits;
}

/**
 * The raw facts the probes depend on. Tests build this directly so no global
 * object has to exist; production reads it once per probe from the runtime.
 */
export interface CapabilityEnvironment {
  readonly userAgent: string;
  readonly clipboardWrite: unknown;
  readonly clipboardItem: unknown;
  readonly setImageData: unknown;
  readonly offscreen: unknown;
  readonly createObjectURL: unknown;
}

export interface CapabilitiesCache {
  current: Promise<Capabilities> | undefined;
}

export interface CapabilityDeps {
  readonly env?: CapabilityEnvironment;
  readonly pixelBackend?: PixelBackend;
  /** P0-4 fallback: force Firefox rect capture off (or on for a QA build). */
  readonly rectCapture?: boolean;
  readonly cache?: CapabilitiesCache;
}

export const SAFARI_MAX_CANVAS_DIM = 16_384;
export const MAX_RECT_CHUNK_DEVICE_PX = 8192;

const IS_TEST = import.meta.env.MODE === "test";
let BUILD_BROWSER: BrowserKind = "chrome";
if (import.meta.env.BROWSER === "firefox") {
  BUILD_BROWSER = "firefox";
} else if (import.meta.env.BROWSER === "safari") {
  BUILD_BROWSER = "safari";
}

const EDGE_USER_AGENT = /Edg[A-Za-z]*\//u;
const FIREFOX_USER_AGENT = /Firefox\//u;
const CHROME_USER_AGENT = /Chrome\/|Chromium\//u;
const SAFARI_USER_AGENT = /Safari\//u;

const DEFAULT_CACHE: CapabilitiesCache = { current: undefined };

interface BrowserEnvironmentApi {
  readonly clipboard?: { readonly setImageData?: unknown };
  readonly offscreen?: unknown;
}

interface GlobalEnvironment {
  readonly ClipboardItem?: unknown;
  readonly URL?: { readonly createObjectURL?: unknown };
  readonly browser?: BrowserEnvironmentApi;
  readonly chrome?: BrowserEnvironmentApi;
  readonly navigator?: {
    readonly userAgent?: string;
    readonly clipboard?: { readonly write?: unknown };
  };
}

export const detectBrowser = (userAgent: string): BrowserKind => {
  if (EDGE_USER_AGENT.test(userAgent)) {
    return "edge";
  }
  if (FIREFOX_USER_AGENT.test(userAgent)) {
    return "firefox";
  }
  if (CHROME_USER_AGENT.test(userAgent)) {
    return "chrome";
  }
  return SAFARI_USER_AGENT.test(userAgent) ? "safari" : "unknown";
};

export const readCapabilityEnvironment = (): CapabilityEnvironment => {
  const scope = globalThis as unknown as GlobalEnvironment;
  const { browser: native, chrome } = scope;
  return {
    clipboardItem: scope.ClipboardItem,
    clipboardWrite: scope.navigator?.clipboard?.write,
    createObjectURL: scope.URL?.createObjectURL,
    offscreen: native?.offscreen ?? chrome?.offscreen,
    setImageData:
      native?.clipboard?.setImageData ?? chrome?.clipboard?.setImageData,
    userAgent: scope.navigator?.userAgent ?? "",
  };
};

const detectClipboard = (
  browser: BrowserKind,
  env: CapabilityEnvironment
): ClipboardStrategy => {
  if (IS_TEST) {
    // Safari exposes ClipboardItem to pages, but its extension contexts
    // cannot use `clipboardWrite`, so only the click-armed page promise is
    // valid there.
    if (browser === "safari") {
      return "page-promise";
    }
    if (browser === "firefox") {
      return typeof env.setImageData === "function"
        ? "firefox-image-data"
        : "page-promise";
    }
    return typeof env.clipboardWrite === "function" &&
      typeof env.clipboardItem === "function"
      ? "sw-navigator"
      : "page-promise";
  }
  if (BUILD_BROWSER === "safari") {
    return "page-promise";
  }
  if (BUILD_BROWSER === "firefox") {
    return typeof env.setImageData === "function"
      ? "firefox-image-data"
      : "page-promise";
  }
  return typeof env.clipboardWrite === "function" &&
    typeof env.clipboardItem === "function"
    ? "sw-navigator"
    : "page-promise";
};

const detectDownloads = (
  browser: BrowserKind,
  env: CapabilityEnvironment
): DownloadStrategy => {
  if (IS_TEST) {
    if (browser === "safari") {
      return "page-anchor";
    }
    if (
      (browser === "chrome" || browser === "edge") &&
      env.offscreen !== undefined
    ) {
      return "offscreen";
    }
    return typeof env.createObjectURL === "function"
      ? "background-url"
      : "page-anchor";
  }
  if (BUILD_BROWSER === "safari") {
    return "page-anchor";
  }
  if (BUILD_BROWSER === "chrome" && env.offscreen !== undefined) {
    return "offscreen";
  }
  return typeof env.createObjectURL === "function"
    ? "background-url"
    : "page-anchor";
};

const limitsFor = (browser: BrowserKind): CapabilityLimits => {
  const safari = IS_TEST ? browser === "safari" : BUILD_BROWSER === "safari";
  return {
    maxCanvasArea: MAX_CANVAS_AREA,
    maxCanvasDim: safari ? SAFARI_MAX_CANVAS_DIM : MAX_CANVAS_DIM,
    maxRectChunkDevicePx: MAX_RECT_CHUNK_DEVICE_PX,
  };
};

const encodeType = async (
  surface: Surface,
  mime: ImageMime
): Promise<string> => {
  try {
    const blob = await surface.encode(mime);
    return blob.type;
  } catch (error) {
    void error;
    return "";
  }
};

const probeEncoders = async (backend: PixelBackend): Promise<Encoders> => {
  let surface: Surface;
  try {
    surface = backend.createSurface(1, 1);
  } catch (error) {
    void error;
    return { jpeg: false, webp: false };
  }

  try {
    const jpeg = await encodeType(surface, "image/jpeg");
    const webp = await encodeType(surface, "image/webp");
    return { jpeg: jpeg === "image/jpeg", webp: webp === "image/webp" };
  } finally {
    surface.release();
  }
};

const hasOffscreenCanvas = (): boolean =>
  typeof (
    globalThis as typeof globalThis & { readonly OffscreenCanvas?: unknown }
  ).OffscreenCanvas === "function";

/**
 * Production probe. Every supported engine can encode both codecs, but the
 * service worker should still report what its canvas actually produced. A
 * context without `OffscreenCanvas` cannot probe and keeps the optimistic
 * answer instead of falsely reporting that neither codec exists.
 */
const probeProductionEncoders = async (
  deps: CapabilityDeps
): Promise<Encoders> => {
  if (deps.pixelBackend === undefined && !hasOffscreenCanvas()) {
    return { jpeg: true, webp: true };
  }
  try {
    return await probeEncoders(
      deps.pixelBackend ?? createBrowserPixelBackend()
    );
  } catch (error) {
    void error;
    return { jpeg: true, webp: true };
  }
};

export const createCapabilitiesCache = (): CapabilitiesCache => ({
  current: undefined,
});

/**
 * Uncached probe. `getCapabilities` is the producer path; tests call this
 * directly so results never leak between cases.
 */
export const probeCapabilities = async (
  deps: CapabilityDeps = {}
): Promise<Capabilities> => {
  const env = deps.env ?? readCapabilityEnvironment();
  const browser = IS_TEST ? detectBrowser(env.userAgent) : BUILD_BROWSER;
  // Every supported engine should encode JPEG and WebP. Production still
  // probes the actual canvas output, with an optimistic fallback when the
  // service worker has no OffscreenCanvas to probe with.
  const encoders = IS_TEST
    ? await probeEncoders(deps.pixelBackend ?? createBrowserPixelBackend())
    : await probeProductionEncoders(deps);
  return {
    browser,
    clipboard: detectClipboard(browser, env),
    downloads: detectDownloads(browser, env),
    encoders,
    limits: limitsFor(browser),
    rectCapture:
      deps.rectCapture ??
      (IS_TEST ? browser === "firefox" : BUILD_BROWSER === "firefox"),
  };
};

export const getCapabilities = async (
  deps: CapabilityDeps = {}
): Promise<Capabilities> => {
  const cache = deps.cache ?? DEFAULT_CACHE;
  const cached = cache.current;
  if (cached !== undefined) {
    return await cached;
  }

  const pending = probeCapabilities(deps);
  cache.current = pending;
  try {
    return await pending;
  } catch (error) {
    if (cache.current === pending) {
      cache.current = undefined;
    }
    throw error;
  }
};
