// @vitest-environment happy-dom

import { afterEach, describe, expect, it } from "vitest";

import { viewportRect } from "../../src/core/coords";
import type { KeyIntent, OverlayPhase } from "../../src/core/modifiers";
import { Scope } from "../../src/core/scope";
import type { PageInputHandlers } from "../../src/page/input";
import { bindPageInput, bindPickPreview } from "../../src/page/input";
import { createOverlayModel } from "../../src/ui/state/overlay-model";

interface Harness {
  readonly cancels: PointerEvent[];
  readonly downs: PointerEvent[];
  readonly host: HTMLElement;
  readonly intents: KeyIntent[];
  readonly moves: PointerEvent[];
  readonly page: HTMLElement;
  readonly scope: Scope;
  readonly ups: PointerEvent[];
}

let activeScope: Scope | undefined;

const setup = (phase: OverlayPhase = "locked"): Harness => {
  document.body.innerHTML =
    '<main id="page"></main><lasso-overlay id="host"></lasso-overlay>';
  const page = document.querySelector<HTMLElement>("#page");
  const host = document.querySelector<HTMLElement>("#host");
  if (page === null || host === null) {
    throw new Error("test harness is missing elements");
  }

  const scope = new Scope();
  const intents: KeyIntent[] = [];
  const moves: PointerEvent[] = [];
  const downs: PointerEvent[] = [];
  const ups: PointerEvent[] = [];
  const cancels: PointerEvent[] = [];
  const handlers: PageInputHandlers = {
    getPhase: () => phase,
    onKeyIntent: (intent) => {
      intents.push(intent);
    },
    onPointerDown: (event) => {
      downs.push(event);
    },
    onPointerMove: (event) => {
      moves.push(event);
    },
    onPointerUp: (event) => {
      ups.push(event);
    },
    onPointerCancel: (event) => {
      cancels.push(event);
    },
  };

  bindPageInput(scope, host, handlers);
  activeScope = scope;
  return { cancels, downs, host, intents, moves, page, scope, ups };
};

const dispatchKey = (
  target: Element,
  init: KeyboardEventInit
): KeyboardEvent => {
  const event = new KeyboardEvent("keydown", {
    bubbles: true,
    cancelable: true,
    ...init,
  });
  target.dispatchEvent(event);
  return event;
};

const dispatchPointer = (
  target: Element,
  type: "pointerdown" | "pointermove" | "pointerup" | "pointercancel"
): PointerEvent => {
  const event = new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX: 10,
    clientY: 20,
  });
  target.dispatchEvent(event);
  return event;
};

const dispatchMouse = (target: Element, type: string): MouseEvent => {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX: 10,
    clientY: 20,
  });
  target.dispatchEvent(event);
  return event;
};

