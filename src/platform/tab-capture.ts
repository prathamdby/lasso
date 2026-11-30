/**
 * How pixels are obtained from a tab.
 *
 * One global pacer serializes every `captureVisibleTab` call because the quota
 * belongs to the whole extension. A frame is only valid for a tab that stayed
 * active in the requested window from the moment the pacer granted the slot
 * until the capture resolved; anything else is discarded and fails with
 * `TabChanged` (§8.8).
 *
 * Firefox renders a document rect in one pass. Its renderer cannot reset the
 * scroll position for us, returns a 1x1 placeholder for restricted documents,
 * and applies page zoom again if `scale` is passed, so this module never sends
 * `scale` and validates every returned image size before the caller can draw it.
 */

import { browser } from "wxt/browser";

import { FailureError, declined } from "../core/failure";
import type { Pacer } from "../core/pacer";
import { createPacer } from "../core/pacer";
import type { DecodedFrame, PixelBackend } from "./pixels";
import { createBrowserPixelBackend } from "./pixels";

export interface CaptureRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface PixelSize {
  readonly width: number;
  readonly height: number;
}

export interface CaptureTab {
  readonly active?: boolean;
  readonly windowId?: number;
}

export interface CaptureVisibleTabOptions {
  readonly format: "png";
  readonly rect?: CaptureRect;
}

export interface TabsApi {
  readonly get: (tabId: number) => Promise<CaptureTab>;
  readonly captureVisibleTab: (
    windowId: number,
    options: CaptureVisibleTabOptions
  ) => Promise<string>;
}

export interface TabCaptureBrowser {
  readonly tabs: TabsApi;
}

export interface TabCaptureDeps {
  readonly browser?: TabCaptureBrowser;
  readonly pacer?: Pacer;
  readonly pixelBackend?: PixelBackend;
}

export const BLACK_1PX_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

const PNG_DATA_URL_PREFIX = "data:image/png;base64,";
const SIZE_TOLERANCE_PX = 1;
const RECT_INVALID_SIZE = "firefox-rect-invalid-size";
const RECT_DECODE_FAILED = "firefox-rect-decode-failed";
const CAN_CAPTURE_RECT =
  import.meta.env.MODE === "test" || import.meta.env.BROWSER === "firefox";

const GLOBAL_CAPTURE_PACER = createPacer();

const extensionBrowser = browser as unknown as TabCaptureBrowser | undefined;

const tabChanged = (): FailureError =>
  new FailureError({ kind: "tab-changed" });

const invalidCapture = (cause?: unknown): FailureError =>
  new FailureError({
    cause:
      cause ?? new Error("captureVisibleTab returned an invalid PNG data URL"),
    kind: "unknown",
  });

const resolveBrowser = (deps: TabCaptureDeps): TabCaptureBrowser => {
  const api = deps.browser ?? extensionBrowser;
  if (api === undefined) {
    throw new Error("The browser tabs API is unavailable");
  }
  return api;
};

const assertTabActive = async (
  api: TabCaptureBrowser,
  tabId: number,
  windowId: number
): Promise<void> => {
  let tab: CaptureTab;
  try {
    tab = await api.tabs.get(tabId);
  } catch (error) {
    void error;
    throw tabChanged();
  }
  if (tab.active !== true || tab.windowId !== windowId) {
    throw tabChanged();
  }
};

const withStableTab = async <T>(
  api: TabCaptureBrowser,
  tabId: number,
  windowId: number,
  signal: AbortSignal,
  pacer: Pacer,
  grab: (signal: AbortSignal) => Promise<T>
): Promise<T> => {
  signal.throwIfAborted();
  return await pacer.run(async (slotSignal) => {
    slotSignal.throwIfAborted();
    await assertTabActive(api, tabId, windowId);
    const value = await grab(slotSignal);
    await assertTabActive(api, tabId, windowId);
    slotSignal.throwIfAborted();
    return value;
  }, signal);
};

