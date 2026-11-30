// @vitest-environment happy-dom

import { afterEach, describe, expect, it } from "vitest";

import { Scope } from "../../src/core/scope";
import type {
  PageAgent,
  PageOpsLink,
  SaveViaAnchorRequest,
} from "../../src/page/agent";
import { servePageOps } from "../../src/page/agent";
import type { ChromeVisibility } from "../../src/page/chrome-visibility";
import type { PageOpHandler } from "../../src/protocol/channel";
import { ProtocolError, asCaptureId } from "../../src/protocol/envelope";
import type { CaptureId } from "../../src/protocol/envelope";
import type { PageOpRequest, PageOpResponse } from "../../src/protocol/ops";

interface FakeVisibility {
  band: number;
  readonly hidden: boolean;
  readonly hideCalls: readonly string[];
  readonly hudCalls: () => number;
  readonly restoreScopes: readonly Scope[];
  readonly showCalls: readonly string[];
  readonly unhideCount: number;
  readonly visibility: ChromeVisibility;
}

const createFakeVisibility = (): FakeVisibility => {
  const hideCalls: string[] = [];
  const showCalls: string[] = [];
  const restoreScopes: Scope[] = [];
  let activeHiddenId: string | undefined;
  let band = 72;
  let hudCalls = 0;
  let unhideCount = 0;

  const visibility: ChromeVisibility = {
    hideForGrab: (captureId, signal) => {
      signal.throwIfAborted();
      hideCalls.push(captureId);
      activeHiddenId = captureId;
      return Promise.resolve({ hidden: true, hudBandDev: band });
    },
    hudBand: () => {
      hudCalls += 1;
      return band;
    },
    registerRestore: (scope) => {
      restoreScopes.push(scope);
      scope.defer(() => {
        activeHiddenId = undefined;
        unhideCount += 1;
      });
    },
    showAfterGrab: (captureId) => {
      showCalls.push(captureId);
      if (activeHiddenId === captureId) {
        activeHiddenId = undefined;
      }
      return { shown: true };
    },
  };

  return {
    get band() {
      return band;
    },
    set band(value) {
      band = value;
    },
    get hidden() {
      return activeHiddenId !== undefined;
    },
    hideCalls,
    hudCalls: () => hudCalls,
    restoreScopes,
    showCalls,
    get unhideCount() {
      return unhideCount;
    },
    visibility,
  };
};

interface TestLink {
  readonly disconnect: () => void;
  readonly link: PageOpsLink;
  readonly send: (op: PageOpRequest) => Promise<PageOpResponse>;
}

const createTestLink = (): TestLink => {
  const opHandlers = new Set<PageOpHandler>();
  const disconnectHandlers = new Set<() => void>();

  return {
    disconnect: () => {
      for (const handler of disconnectHandlers) {
        handler();
      }
    },
    link: {
      onDisconnect: (handler) => {
        disconnectHandlers.add(handler);
        return () => {
          disconnectHandlers.delete(handler);
        };
      },
      onPageOp: (handler) => {
        opHandlers.add(handler);
        return () => {
          opHandlers.delete(handler);
        };
      },
    },
    send: async (op) => {
      const [handler] = [...opHandlers];
      if (handler === undefined) {
        throw new Error("No page op handler registered");
      }
      return await handler(op);
    },
  };
};

const defineNumber = (target: object, key: string, value: number): void => {
  Object.defineProperty(target, key, { configurable: true, value });
};

interface RectSpec {
  readonly height?: number;
  readonly width?: number;
  readonly x?: number;
  readonly y?: number;
}

const setRect = (el: Element, spec: RectSpec): void => {
  const x = spec.x ?? 0;
  const y = spec.y ?? 0;
  const width = spec.width ?? 100;
  const height = spec.height ?? 40;
  const rect = {
    bottom: y + height,
    height,
    left: x,
    right: x + width,
    top: y,
    width,
    x,
    y,
  } as unknown as DOMRect;

  Object.defineProperty(el, "getBoundingClientRect", {
    configurable: true,
    value: () => rect,
  });
};

