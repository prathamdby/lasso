// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vitest";

import { Scope } from "../../src/core/scope";
import {
  neutralizeScrollStyles,
  pageMetrics,
  restoreScroll,
  scrollToSettled,
} from "../../src/page/metrics";
import { createStyleLedger } from "../../src/page/style-ledger";

const defineNumber = (target: object, key: string, value: number): void => {
  Object.defineProperty(target, key, { configurable: true, value });
};

const resetDocument = (): void => {
  document.documentElement.removeAttribute("style");
  document.body.removeAttribute("style");
  window.scrollTo(0, 0);
};

const installViewport = (): void => {
  defineNumber(document.documentElement, "clientWidth", 1000);
  defineNumber(document.documentElement, "clientHeight", 700);
  defineNumber(document.documentElement, "scrollWidth", 1200);
  defineNumber(document.documentElement, "scrollHeight", 5000);
  defineNumber(document.body, "scrollWidth", 1100);
  defineNumber(document.body, "scrollHeight", 4800);
  defineNumber(window, "innerWidth", 1024);
  defineNumber(window, "devicePixelRatio", 2);
};

describe("page/metrics", () => {
  afterEach(() => {
    resetDocument();
    vi.restoreAllMocks();
  });

  it("[I4] neutralizes and semantically restores root scroll styles", async () => {
    const scope = new Scope();
    const ledger = createStyleLedger(scope);

    document.documentElement.style.setProperty(
      "scroll-behavior",
      "smooth",
      "important"
    );
    document.body.style.setProperty("scroll-behavior", "smooth");

    neutralizeScrollStyles(ledger);

    const expectations = [
      ["scroll-behavior", "auto"],
      ["scroll-snap-type", "none"],
      ["overflow-anchor", "none"],
    ] as const;
    const roots = [document.documentElement, document.body];

    expect(
      roots.map((root) =>
        expectations.map(([property]) => [
          property,
          root.style.getPropertyValue(property),
          root.style.getPropertyPriority(property),
        ])
      )
    ).toStrictEqual(
      roots.map(() =>
        expectations.map(([property, value]) => [property, value, "important"])
      )
    );

    document.body.style.setProperty("color", "red");

    await scope.close();

    expect({
      bodyColor: document.body.style.getPropertyValue("color"),
      bodyOverflowAnchor:
        document.body.style.getPropertyValue("overflow-anchor"),
      bodyScrollBehavior:
        document.body.style.getPropertyValue("scroll-behavior"),
      bodyScrollBehaviorPriority:
        document.body.style.getPropertyPriority("scroll-behavior"),
      bodyScrollSnapType:
        document.body.style.getPropertyValue("scroll-snap-type"),
      htmlOverflowAnchor:
        document.documentElement.style.getPropertyValue("overflow-anchor"),
      htmlScrollBehavior:
        document.documentElement.style.getPropertyValue("scroll-behavior"),
      htmlScrollBehaviorPriority:
        document.documentElement.style.getPropertyPriority("scroll-behavior"),
      htmlScrollSnapType:
        document.documentElement.style.getPropertyValue("scroll-snap-type"),
    }).toStrictEqual({
      bodyColor: "red",
      bodyOverflowAnchor: "",
      bodyScrollBehavior: "smooth",
      bodyScrollBehaviorPriority: "",
      bodyScrollSnapType: "",
      htmlOverflowAnchor: "",
      htmlScrollBehavior: "smooth",
      htmlScrollBehaviorPriority: "important",
      htmlScrollSnapType: "",
    });
  });

  it("[I4] reports the layout viewport and the RTL scrollbar offset", () => {
    installViewport();
    document.documentElement.style.direction = "rtl";
    window.scrollTo(15, 40);

    expect(pageMetrics()).toStrictEqual({
      contentOffsetXCss: 24,
      dpr: 2,
      innerWidth: 1024,
      pageHeightCss: 5000,
      pageWidthCss: 1200,
      rtl: true,
      scrollbarWidthCss: 24,
      scrollX: 15,
      scrollY: 40,
      viewportHeightCss: 700,
      viewportWidthCss: 1000,
    });
  });

  it("[I4] reports no content offset for an LTR page", () => {
    installViewport();

    const metrics = pageMetrics();

    expect(metrics.rtl).toBeFalsy();
    expect(metrics.scrollbarWidthCss).toBe(24);
    expect(metrics.contentOffsetXCss).toBe(0);
  });

  it("settles after three consecutive stable frames", async () => {
    let frames = 0;
    const nextFrame = (): Promise<void> => {
      frames += 1;
      window.scrollTo(0, 300);
      return Promise.resolve();
    };

    const scrollY = await scrollToSettled(300, new AbortController().signal, {
      nextFrame,
    });

    expect(scrollY).toBe(300);
    expect(frames).toBe(3);
  });

  it("caps settling at ten frames", async () => {
    let frames = 0;
    const nextFrame = (): Promise<void> => {
      frames += 1;
      window.scrollTo(0, frames * 10);
      return Promise.resolve();
    };

    const scrollY = await scrollToSettled(0, new AbortController().signal, {
      nextFrame,
    });

    expect(frames).toBe(10);
    expect(scrollY).toBe(100);
  });

  it("aborts a pending settle", async () => {
    const started = Promise.withResolvers<undefined>();
    const never = Promise.withResolvers<undefined>();
    const controller = new AbortController();
    const nextFrame = (): Promise<void> => {
      started.resolve(undefined);
      return never.promise;
    };

    const pending = scrollToSettled(100, controller.signal, { nextFrame });
    await started.promise;
    controller.abort(new Error("cancelled"));

    await expect(pending).rejects.toThrow("cancelled");
  });

  it("restores the record scroll position on scope close", async () => {
    const scope = new Scope();
    window.scrollTo(12, 34);
    restoreScroll(scope, 12, 34);

    window.scrollTo(500, 900);
    await scope.close();

    expect(window.scrollX).toBe(12);
    expect(window.scrollY).toBe(34);
  });
});
