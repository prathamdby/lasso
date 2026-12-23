// @vitest-environment happy-dom

import { readFileSync } from "node:fs";
import path from "node:path";

import { createSignal } from "solid-js";
import type { JSX } from "solid-js";
import { render } from "solid-js/web";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import {
  Badge,
  Button,
  CaptureHud,
  Divider,
  HintBar,
  LoadingState,
  Notice,
  PixelLoader,
  PopRow,
  Segmented,
  SettingRow,
} from "../../src/ui/components";

const FORMAT_OPTIONS = [
  { label: "PNG", value: "png" },
  { label: "JPEG", value: "jpeg" },
  { label: "WebP", value: "webp" },
] as const;

const INSET_OPTIONS = [
  { label: "0", value: "0" },
  { label: "8", value: "8" },
  { label: "16", value: "16" },
  { label: "24", value: "24" },
] as const;

type Format = (typeof FORMAT_OPTIONS)[number]["value"];

const noopChange = vi.fn<(value: string) => void>();

const mount = (view: () => JSX.Element): HTMLElement => {
  const container = document.createElement("div");
  document.body.append(container);
  const dispose = render(view, container);
  onTestFinished(() => {
    dispose();
    container.remove();
  });
  return container;
};

const query = <T extends Element>(root: ParentNode, selector: string): T => {
  const element = root.querySelector<T>(selector);
  if (element === null) {
    throw new Error(`Expected to find ${selector}`);
  }
  return element;
};

const queryAll = <T extends Element>(
  root: ParentNode,
  selector: string
): T[] => [...root.querySelectorAll<T>(selector)];

const elementAt = <T,>(elements: readonly T[], index: number): T => {
  const element = elements[index];
  if (element === undefined) {
    throw new Error(`Expected an element at index ${index}`);
  }
  return element;
};

const keydown = (element: Element, key: string): void => {
  element.dispatchEvent(
    new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key })
  );
};

const mountSegmented = (
  onChange: (value: Format) => void,
  value: Format
): HTMLElement =>
  mount(() => (
    <Segmented
      legend="Format"
      name="format"
      onChange={onChange}
      options={FORMAT_OPTIONS}
      value={value}
    />
  ));

describe("segmented control", () => {
  it("renders the small and medium tracks as fieldsets", () => {
    const small = mount(() => (
      <Segmented
        legend="Outset"
        name="inset"
        onChange={noopChange}
        options={INSET_OPTIONS}
        size="sm"
        value="0"
      />
    ));
    const medium = mount(() => (
      <Segmented
        legend="Format"
        name="format"
        onChange={noopChange}
        options={FORMAT_OPTIONS}
        size="md"
        value="png"
      />
    ));
    const smallTrack = query<HTMLFieldSetElement>(
      small,
      "fieldset.v2-segmented"
    );
    const mediumTrack = query<HTMLFieldSetElement>(
      medium,
      "fieldset.v2-segmented"
    );

    expect(smallTrack.className).toContain("v2-segmented--sm");
    expect(smallTrack.dataset.size).toBe("sm");
    expect(mediumTrack.className).toContain("v2-segmented--md");
    expect(mediumTrack.dataset.size).toBe("md");
  });

  it("renders a visually hidden legend for the group", () => {
    const container = mountSegmented(noopChange, "png");
    const legend = query<HTMLLegendElement>(container, "fieldset > legend");
    expect(legend.textContent).toBe("Format");
    expect(legend.className).toContain("v2-sr-only");
  });

  it("marks the selected radio and keeps a roving tabindex", () => {
    const container = mountSegmented(noopChange, "jpeg");
    const radios = queryAll<HTMLInputElement>(
      container,
      "input.v2-segmented__input"
    );

    expect(
      radios.map((radio) => radio.getAttribute("aria-checked"))
    ).toStrictEqual(["false", "true", "false"]);
    expect(radios.map((radio) => radio.tabIndex)).toStrictEqual([-1, 0, -1]);
    expect(elementAt(radios, 1).checked).toBeTruthy();
  });

  it("moves selection and focus with horizontal arrows", async () => {
    const [format, setFormat] = createSignal<Format>("png");
    const container = mount(() => (
      <Segmented
        legend="Format"
        name="format"
        onChange={setFormat}
        options={FORMAT_OPTIONS}
        value={format()}
      />
    ));
    const radios = queryAll<HTMLInputElement>(
      container,
      "input.v2-segmented__input"
    );
    const first = elementAt(radios, 0);
    const second = elementAt(radios, 1);

    first.focus();
    keydown(first, "ArrowRight");
    await Promise.resolve();
    expect(format()).toBe("jpeg");
    expect(document.activeElement).toBe(second);

    keydown(second, "ArrowLeft");
    await Promise.resolve();
    expect(format()).toBe("png");
    expect(document.activeElement).toBe(first);
  });

  it("moves selection and focus with Home and End", async () => {
    const [format, setFormat] = createSignal<Format>("webp");
    const container = mount(() => (
      <Segmented
        legend="Format"
        name="format"
        onChange={setFormat}
        options={FORMAT_OPTIONS}
        value={format()}
      />
    ));
    const radios = queryAll<HTMLInputElement>(
      container,
      "input.v2-segmented__input"
    );
    const first = elementAt(radios, 0);
    const third = elementAt(radios, 2);

    third.focus();
    keydown(third, "Home");
    await Promise.resolve();
    expect(format()).toBe("png");
    expect(document.activeElement).toBe(first);

    keydown(first, "End");
    await Promise.resolve();
    expect(format()).toBe("webp");
    expect(document.activeElement).toBe(third);
  });
});

