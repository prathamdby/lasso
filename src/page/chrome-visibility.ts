/**
 * Capture shutter choreography.
 *
 * `ui/host` owns *how* the overlay is hidden; this module owns *when*. The
 * attribute is set before the first animation frame and stays set for two
 * frames, so the compositor has painted a clean frame before any grab. Every
 * capture scope also registers an unconditional unhide, so no exit path can
 * leave the overlay invisible.
 */

import type { Scope } from "../core/scope";
import type { OverlayHostHandle } from "../ui/host/host";

export type ChromeVisibilityHost = Pick<
  OverlayHostHandle,
  "measureHudBand" | "setCaptureHidden"
>;

export type Raf = (callback: FrameRequestCallback) => number;

export interface HideForGrabResult {
  readonly hidden: true;
  readonly hudBandDev: number;
}

export interface ShowAfterGrabResult {
  readonly shown: true;
}

export interface ChromeVisibilityOptions {
  readonly host: ChromeVisibilityHost;
  readonly raf?: Raf | undefined;
}

export interface ChromeVisibility {
  readonly hideForGrab: (
    captureId: string,
    signal: AbortSignal
  ) => Promise<HideForGrabResult>;
  readonly hudBand: () => number;
  readonly registerRestore: (scope: Scope) => void;
  readonly showAfterGrab: (captureId: string) => ShowAfterGrabResult;
}

const staleCaptureError = (): Error => {
  const error = new Error("Capture id is no longer active");
  error.name = "AbortError";
  return error;
};

const nextFrame = (raf: Raf, signal: AbortSignal): Promise<void> => {
  if (signal.aborted) {
    return Promise.reject(signal.reason);
  }

  const deferred = Promise.withResolvers<undefined>();
  const onAbort = (): void => {
    signal.removeEventListener("abort", onAbort);
    deferred.reject(signal.reason);
  };

  signal.addEventListener("abort", onAbort, { once: true });
  raf(() => {
    signal.removeEventListener("abort", onAbort);
    if (signal.aborted) {
      deferred.reject(signal.reason);
      return;
    }
    deferred.resolve(undefined);
  });

  return deferred.promise;
};

const waitTwoFrames = async (raf: Raf, signal: AbortSignal): Promise<void> => {
  await nextFrame(raf, signal);
  await nextFrame(raf, signal);
};

export const createChromeVisibility = (
  options: ChromeVisibilityOptions
): ChromeVisibility => {
  const { host } = options;
  const raf = options.raf ?? globalThis.requestAnimationFrame.bind(globalThis);
  let activeCaptureId: string | undefined;

  const hideForGrab = async (
    captureId: string,
    signal: AbortSignal
  ): Promise<HideForGrabResult> => {
    signal.throwIfAborted();
    activeCaptureId = captureId;
    host.setCaptureHidden(true);

    await waitTwoFrames(raf, signal);
    signal.throwIfAborted();

    if (activeCaptureId !== captureId) {
      throw staleCaptureError();
    }

    return { hidden: true, hudBandDev: host.measureHudBand() };
  };

  const showAfterGrab = (captureId: string): ShowAfterGrabResult => {
    if (activeCaptureId === captureId) {
      activeCaptureId = undefined;
      host.setCaptureHidden(false);
    }
    return { shown: true };
  };

  const hudBand = (): number => host.measureHudBand();

  const registerRestore = (scope: Scope): void => {
    scope.defer(() => {
      host.setCaptureHidden(false);
    });
  };

  return { hideForGrab, hudBand, registerRestore, showAfterGrab };
};
