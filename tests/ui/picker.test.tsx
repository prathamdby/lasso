// @vitest-environment happy-dom

import { render } from "solid-js/web";
import { describe, expect, it, onTestFinished } from "vitest";

import { viewportRect } from "../../src/core/coords";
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

describe("picker shift-hover preview", () => {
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
});