describe("capture HUD", () => {
  it("announces the running verb in a polite live region", () => {
    const container = mount(() => (
      <CaptureHud label="Stitching 4/12…" state="running" time="1.4s" />
    ));
    const status = query<HTMLOutputElement>(container, "output");
    expect(status.tagName).toBe("OUTPUT");
    expect(status.getAttribute("aria-live")).toBe("polite");
    expect(status.textContent).toBe("Stitching 4/12…");
  });

  it("keeps the timer hidden and outside the live region", () => {
    const container = mount(() => (
      <CaptureHud label="Capturing…" state="running" time="1.4s" />
    ));
    const status = query<HTMLOutputElement>(container, "output");
    const timer = query<HTMLSpanElement>(container, ".v2-capture-hud__timer");

    expect(timer.getAttribute("aria-hidden")).toBe("true");
    expect(timer.textContent).toBe("1.4s");
    expect(status.contains(timer)).toBeFalsy();
  });

  it("announces the done result with a timer and dimensions", () => {
    const container = mount(() => (
      <CaptureHud
        dimensions="1440 × 4820"
        label="Copied to clipboard"
        state="done"
        time="1.6s"
      />
    ));
    const status = query<HTMLOutputElement>(container, "output");
    const timer = query<HTMLSpanElement>(container, ".v2-capture-hud__timer");
    expect(status.textContent).toBe("Copied to clipboard");
    expect(timer.textContent).toBe("1.6s");
  });

  it("keeps the done timer hidden and outside the live region", () => {
    const container = mount(() => (
      <CaptureHud
        dimensions="1440 × 4820"
        label="Copied to clipboard"
        state="done"
        time="1.6s"
      />
    ));
    const status = query<HTMLOutputElement>(container, "output");
    const timer = query<HTMLSpanElement>(container, ".v2-capture-hud__timer");
    expect(timer.getAttribute("aria-hidden")).toBe("true");
    expect(status.contains(timer)).toBeFalsy();
    expect(container.textContent).toContain("1440 × 4820");
    expect(container.querySelector('[data-tone="done"]')).not.toBeNull();
  });

  it("announces the error cause with a hidden explanation", async () => {
    const container = mount(() => (
      <CaptureHud
        errorExplanation="This page is not secure, so copying is blocked. Press S to save a PNG instead."
        label="Clipboard blocked"
        state="error"
      />
    ));
    await Promise.resolve();

    const status = query<HTMLOutputElement>(container, "output");
    const explanation = query<HTMLSpanElement>(status, ".v2-sr-only");
    expect(status.textContent).toContain("Clipboard blocked");
    expect(explanation.textContent).toContain("not secure");
    expect(status.contains(explanation)).toBeTruthy();
  });

  it("focuses Save PNG and invokes the save action", async () => {
    const onSave = vi.fn<() => void>();
    const container = mount(() => (
      <CaptureHud
        errorExplanation="The page blocked clipboard access."
        label="Clipboard blocked"
        onSave={onSave}
        state="error"
      />
    ));
    await Promise.resolve();

    const primary = query<HTMLButtonElement>(
      container,
      "button.v2-btn--primary"
    );
    expect(primary.textContent).toContain("Save PNG");
    expect(primary.textContent).toContain("S");
    expect(document.activeElement).toBe(primary);

    primary.click();
    expect(onSave).toHaveBeenCalledOnce();
  });

  it("offers Try again and an optional ghost Copy retry", async () => {
    const container = mount(() => (
      <CaptureHud
        copyRetry
        errorAction="retry"
        label="Tab changed"
        state="error"
      />
    ));
    await Promise.resolve();

    const primary = query<HTMLButtonElement>(
      container,
      "button.v2-btn--primary"
    );
    expect(primary.textContent).toContain("Try again");
    expect(document.activeElement).toBe(primary);

    const copy = queryAll<HTMLButtonElement>(
      container,
      "button.v2-btn--ghost"
    ).find((button) => button.textContent.includes("Copy"));
    expect(copy).toBeDefined();
    expect(copy?.textContent).toContain("C");
  });
});

