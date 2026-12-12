import { choice, expect, host, test } from "@anomaly/tear/mbt";
import { fakeBrowser } from "wxt/testing/fake-browser";

import type {
  OverlayModel,
  OverlayProgress,
} from "../../src/ui/state/overlay-model";

Object.assign(globalThis, { browser: fakeBrowser, chrome: fakeBrowser });
const { createOverlayModel } = await import("../../src/ui/state/overlay-model");

const overlay = host<
  OverlayModel,
  OverlayProgress,
  OverlayProgress | null,
  null
>({
  open: () => {
    const model = createOverlayModel();
    model.selectFullPage({ viewport: { width: 800, height: 600 } });
    model.beginCapture("save");
    return model;
  },
  act: (model, update) => {
    model.progress(update);
    return model.progressInfo();
  },
  observe: () => null,
});

export default test<OverlayProgress, undefined, { overlay: typeof overlay }>({
  id: "capture-progress",
  maxSteps: 10,
  hosts: { overlay },
  choices: () => [
    choice<OverlayProgress>({ phase: "stitching", done: 600, total: 1200 }),
    choice<OverlayProgress>({ phase: "encoding" }),
    choice<OverlayProgress>({ phase: "delivering" }),
  ],
  act: (world, update) => {
    world.hosts.overlay.send(update);
  },
  reply: (_world, sent, progress) => {
    expect(progress, "latest-progress-only").toEqual(sent.action);
  },
});