interface TestDom {
  readonly fixed: HTMLElement;
  readonly host: HTMLElement;
  readonly nav: HTMLElement;
}

const setupDom = (): TestDom => {
  document.body.innerHTML = "";
  document.documentElement.removeAttribute("style");
  document.body.removeAttribute("style");

  defineNumber(document.documentElement, "clientWidth", 1000);
  defineNumber(document.documentElement, "clientHeight", 700);
  defineNumber(document.documentElement, "scrollWidth", 1200);
  defineNumber(document.documentElement, "scrollHeight", 5000);
  defineNumber(document.body, "scrollWidth", 1200);
  defineNumber(document.body, "scrollHeight", 5000);
  defineNumber(window, "innerWidth", 1024);
  defineNumber(window, "innerHeight", 700);
  defineNumber(window, "devicePixelRatio", 2);
  window.scrollTo(0, 0);

  const host = document.createElement("lasso-overlay");
  const fixed = document.createElement("div");
  fixed.style.setProperty("position", "fixed");
  fixed.style.setProperty("top", "0px");
  setRect(fixed, { height: 40, width: 100, x: 10, y: 20 });

  const nav = document.createElement("nav");
  nav.style.setProperty("position", "relative");
  setRect(nav, { height: 60, width: 1000, x: 0, y: 0 });

  document.body.append(host, fixed, nav);
  return { fixed, host, nav };
};

interface CaptureState {
  readonly fixedPosition: string;
  readonly fixedTop: string;
  readonly fixedWidth: string;
  readonly hidden: boolean;
  readonly hideCalls: number;
  readonly htmlOverflowAnchor: string;
  readonly htmlScrollBehavior: string;
  readonly htmlScrollBehaviorPriority: string;
  readonly htmlScrollSnapType: string;
  readonly hudCalls: number;
  readonly saveCalls: number;
  readonly scrollY: number;
  readonly showCalls: number;
}

const readCaptureState = (
  dom: TestDom,
  visibility: FakeVisibility,
  saveCalls: number
): CaptureState => ({
  fixedPosition: dom.fixed.style.getPropertyValue("position"),
  fixedTop: dom.fixed.style.getPropertyValue("top"),
  fixedWidth: dom.fixed.style.getPropertyValue("width"),
  hidden: visibility.hidden,
  hideCalls: visibility.hideCalls.length,
  htmlOverflowAnchor:
    document.documentElement.style.getPropertyValue("overflow-anchor"),
  htmlScrollBehavior:
    document.documentElement.style.getPropertyValue("scroll-behavior"),
  htmlScrollBehaviorPriority:
    document.documentElement.style.getPropertyPriority("scroll-behavior"),
  htmlScrollSnapType:
    document.documentElement.style.getPropertyValue("scroll-snap-type"),
  hudCalls: visibility.hudCalls(),
  saveCalls,
  scrollY: window.scrollY,
  showCalls: visibility.showCalls.length,
});

interface Harness {
  readonly agent: PageAgent;
  readonly dom: TestDom;
  readonly link: TestLink;
  readonly overlayScope: Scope;
  readonly saveCalls: readonly SaveViaAnchorRequest[];
  readonly visibility: FakeVisibility;
}

const openScopes: Scope[] = [];

const createHarness = (overlayScope?: Scope): Harness => {
  const dom = setupDom();
  const visibility = createFakeVisibility();
  const link = createTestLink();
  const scope = overlayScope ?? new Scope({ label: "overlay" });
  const saveCalls: SaveViaAnchorRequest[] = [];
  openScopes.push(scope);

  const agent = servePageOps(link.link, {
    chromeVisibility: visibility.visibility,
    host: dom.host,
    onSaveViaAnchor: (request) => {
      saveCalls.push(request);
    },
    overlayScope: scope,
    scrollOptions: { nextFrame: () => Promise.resolve() },
    win: window,
  });

  return {
    agent,
    dom,
    link,
    overlayScope: scope,
    saveCalls,
    visibility,
  };
};