describe("loading state", () => {
  it("announces the verb and keeps the timer outside the live region", () => {
    const container = mount(() => (
      <LoadingState label="Encoding…" time="0.4s" />
    ));
    const status = query<HTMLOutputElement>(container, "output");
    const timer = query<HTMLSpanElement>(container, ".v2-loading-state__timer");
    expect(status.textContent).toBe("Encoding…");
    expect(timer.getAttribute("aria-hidden")).toBe("true");
    expect(status.contains(timer)).toBeFalsy();
  });
});

describe("hint bar", () => {
  it("renders labels with optional key chips", () => {
    const container = mount(() => (
      <HintBar
        items={[{ label: "Click to pick" }, { keys: ["Esc"], label: "Cancel" }]}
      />
    ));
    const bar = query<HTMLOutputElement>(container, "output.v2-hint-bar");
    expect(bar.textContent).toContain("Click to pick");
    expect(bar.textContent).toContain("Esc");
    expect(queryAll(bar, ".v2-hint-bar__item")).toHaveLength(2);
  });
});

describe("popup row", () => {
  it("renders a native row with a shortcut and invokes the action", () => {
    const onClick = vi.fn<() => void>();
    const container = mount(() => (
      <PopRow
        icon="visible"
        label="Capture visible area"
        onClick={onClick}
        shortcut={["Ctrl", "Shift", "S"]}
      />
    ));
    const row = query<HTMLButtonElement>(container, "button.v2-pop-row");
    expect(row.type).toBe("button");
    expect(row.textContent).toContain("Capture visible area");
    expect(queryAll(row, ".v2-chip--key")).toHaveLength(3);

    row.click();
    expect(onClick).toHaveBeenCalledOnce();
  });
});

describe("setting row", () => {
  it("renders the label, hint, and right-aligned control", () => {
    const container = mount(() => (
      <SettingRow
        control={<span>PNG</span>}
        hint="Used for saves and copies"
        label="Format"
      />
    ));
    const row = query<HTMLElement>(container, ".v2-setting-row");
    expect(row.textContent).toContain("Format");
    expect(row.textContent).toContain("Used for saves and copies");
    expect(
      query<HTMLElement>(row, ".v2-setting-row__control").textContent
    ).toBe("PNG");
  });
});