const decodeBase64 = (payload: string): Uint8Array<ArrayBuffer> => {
  try {
    return Uint8Array.from(atob(payload), (char) => char.codePointAt(0) ?? 0);
  } catch (error) {
    throw invalidCapture(error);
  }
};

const dataUrlToBlob = (dataUrl: string): Blob => {
  if (
    !dataUrl.startsWith(PNG_DATA_URL_PREFIX) ||
    dataUrl.length === PNG_DATA_URL_PREFIX.length
  ) {
    throw invalidCapture();
  }
  return new Blob([decodeBase64(dataUrl.slice(PNG_DATA_URL_PREFIX.length))], {
    type: "image/png",
  });
};

const assertCaptureRect = (rect: CaptureRect): void => {
  if (
    [rect.x, rect.y, rect.width, rect.height].some(
      (value) => !Number.isFinite(value)
    )
  ) {
    throw new TypeError("Capture rect values must be finite numbers");
  }
  if (rect.width <= 0 || rect.height <= 0) {
    throw new RangeError("Capture rect width and height must be positive");
  }
};

const assertPixelSize = (size: PixelSize): void => {
  if (
    !Number.isInteger(size.width) ||
    size.width <= 0 ||
    !Number.isInteger(size.height) ||
    size.height <= 0
  ) {
    throw new RangeError("Expected pixel size must contain positive integers");
  }
};

const decodeSegment = async (
  blob: Blob,
  backend: PixelBackend
): Promise<DecodedFrame> => {
  try {
    return await backend.decode(blob);
  } catch (error) {
    void error;
    throw new FailureError(declined(RECT_DECODE_FAILED));
  }
};

const validateSegment = async (
  blob: Blob,
  expectedSize: PixelSize,
  backend: PixelBackend
): Promise<Blob> => {
  const frame = await decodeSegment(blob, backend);
  try {
    const placeholder = frame.width === 1 && frame.height === 1;
    const mismatch =
      Math.abs(frame.width - expectedSize.width) > SIZE_TOLERANCE_PX ||
      Math.abs(frame.height - expectedSize.height) > SIZE_TOLERANCE_PX;
    if (placeholder || mismatch) {
      throw new FailureError(declined(RECT_INVALID_SIZE));
    }
    return blob;
  } finally {
    frame.close();
  }
};

const capturePng = async (
  tabId: number,
  windowId: number,
  options: CaptureVisibleTabOptions,
  signal: AbortSignal,
  deps: TabCaptureDeps
): Promise<Blob> => {
  const api = resolveBrowser(deps);
  const dataUrl = await withStableTab(
    api,
    tabId,
    windowId,
    signal,
    deps.pacer ?? GLOBAL_CAPTURE_PACER,
    async () => await api.tabs.captureVisibleTab(windowId, options)
  );
  signal.throwIfAborted();
  return dataUrlToBlob(dataUrl);
};

export const captureViewport = async (
  tabId: number,
  windowId: number,
  signal: AbortSignal,
  deps: TabCaptureDeps = {}
): Promise<Blob> =>
  await capturePng(tabId, windowId, { format: "png" }, signal, deps);

export const captureDocumentRect = async (
  tabId: number,
  windowId: number,
  rect: CaptureRect,
  expectedSize: PixelSize,
  signal: AbortSignal,
  deps: TabCaptureDeps = {}
): Promise<Blob> => {
  if (!CAN_CAPTURE_RECT) {
    throw new Error("Rect capture is not available in this build");
  }
  assertCaptureRect(rect);
  assertPixelSize(expectedSize);
  const blob = await capturePng(
    tabId,
    windowId,
    { format: "png", rect: { ...rect } },
    signal,
    deps
  );
  return await validateSegment(
    blob,
    expectedSize,
    deps.pixelBackend ?? createBrowserPixelBackend()
  );
};