const beginCapture = async (
  harness: Harness,
  id: string
): Promise<CaptureId> => {
  const captureId = asCaptureId(id);
  await harness.link.send({
    captureId,
    kind: "beginCapture",
    mode: "fullpage",
  });
  return captureId;
};

const ackCodes = async (
  harness: Harness,
  ops: readonly PageOpRequest[]
): Promise<readonly string[]> =>
  await Promise.all(
    ops.map(async (op) => {
      try {
        await harness.link.send(op);
        return "ok";
      } catch (error) {
        return error instanceof ProtocolError ? error.code : "unknown";
      }
    })
  );

interface Snapshot {
  readonly fixedPosition: string;
  readonly hidden: boolean;
  readonly htmlScrollBehavior: string;
  readonly htmlScrollBehaviorPriority: string;
  readonly scrollY: number;
}

class ProbeScope extends Scope {
  readonly snapshots: Snapshot[] = [];
  readonly #snapshot: () => Snapshot;

  constructor(snapshot: () => Snapshot) {
    super({ label: "overlay" });
    this.#snapshot = snapshot;
  }

  override child(): Scope {
    this.snapshots.push(this.#snapshot());
    return super.child();
  }
}

describe("page/agent", () => {
  afterEach(async () => {
    await Promise.all(openScopes.map((scope) => scope.close()));
    openScopes.length = 0;
    document.body.innerHTML = "";
    document.documentElement.removeAttribute("style");
    document.body.removeAttribute("style");
  });

  it("[I21] rejects every stale op and leaves the newer capture untouched", async () => {
    const harness = createHarness();
    const captureA = await beginCapture(harness, "capture-a");
    await harness.link.send({ captureId: captureA, kind: "prepareFullPage" });
    await harness.link.send({
      captureId: captureA,
      kind: "scrollAndPin",
      targetY: 300,
    });
    await harness.link.send({ captureId: captureA, kind: "hideForGrab" });

    const captureB = await beginCapture(harness, "capture-b");
    await harness.link.send({ captureId: captureB, kind: "prepareFullPage" });
    await harness.link.send({
      captureId: captureB,
      kind: "scrollAndPin",
      targetY: 400,
    });
    await harness.link.send({ captureId: captureB, kind: "hideForGrab" });
    harness.visibility.band = 88;

    const before = readCaptureState(
      harness.dom,
      harness.visibility,
      harness.saveCalls.length
    );

    const staleOps: readonly PageOpRequest[] = [
      { captureId: captureA, kind: "endCapture" },
      { captureId: captureA, kind: "measurePage" },
      { captureId: captureA, kind: "hideForGrab" },
      { captureId: captureA, kind: "showAfterGrab" },
      { captureId: captureA, kind: "prepareFullPage" },
      { captureId: captureA, kind: "scrollAndPin", targetY: 900 },
      { captureId: captureA, kind: "measureHudBand" },
      {
        captureId: captureA,
        filename: "screenshot.png",
        kind: "saveViaAnchor",
        mime: "image/png",
        transferId: "transfer-a",
      },
    ];

    await expect(ackCodes(harness, staleOps)).resolves.toStrictEqual(
      staleOps.map(() => "stale")
    );

    expect(
      readCaptureState(
        harness.dom,
        harness.visibility,
        harness.saveCalls.length
      )
    ).toStrictEqual(before);
    expect(harness.agent.activeCaptureId()).toBe(captureB);
    await expect(
      harness.link.send({ captureId: captureB, kind: "measurePage" })
    ).resolves.toMatchObject({ scrollY: 400 });
  });

  it("[I21] closes the previous capture scope before opening the next", async () => {
    const visibility = createFakeVisibility();
    const dom = setupDom();
    const link = createTestLink();
    const overlayScope = new ProbeScope(() => ({
      fixedPosition: dom.fixed.style.getPropertyValue("position"),
      hidden: visibility.hidden,
      htmlScrollBehavior:
        document.documentElement.style.getPropertyValue("scroll-behavior"),
      htmlScrollBehaviorPriority:
        document.documentElement.style.getPropertyPriority("scroll-behavior"),
      scrollY: window.scrollY,
    }));
    openScopes.push(overlayScope);

    const saveCalls: SaveViaAnchorRequest[] = [];
    const agent = servePageOps(link.link, {
      chromeVisibility: visibility.visibility,
      host: dom.host,
      onSaveViaAnchor: (request) => {
        saveCalls.push(request);
      },
      overlayScope,
      scrollOptions: { nextFrame: () => Promise.resolve() },
      win: window,
    });
    const harness: Harness = {
      agent,
      dom,
      link,
      overlayScope,
      saveCalls,
      visibility,
    };

    document.documentElement.style.setProperty(
      "scroll-behavior",
      "smooth",
      "important"
    );

    const captureA = await beginCapture(harness, "capture-a");
    await link.send({ captureId: captureA, kind: "prepareFullPage" });
    await link.send({
      captureId: captureA,
      kind: "scrollAndPin",
      targetY: 250,
    });
    await link.send({ captureId: captureA, kind: "hideForGrab" });

    expect({
      fixedPosition: dom.fixed.style.getPropertyValue("position"),
      hidden: visibility.hidden,
      scrollY: window.scrollY,
    }).toStrictEqual({ fixedPosition: "absolute", hidden: true, scrollY: 250 });

    overlayScope.snapshots.length = 0;
    const captureB = await beginCapture(harness, "capture-b");

    expect(overlayScope.snapshots).toStrictEqual([
      {
        fixedPosition: "fixed",
        hidden: false,
        htmlScrollBehavior: "smooth",
        htmlScrollBehaviorPriority: "important",
        scrollY: 0,
      },
    ]);
    expect(agent.activeCaptureId()).toBe(captureB);
  });

  it("[I13][I5] pins after every scroll and restores the page on end", async () => {
    const harness = createHarness();
    document.documentElement.style.setProperty(
      "scroll-behavior",
      "smooth",
      "important"
    );
    document.body.style.setProperty("scroll-snap-type", "x mandatory");

    const captureId = await beginCapture(harness, "capture-full");
    const prepared = await harness.link.send({
      captureId,
      kind: "prepareFullPage",
    });

    expect({
      prepared,
      styles: {
        bodyOverflowAnchor:
          document.body.style.getPropertyValue("overflow-anchor"),
        bodyScrollBehavior:
          document.body.style.getPropertyValue("scroll-behavior"),
        bodyScrollSnapType:
          document.body.style.getPropertyValue("scroll-snap-type"),
        fixedPosition: harness.dom.fixed.style.getPropertyValue("position"),
        fixedTop: harness.dom.fixed.style.getPropertyValue("top"),
        fixedWidth: harness.dom.fixed.style.getPropertyValue("width"),
        htmlScrollBehaviorPriority:
          document.documentElement.style.getPropertyPriority("scroll-behavior"),
        htmlScrollSnapType:
          document.documentElement.style.getPropertyValue("scroll-snap-type"),
      },
    }).toStrictEqual({
      prepared: {
        hudBandDev: 72,
        metrics: {
          dpr: 2,
          pageHeightCss: 5000,
          pageWidthCss: 1200,
          rtl: false,
          scrollX: 0,
          scrollY: 0,
          scrollbarWidthCss: 24,
          viewportHeightCss: 700,
          viewportWidthCss: 1000,
        },
      },
      styles: {
        bodyOverflowAnchor: "none",
        bodyScrollBehavior: "auto",
        bodyScrollSnapType: "none",
        fixedPosition: "absolute",
        fixedTop: "20px",
        fixedWidth: "100px",
        htmlScrollBehaviorPriority: "important",
        htmlScrollSnapType: "none",
      },
    });

    const firstScroll = await harness.link.send({
      captureId,
      kind: "scrollAndPin",
      targetY: 200,
    });
    harness.dom.nav.style.setProperty("position", "fixed");
    const secondScroll = await harness.link.send({
      captureId,
      kind: "scrollAndPin",
      targetY: 260,
    });

    expect({
      firstScroll,
      navVisibility: harness.dom.nav.style.getPropertyValue("visibility"),
      secondScroll,
    }).toStrictEqual({
      firstScroll: {
        actualY: 200,
        hudBandDev: 72,
        pageHeightCss: 5000,
        viewportHeightCss: 700,
      },
      navVisibility: "hidden",
      secondScroll: {
        actualY: 260,
        hudBandDev: 72,
        pageHeightCss: 5000,
        viewportHeightCss: 700,
      },
    });

    const ended = await harness.link.send({ captureId, kind: "endCapture" });

    expect({
      activeId: harness.agent.activeCaptureId(),
      ended,
      restored: {
        bodyScrollBehavior:
          document.body.style.getPropertyValue("scroll-behavior"),
        fixedPosition: harness.dom.fixed.style.getPropertyValue("position"),
        fixedTop: harness.dom.fixed.style.getPropertyValue("top"),
        fixedWidth: harness.dom.fixed.style.getPropertyValue("width"),
        hidden: harness.visibility.hidden,
        htmlScrollBehavior:
          document.documentElement.style.getPropertyValue("scroll-behavior"),
        htmlScrollBehaviorPriority:
          document.documentElement.style.getPropertyPriority("scroll-behavior"),
        navPosition: harness.dom.nav.style.getPropertyValue("position"),
        navVisibility: harness.dom.nav.style.getPropertyValue("visibility"),
        scrollY: window.scrollY,
      },
    }).toStrictEqual({
      activeId: undefined,
      ended: { ended: true },
      restored: {
        bodyScrollBehavior: "",
        fixedPosition: "fixed",
        fixedTop: "0px",
        fixedWidth: "",
        hidden: false,
        htmlScrollBehavior: "smooth",
        htmlScrollBehaviorPriority: "important",
        navPosition: "fixed",
        navVisibility: "",
        scrollY: 0,
      },
    });

    await expect(
      harness.link.send({ captureId, kind: "endCapture" })
    ).resolves.toStrictEqual({ ended: true });
  });

  it("[I13][I5] freezes fixed headers at the top when the capture starts scrolled", async () => {
    const harness = createHarness();
    window.scrollTo(0, 300);

    const captureId = await beginCapture(harness, "capture-scrolled");
    const prepared = await harness.link.send({
      captureId,
      kind: "prepareFullPage",
    });

    expect({
      fixedPosition: harness.dom.fixed.style.getPropertyValue("position"),
      fixedTop: harness.dom.fixed.style.getPropertyValue("top"),
      scrollY: window.scrollY,
    }).toStrictEqual({
      fixedPosition: "absolute",
      fixedTop: "20px",
      scrollY: 0,
    });
    expect(prepared).toMatchObject({ metrics: { scrollY: 0 } });

    await harness.link.send({ captureId, kind: "endCapture" });
    expect(window.scrollY).toBe(300);
  });

  it("[I13] aborts the active capture without closing the overlay scope", async () => {
    const harness = createHarness();
    document.documentElement.style.setProperty(
      "scroll-behavior",
      "smooth",
      "important"
    );
    const captureId = await beginCapture(harness, "capture-abort");
    await harness.link.send({ captureId, kind: "prepareFullPage" });
    await harness.link.send({ captureId, kind: "scrollAndPin", targetY: 500 });
    await harness.link.send({ captureId, kind: "hideForGrab" });

    await harness.agent.abortActiveCapture();

    expect({
      activeId: harness.agent.activeCaptureId(),
      fixedPosition: harness.dom.fixed.style.getPropertyValue("position"),
      hidden: harness.visibility.hidden,
      htmlScrollBehavior:
        document.documentElement.style.getPropertyValue("scroll-behavior"),
      htmlScrollBehaviorPriority:
        document.documentElement.style.getPropertyPriority("scroll-behavior"),
      overlayClosed: harness.overlayScope.signal.aborted,
      scrollY: window.scrollY,
      unhideCount: harness.visibility.unhideCount,
    }).toStrictEqual({
      activeId: undefined,
      fixedPosition: "fixed",
      hidden: false,
      htmlScrollBehavior: "smooth",
      htmlScrollBehaviorPriority: "important",
      overlayClosed: false,
      scrollY: 0,
      unhideCount: 1,
    });

    await harness.agent.abortActiveCapture();
    expect(harness.visibility.unhideCount).toBe(1);
  });

  it("[I13] restores on port disconnect and keeps the overlay mounted", async () => {
    const harness = createHarness();
    document.documentElement.style.setProperty(
      "scroll-behavior",
      "smooth",
      "important"
    );
    const captureId = await beginCapture(harness, "capture-disconnect");
    await harness.link.send({ captureId, kind: "prepareFullPage" });
    await harness.link.send({ captureId, kind: "scrollAndPin", targetY: 450 });
    await harness.link.send({ captureId, kind: "hideForGrab" });

    harness.link.disconnect();
    await harness.agent.abortActiveCapture();

    expect({
      activeId: harness.agent.activeCaptureId(),
      fixedPosition: harness.dom.fixed.style.getPropertyValue("position"),
      hidden: harness.visibility.hidden,
      htmlScrollBehavior:
        document.documentElement.style.getPropertyValue("scroll-behavior"),
      htmlScrollBehaviorPriority:
        document.documentElement.style.getPropertyPriority("scroll-behavior"),
      overlayClosed: harness.overlayScope.signal.aborted,
      scrollY: window.scrollY,
    }).toStrictEqual({
      activeId: undefined,
      fixedPosition: "fixed",
      hidden: false,
      htmlScrollBehavior: "smooth",
      htmlScrollBehaviorPriority: "important",
      overlayClosed: false,
      scrollY: 0,
    });
  });

  it("[I21] dispatches metrics, shutter, HUD, and anchor save for the current capture", async () => {
    const harness = createHarness();
    const captureId = await beginCapture(harness, "capture-ops");

    const measured = await harness.link.send({
      captureId,
      kind: "measurePage",
    });
    const hidden = await harness.link.send({
      captureId,
      kind: "hideForGrab",
    });
    const hud = await harness.link.send({
      captureId,
      kind: "measureHudBand",
    });
    const shown = await harness.link.send({
      captureId,
      kind: "showAfterGrab",
    });

    expect({
      hidden,
      hiddenAfterShow: harness.visibility.hidden,
      hud,
      measured,
      shown,
    }).toStrictEqual({
      hidden: { hidden: true, hudBandDev: 72 },
      hiddenAfterShow: false,
      hud: { hudBandDev: 72 },
      measured: {
        dpr: 2,
        pageHeightCss: 5000,
        pageWidthCss: 1200,
        rtl: false,
        scrollX: 0,
        scrollY: 0,
        scrollbarWidthCss: 24,
        viewportHeightCss: 700,
        viewportWidthCss: 1000,
      },
      shown: { shown: true },
    });

    const saved = await harness.link.send({
      captureId,
      filename: "screenshot.png",
      kind: "saveViaAnchor",
      mime: "image/png",
      transferId: "transfer-1",
    });
    const [request] = harness.saveCalls;

    expect({
      request: {
        captureId: request?.captureId,
        filename: request?.filename,
        mime: request?.mime,
        transferId: request?.transferId,
      },
      saved,
      signalAborted: request?.signal.aborted,
    }).toStrictEqual({
      request: {
        captureId,
        filename: "screenshot.png",
        mime: "image/png",
        transferId: "transfer-1",
      },
      saved: { saved: true },
      signalAborted: false,
    });

    await harness.link.send({ captureId, kind: "endCapture" });
    expect(request?.signal.aborted).toBeTruthy();
  });
});