describe("notices", () => {
  it("uses role alert for critical notices", () => {
    const critical = mount(() => (
      <Notice
        body="Your browser blocked clipboard access. Save the image instead."
        title="Couldn’t copy the image"
        tone="critical"
      />
    ));
    const alert = query<HTMLElement>(critical, '[role="alert"]');
    expect(alert.textContent).toContain("Couldn’t copy the image");
    expect(critical.querySelector('[role="status"]')).toBeNull();
  });

  it("uses role status for warning and info notices", () => {
    const warning = mount(() => (
      <Notice
        body="Save the image instead."
        title="Clipboard blocked"
        tone="warning"
      />
    ));
    const info = mount(() => (
      <Notice title="Copy is unavailable" tone="info" />
    ));

    expect(warning.querySelector('[role="alert"]')).toBeNull();
    expect(
      query<HTMLElement>(warning, '[role="status"]').textContent
    ).toContain("Clipboard blocked");
    expect(info.querySelector('[role="alert"]')).toBeNull();
    expect(query<HTMLElement>(info, '[role="status"]').textContent).toContain(
      "Copy is unavailable"
    );
  });
});

describe("leaf primitives", () => {
  it("renders each loader variant", () => {
    const container = mount(() => (
      <>
        <PixelLoader variant="drive" />
        <PixelLoader variant="dots" />
        <PixelLoader variant="orbit" />
      </>
    ));
    const loaders = queryAll<HTMLElement>(container, ".v2-pixel-loader");
    expect(loaders).toHaveLength(3);
    expect(elementAt(loaders, 0).className).toContain("v2-pixel-loader--drive");
    expect(elementAt(loaders, 1).className).toContain("v2-pixel-loader--dots");
    expect(elementAt(loaders, 2).className).toContain("v2-pixel-loader--orbit");
  });

  it("freezes a static loader and keeps nine cells", () => {
    const container = mount(() => <PixelLoader motion="static" />);
    const loader = query<HTMLElement>(container, ".v2-pixel-loader");
    expect(loader.dataset.motion).toBe("static");
    expect(queryAll(loader, ".v2-pixel")).toHaveLength(9);
  });

  it("renders done and error badges", () => {
    const container = mount(() => (
      <>
        <Badge tone="done" />
        <Badge tone="error" />
      </>
    ));
    const badges = queryAll<HTMLElement>(container, ".v2-badge");
    expect(badges).toHaveLength(2);
    expect(elementAt(badges, 0).dataset.tone).toBe("done");
    expect(elementAt(badges, 0).getAttribute("aria-hidden")).toBe("true");
    expect(elementAt(badges, 1).className).toContain("v2-badge--error");
  });

  it("shows one glyph per badge tone under base.css", () => {
    const style = document.createElement("style");
    style.textContent = readFileSync(
      path.join(import.meta.dirname, "../../src/ui/styles/base.css"),
      "utf-8"
    );
    document.head.append(style);
    onTestFinished(() => {
      style.remove();
    });
    const container = mount(() => (
      <>
        <Badge tone="done" />
        <Badge tone="error" />
      </>
    ));
    const visibleGlyphs = queryAll(container, ".v2-badge").map((badge) =>
      queryAll(badge, "svg")
        .filter((glyph) => getComputedStyle(glyph).display !== "none")
        .map((glyph) => glyph.getAttribute("class"))
    );
    expect(visibleGlyphs).toStrictEqual([["v2-badge__ok"], ["v2-badge__x"]]);
  });

  it("renders the ghost button tone", () => {
    const container = mount(() => <Button label="Copy" tone="ghost" />);
    const button = query<HTMLButtonElement>(container, "button.v2-btn");
    expect(button.className).toContain("v2-btn--ghost");
    expect(button.textContent).toBe("Copy");
  });

  it("renders Divider as a vertical hr", () => {
    const container = mount(() => <Divider />);
    const divider = query<HTMLHRElement>(container, "hr.v2-divider");
    expect(divider.getAttribute("aria-orientation")).toBe("vertical");
  });
});