const dispatchGeneric = (target: Element, type: string): Event => {
  const event = new Event(type, { bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event;
};

const dispatchWheel = (target: Element): WheelEvent => {
  const event = new WheelEvent("wheel", { bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event;
};

const GESTURE_TYPES = [
  "mousedown",
  "mouseup",
  "click",
  "auxclick",
  "dblclick",
  "contextmenu",
  "dragstart",
  "selectstart",
  "touchstart",
  "touchmove",
  "touchend",
  "wheel",
  "submit",
] as const;

const dispatchGesture = (
  target: Element,
  type: (typeof GESTURE_TYPES)[number]
): Event => {
  if (type === "wheel") {
    return dispatchWheel(target);
  }
  if (
    type === "mousedown" ||
    type === "mouseup" ||
    type === "click" ||
    type === "auxclick" ||
    type === "dblclick" ||
    type === "contextmenu"
  ) {
    return dispatchMouse(target, type);
  }
  return dispatchGeneric(target, type);
};

describe("page/input", () => {
  afterEach(async () => {
    await activeScope?.close();
    activeScope = undefined;
    document.body.innerHTML = "";
  });

  it("[I14] fires Esc, C, S, Ctrl+C, and Ctrl+S when the host is the target", () => {
    const { host, intents } = setup();
    const events = [
      dispatchKey(host, { key: "Escape" }),
      dispatchKey(host, { key: "c" }),
      dispatchKey(host, { key: "s" }),
      dispatchKey(host, { ctrlKey: true, key: "c" }),
      dispatchKey(host, { ctrlKey: true, key: "s" }),
    ];

    expect(intents).toStrictEqual(["cancel", "copy", "save", "copy", "save"]);
    for (const event of events) {
      expect(event.defaultPrevented).toBeTruthy();
    }
  });

  it("[I14] stops immediate propagation for a handled key", () => {
    const { host } = setup();
    const seen: string[] = [];
    const observer = (event: Event): void => {
      seen.push(event.type);
    };
    window.addEventListener("keydown", observer, true);

    dispatchKey(host, { key: "c" });

    window.removeEventListener("keydown", observer, true);
    expect(seen).toStrictEqual([]);
  });

  it("[I14] never intercepts arrows, Tab, Enter, or Space", () => {
    const { host, intents } = setup();
    const seen: string[] = [];
    const observer = (event: Event): void => {
      seen.push(event.type);
    };
    window.addEventListener("keydown", observer, true);

    const events = [
      dispatchKey(host, { key: "ArrowLeft" }),
      dispatchKey(host, { key: "Tab" }),
      dispatchKey(host, { key: "Enter" }),
      dispatchKey(host, { key: " " }),
    ];

    window.removeEventListener("keydown", observer, true);
    expect(intents).toStrictEqual([]);
    expect(seen).toStrictEqual(["keydown", "keydown", "keydown", "keydown"]);
    for (const event of events) {
      expect(event.defaultPrevented).toBeFalsy();
    }
  });

  it("[I14] ignores pointerdown and pointermove whose target is the host", () => {
    const { downs, host, moves } = setup();

    const move = dispatchPointer(host, "pointermove");
    const down = dispatchPointer(host, "pointerdown");

    expect(moves).toStrictEqual([]);
    expect(downs).toStrictEqual([]);
    expect(move.defaultPrevented).toBeFalsy();
    expect(down.defaultPrevented).toBeFalsy();
  });

  it("[I14] still finishes a drag when pointerup lands on the host", () => {
    const { host, ups } = setup();

    const up = dispatchPointer(host, "pointerup");
    const cancel = dispatchPointer(host, "pointercancel");

    expect(ups).toHaveLength(1);
    expect(up.defaultPrevented).toBeFalsy();
    expect(cancel.defaultPrevented).toBeFalsy();
  });

  it("[I14] lets page targets drive hover and pick", () => {
    const { downs, moves, page } = setup();

    const move = dispatchPointer(page, "pointermove");
    const down = dispatchPointer(page, "pointerdown");

    expect(moves).toHaveLength(1);
    expect(downs).toHaveLength(1);
    expect(move.defaultPrevented).toBeTruthy();
    expect(down.defaultPrevented).toBeTruthy();
  });

  it.each(["preview", "hover", "locked", "running"] as const)(
    "[I14] freezes click, auxclick, dblclick, mousedown, mouseup, pointerup, contextmenu, wheel, touchmove, and selectstart on page targets during %s",
    (phase) => {
      const { page, ups } = setup(phase);
      const seen: string[] = [];
      const observer = (event: Event): void => {
        seen.push(event.type);
      };
      const types = [
        "click",
        "auxclick",
        "dblclick",
        "mousedown",
        "mouseup",
        "contextmenu",
        "wheel",
        "touchmove",
        "selectstart",
      ] as const;
      for (const type of types) {
        window.addEventListener(type, observer, true);
      }

      const events = types.map((type) => dispatchGesture(page, type));
      const pointerUp = dispatchPointer(page, "pointerup");

      for (const type of types) {
        window.removeEventListener(type, observer, true);
      }

      for (const event of events) {
        expect(event.defaultPrevented).toBeTruthy();
      }
      expect(pointerUp.defaultPrevented).toBeTruthy();
      expect(ups).toHaveLength(1);
      expect(seen).toStrictEqual([]);
    }
  );

  it.each(["preview", "hover", "locked", "running"] as const)(
    "[I14] freezes every page gesture type during %s",
    (phase) => {
      const { page } = setup(phase);
      const events = GESTURE_TYPES.map((type) => dispatchGesture(page, type));
      for (const event of events) {
        expect(event.defaultPrevented).toBeTruthy();
      }
    }
  );

  it("[I14] leaves host events untouched while frozen", () => {
    const { host } = setup("preview");
    const click = dispatchMouse(host, "click");
    const wheel = dispatchWheel(host);
    const move = dispatchPointer(host, "pointermove");

    expect(click.defaultPrevented).toBeFalsy();
    expect(wheel.defaultPrevented).toBeFalsy();
    expect(move.defaultPrevented).toBeFalsy();
  });

  it("[I14] lets done phase unfreeze the page", () => {
    const { downs, page, ups } = setup("done");
    const click = dispatchGesture(page, "click");
    const wheel = dispatchWheel(page);
    const select = dispatchGeneric(page, "selectstart");
    const down = dispatchPointer(page, "pointerdown");
    const up = dispatchPointer(page, "pointerup");

    expect({
      click: click.defaultPrevented,
      down: down.defaultPrevented,
      select: select.defaultPrevented,
      up: up.defaultPrevented,
      wheel: wheel.defaultPrevented,
    }).toStrictEqual({
      click: false,
      down: false,
      select: false,
      up: false,
      wheel: false,
    });
    expect({ downs, ups: ups.length }).toStrictEqual({ downs: [], ups: 1 });
  });

  it("[I14] lets error phase unfreeze the page", () => {
    const { page } = setup("error");
    const click = dispatchGesture(page, "click");
    const wheel = dispatchWheel(page);

    expect(click.defaultPrevented).toBeFalsy();
    expect(wheel.defaultPrevented).toBeFalsy();
  });

  it("[I14] removes every listener when the scope closes", async () => {
    const { downs, host, intents, moves, page, scope, ups } = setup();

    await scope.close();

    const key = dispatchKey(host, { key: "c" });
    dispatchPointer(host, "pointermove");
    dispatchPointer(page, "pointerdown");
    dispatchPointer(page, "pointerup");
    const wheel = new WheelEvent("wheel", { bubbles: true, cancelable: true });
    page.dispatchEvent(wheel);
    const click = dispatchMouse(page, "click");
    const contextmenu = dispatchMouse(page, "contextmenu");
    const touch = dispatchGeneric(page, "touchmove");
    const select = dispatchGeneric(page, "selectstart");
    const submit = dispatchGeneric(page, "submit");

    expect({ downs, intents, moves, ups }).toStrictEqual({
      downs: [],
      intents: [],
      moves: [],
      ups: [],
    });
    expect({
      click: click.defaultPrevented,
      contextmenu: contextmenu.defaultPrevented,
      key: key.defaultPrevented,
      select: select.defaultPrevented,
      submit: submit.defaultPrevented,
      touch: touch.defaultPrevented,
      wheel: wheel.defaultPrevented,
    }).toStrictEqual({
      click: false,
      contextmenu: false,
      key: false,
      select: false,
      submit: false,
      touch: false,
      wheel: false,
    });
  });
});

const PREVIEW_CONTEXT = {
  viewport: { width: 1000, height: 800 },
  scroll: { x: 0, y: 0 },
} as const;

const isPreviewChrome = (target: EventTarget | null): boolean =>
  target instanceof Element &&
  (target.closest(".v2-handle") !== null ||
    target.closest(".v2-toolbar") !== null);

const ignoreInput = (): void => undefined;

const mountPickPreview = (): {
  readonly arm: () => void;
  readonly committed: { x: number; y: number; width: number; height: number };
  readonly grown: { x: number; y: number; width: number; height: number };
  readonly handle: HTMLButtonElement;
  readonly model: ReturnType<typeof createOverlayModel>;
  readonly page: HTMLElement;
  readonly scope: Scope;
} => {
  const host = document.createElement("div");
  const root = host.attachShadow({ mode: "closed" });
  const handle = document.createElement("button");
  handle.className = "v2-handle";
  root.append(handle);
  const page = document.createElement("main");
  document.body.append(host, page);

  const model = createOverlayModel();
  const element = document.createElement("div");
  model.selectElement(element, viewportRect(10, 10, 100, 80), PREVIEW_CONTEXT);
  const scope = new Scope();
  activeScope = scope;
  bindPickPreview(scope, host, root, {
    clear: () => {
      if (model.phase() === "hover") {
        model.hover(null);
      } else {
        model.previewMember(null);
      }
    },
    getMode: () => model.mode(),
    getPhase: () => model.phase(),
    isChrome: isPreviewChrome,
    previewAt: (point, deep) => {
      const rect = viewportRect(point.x, point.y, deep ? 20 : 40, 40);
      if (model.phase() === "locked") {
        model.previewMember(rect);
      } else {
        model.hover(rect);
      }
    },
  });
  bindPageInput(scope, host, {
    getPhase: () => "locked",
    onKeyIntent: ignoreInput,
    onPointerDown: ignoreInput,
    onPointerMove: ignoreInput,
  });

  return {
    arm: () => {
      model.previewMember(viewportRect(200, 10, 40, 40));
    },
    committed: { x: 10, y: 10, width: 100, height: 80 },
    grown: { x: 10, y: 10, width: 230, height: 80 },
    handle,
    model,
    page,
    scope,
  };
};

const movePointer = (
  target: Element,
  shiftKey: boolean,
  clientX = 300
): void => {
  target.dispatchEvent(
    new PointerEvent("pointermove", {
      bubbles: true,
      clientX,
      clientY: 10,
      shiftKey,
    })
  );
};

const control = (down: boolean, shiftKey = false) =>
  window.dispatchEvent(
    new KeyboardEvent(down ? "keydown" : "keyup", {
      ctrlKey: down,
      key: "Control",
      shiftKey,
    })
  );

describe("pick preview", () => {
  afterEach(async () => {
    await activeScope?.close();
    activeScope = undefined;
    document.body.innerHTML = "";
  });

  it("clears the preview on keyup, blur, chrome, and a move without Shift", () => {
    const { arm, committed, handle, model, page } = mountPickPreview();

    arm();
    window.dispatchEvent(
      new KeyboardEvent("keyup", { bubbles: true, key: "Shift" })
    );
    expect(model.frameRect()).toStrictEqual(committed);

    arm();
    window.dispatchEvent(new Event("blur"));
    expect(model.frameRect()).toStrictEqual(committed);

    arm();
    movePointer(page, false);
    expect(model.frameRect()).toStrictEqual(committed);

    arm();
    movePointer(handle, true);
    expect(model.frameRect()).toStrictEqual(committed);
  });

  it("resamples a stationary point on Control transitions only while picking", () => {
    const { model, page } = mountPickPreview();
    model.reopenPreview();
    movePointer(page, false);
    control(true);
    expect(model.hoverRect()).toBeNull();
    model.openInMode("pick", PREVIEW_CONTEXT);
    control(false);
    expect(model.hoverRect()).toBeNull();
    movePointer(page, false);
    expect(model.hoverRect()?.width).toBe(40);
    control(true);
    expect(model.hoverRect()?.width).toBe(20);
    control(false);
    expect(model.hoverRect()?.width).toBe(40);
  });

  it("forgets the pointer on blur and stops sampling on close", async () => {
    const { model, page, scope } = mountPickPreview();
    model.openInMode("pick", PREVIEW_CONTEXT);
    movePointer(page, false);
    control(true);
    expect(model.hoverRect()?.width).toBe(20);
    window.dispatchEvent(new Event("blur"));
    control(true);
    expect(model.hoverRect()).toBeNull();
    movePointer(page, false);
    await scope.close();
    control(true);
    expect(model.hoverRect()?.width).toBe(40);
  });

  it("switches the locked preview when Control changes with Shift held", () => {
    const { model, page } = mountPickPreview();
    movePointer(page, true);
    expect(model.frameRect()?.width).toBe(330);
    control(true, true);
    expect(model.frameRect()?.width).toBe(310);
    control(false, true);
    expect(model.frameRect()?.width).toBe(330);
  });

  it("previews only while Shift is held when Control comes first", () => {
    const { committed, model, page } = mountPickPreview();
    movePointer(page, false);
    control(true);
    expect(model.frameRect()).toStrictEqual(committed);
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Shift",
        ctrlKey: true,
        shiftKey: true,
      })
    );
    expect(model.frameRect()?.width).toBe(310);
    window.dispatchEvent(
      new KeyboardEvent("keyup", { key: "Shift", ctrlKey: true })
    );
    expect(model.frameRect()).toStrictEqual(committed);
  });

  it("previews from a page move or Shift keydown and skips chrome and repeats", () => {
    const { arm, committed, handle, model, page } = mountPickPreview();
    const sampled = { x: 10, y: 10, width: 330, height: 80 };

    movePointer(page, true);
    expect(model.frameRect()).toStrictEqual(sampled);

    movePointer(handle, false);
    arm();
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        bubbles: true,
        key: "Shift",
        shiftKey: true,
      })
    );
    expect(model.frameRect()).toStrictEqual(committed);

    movePointer(page, false);
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        bubbles: true,
        key: "Shift",
        repeat: true,
        shiftKey: true,
      })
    );
    expect(model.frameRect()).toStrictEqual(committed);

    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        bubbles: true,
        key: "Shift",
        shiftKey: true,
      })
    );
    expect(model.frameRect()).toStrictEqual(sampled);
  });

  it("stops clearing the preview after the scope closes", async () => {
    const { arm, grown, model, scope } = mountPickPreview();
    await scope.close();
    activeScope = undefined;

    arm();
    expect(model.frameRect()).toStrictEqual(grown);
    window.dispatchEvent(
      new KeyboardEvent("keyup", { bubbles: true, key: "Shift" })
    );
    expect(model.frameRect()).toStrictEqual(grown);
  });
});
