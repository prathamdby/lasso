// @vitest-environment happy-dom

import { render } from "solid-js/web";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { viewportRect } from "../../src/core/coords";
import { OverlayApp } from "../../src/ui/overlay/overlay-app";
import { Picker } from "../../src/ui/overlay/picker";
import { createOverlayModel } from "../../src/ui/state/overlay-model";

const CONTEXT = {
  viewport: { width: 1000, height: 800 },
  scroll: { x: 0, y: 0 },
} as const;

const mount = (): HTMLElement => {
  const container = document.createElement("div");
  document.body.append(container);
  onTestFinished(() => {
    container.remove();
  });
  return container;
};

const selectionBox = (root: ParentNode): HTMLElement => {
  const element = root.querySelector<HTMLElement>('[data-tone="locked"]');
  if (element === null) {
    throw new Error("locked selection is missing");
  }
  return element;
};

const handle = (root: ParentNode, name: string): HTMLElement => {
  const element = root.querySelector<HTMLElement>(`[data-handle="${name}"]`);
  if (element === null) {
    throw new Error(`handle ${name} is missing`);
  }
  return element;
};

describe("picker selections", () => {
  it("shows the Control hint while hovering and preserves the picked box before outset", () => {
    const model = createOverlayModel();
    model.openInMode("pick", CONTEXT);
    const container = mount();
    onTestFinished(render(() => <Picker model={model} />, container));
    const target = document.createElement("span");
    const rect = viewportRect(30, 40, 18, 10);
    model.hover(rect, target);
    expect(container.textContent).toContain("Hold Ctrl to pick deeper");
    model.selectElement(target, rect, CONTEXT);
    expect(container.textContent).not.toContain("Hold Ctrl to pick deeper");
    expect(model.job()).toMatchObject({ rect });
    model.applyInset(8);
    expect(model.job()).toMatchObject({
      rect: { x: 22, y: 32, width: 34, height: 26 },
    });
  });

  it("crops visible capture after dragging the bottom right handle", () => {
    const model = createOverlayModel();
    model.openInMode("visible", CONTEXT);
    const container = mount().attachShadow({ mode: "closed" });
    onTestFinished(render(() => <Picker model={model} />, container));
    const grip = handle(container, "se");
    expect([grip.style.left, grip.style.top]).toStrictEqual(["988px", "788px"]);
    const drag = (type: string, clientX: number, clientY: number) => {
      grip.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          composed: true,
          pointerId: 1,
          clientX,
          clientY,
        })
      );
    };
    drag("pointerdown", 988, 788);
    drag("pointermove", 987, 787);
    expect([grip.style.left, grip.style.top]).toStrictEqual(["987px", "787px"]);
    drag("pointermove", 888, 738);
    drag("pointerup", 888, 738);
    expect(model.phase()).toBe("locked");
    expect(model.job()).toMatchObject({
      mode: "freestyle",
      rect: { x: 0, y: 0, width: 888, height: 738 },
    });
  });

  it("locks full page from quick preview without capturing", () => {
    const model = createOverlayModel();
    const onCapture = vi.fn<() => void>();
    const container = mount();
    onTestFinished(
      render(
        () => <OverlayApp model={model} onCapture={onCapture} />,
        container
      )
    );
    const fullPage = [
      ...container.querySelectorAll<HTMLButtonElement>(
        ".v2-quick-preview button"
      ),
    ].find((button) => button.textContent?.trim() === "Capture full page");
    expect(fullPage).toBeDefined();
    fullPage?.click();

    expect(model.phase()).toBe("locked");
    expect(model.mode()).toBe("fullpage");
    expect(model.job()).toStrictEqual({ mode: "fullpage", skipCrop: true });
    expect(onCapture).not.toHaveBeenCalled();
  });

  it("excludes classic scrollbars from visible crops and docks only the full viewport", () => {
    const width = window.innerWidth - 15;
    const height = window.innerHeight - 15;
    const clientWidth = vi
      .spyOn(document.documentElement, "clientWidth", "get")
      .mockReturnValue(width);
    const clientHeight = vi
      .spyOn(document.documentElement, "clientHeight", "get")
      .mockReturnValue(height);
    onTestFinished(() => {
      clientWidth.mockRestore();
      clientHeight.mockRestore();
    });
    const model = createOverlayModel();
    const container = mount();
    onTestFinished(render(() => <OverlayApp model={model} />, container));
    container
      .querySelector<HTMLButtonElement>(".v2-quick-preview button")
      ?.click();
    const overlay = container.querySelector<HTMLElement>(".v2-overlay");
    const toolbar = container.querySelector<HTMLElement>(".v2-toolbar");
    const grip = handle(container, "n");
    expect([
      selectionBox(container).style.width,
      toolbar?.style.top,
    ]).toStrictEqual([`${width}px`, "76px"]);
    const drag = (type: string, clientY: number) => {
      grip.dispatchEvent(
        new PointerEvent(type, {
          button: 0,
          pointerId: 1,
          clientX: width / 2,
          clientY,
        })
      );
    };
    drag("pointerdown", 12);
    expect(overlay?.dataset.fullViewport).toBe("true");
    drag("pointermove", 100);
    expect(overlay?.dataset.fullViewport).toBeUndefined();
    expect(toolbar?.style.top).toBe("58px");
    drag("pointerup", 100);
    expect(model.job()).toStrictEqual({
      mode: "freestyle",
      skipCrop: false,
      rect: { x: 0, y: 100, width, height: height - 100 },
    });
  });

  it("frames the entire visible viewport until dismissal", () => {
    const model = createOverlayModel();
    const container = mount();
    onTestFinished(render(() => <OverlayApp model={model} />, container));
    container
      .querySelector<HTMLButtonElement>(".v2-quick-preview button")
      ?.click();
    const { left, top, width, height } = selectionBox(container).style;
    expect([left, top, width, height]).toStrictEqual([
      "0px",
      "0px",
      `${window.innerWidth}px`,
      `${window.innerHeight}px`,
    ]);
    model.dismiss();
    expect(container.querySelector('[data-tone="locked"]')).toBeNull();
  });

  it("animates the frame to the grown union and leaves the handles on the committed box", () => {
    const model = createOverlayModel();
    const element = document.createElement("div");
    model.selectElement(element, viewportRect(10, 20, 100, 40), CONTEXT);

    const container = mount();
    const dispose = render(() => <Picker model={model} />, container);
    onTestFinished(dispose);

    const box = selectionBox(container);
    expect(box.style.width).toBe("100px");
    expect(box.dataset.grow).toBeUndefined();
    expect(handle(container, "se").style.left).toBe("110px");

    model.previewMember(viewportRect(200, 30, 50, 20));

    expect({
      left: box.style.left,
      top: box.style.top,
      width: box.style.width,
      height: box.style.height,
      grow: box.dataset.grow,
      handleLeft: handle(container, "se").style.left,
      handleTop: handle(container, "se").style.top,
    }).toStrictEqual({
      left: "10px",
      top: "20px",
      width: "240px",
      height: "40px",
      grow: "true",
      handleLeft: "110px",
      handleTop: "60px",
    });

    model.previewMember(null);

    expect({
      width: box.style.width,
      grow: box.dataset.grow,
      handleLeft: handle(container, "se").style.left,
    }).toStrictEqual({
      width: "100px",
      grow: undefined,
      handleLeft: "110px",
    });
  });

  it("pins the count chip to the committed box while the frame is grown", () => {
    const model = createOverlayModel();
    const first = document.createElement("div");
    const second = document.createElement("span");
    model.selectElement(first, viewportRect(10, 20, 100, 40), CONTEXT);
    model.addMember(second, viewportRect(200, 30, 50, 20));

    const container = mount();
    const dispose = render(() => <Picker model={model} />, container);
    onTestFinished(dispose);

    model.previewMember(viewportRect(300, 20, 40, 40));

    const box = selectionBox(container);
    const chip = container.querySelector<HTMLElement>(".v2-selection__count");
    if (chip === null) {
      throw new Error("count chip is missing");
    }
    expect({
      width: box.style.width,
      left: chip.style.left,
      top: chip.style.top,
    }).toStrictEqual({
      width: "330px",
      left: "10px",
      top: "8px",
    });

    model.previewMember(null);

    expect({
      width: box.style.width,
      left: chip.style.left,
      top: chip.style.top,
    }).toStrictEqual({
      width: "240px",
      left: "10px",
      top: "8px",
    });
  });

  it("moves handles and the count chip when the committed rect changes", () => {
    const model = createOverlayModel();
    const first = document.createElement("div");
    const second = document.createElement("span");
    model.selectElement(first, viewportRect(10, 20, 100, 40), CONTEXT);
    model.addMember(second, viewportRect(200, 30, 50, 20));

    const container = mount();
    const dispose = render(() => <Picker model={model} />, container);
    onTestFinished(dispose);

    expect({
      left: handle(container, "se").style.left,
      top: handle(container, "se").style.top,
    }).toStrictEqual({ left: "250px", top: "60px" });

    model.applyInset(8);

    const chip = container.querySelector<HTMLElement>(".v2-selection__count");
    if (chip === null) {
      throw new Error("count chip is missing");
    }
    expect({
      width: selectionBox(container).style.width,
      handleLeft: handle(container, "se").style.left,
      handleTop: handle(container, "se").style.top,
      chipLeft: chip.style.left,
      chipTop: chip.style.top,
    }).toStrictEqual({
      width: "256px",
      handleLeft: "258px",
      handleTop: "68px",
      chipLeft: "8px",
      chipTop: "8px",
    });

    model.previewMember(viewportRect(300, 20, 40, 40));

    expect({
      width: selectionBox(container).style.width,
      handleLeft: handle(container, "se").style.left,
      handleTop: handle(container, "se").style.top,
      chipLeft: chip.style.left,
    }).toStrictEqual({
      width: "346px",
      handleLeft: "258px",
      handleTop: "68px",
      chipLeft: "8px",
    });
  });
});
