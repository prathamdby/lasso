// @vitest-environment happy-dom

import { describe, expect, it } from "vitest";

import { viewportRect } from "../../src/core/coords";
import type { Failure, FailureKind } from "../../src/core/failure";
import { FAILURE_KINDS } from "../../src/core/failure";
import type { ModifierState } from "../../src/core/modifiers";
import type { InsetPx } from "../../src/settings";
import { INSET_VALUES } from "../../src/settings";
import type {
  OverlayModel,
  OverlayModelOptions,
  OverlayPhase,
} from "../../src/ui/state/overlay-model";
import {
  OVERLAY_PHASES,
  canTransition,
  createOverlayModel,
} from "../../src/ui/state/overlay-model";

const VIEWPORT = { width: 1000, height: 800 } as const;
const CONTEXT = { viewport: VIEWPORT, scroll: { x: 0, y: 0 } } as const;
const NO_MODIFIERS: ModifierState = {
  shiftKey: false,
  ctrlKey: false,
  altKey: false,
  metaKey: false,
};

const SAVE_PNG_KINDS: readonly FailureKind[] = [
  "clipboard-blocked",
  "too-large",
];

const RETRY_KINDS: readonly FailureKind[] = FAILURE_KINDS.filter(
  (kind) => !SAVE_PNG_KINDS.includes(kind)
);

const FAILURES: Readonly<Record<FailureKind, Failure>> = {
  cancelled: { kind: "cancelled" },
  "engine-declined": { kind: "engine-declined", reason: "no engine applies" },
  restricted: { kind: "restricted", reason: "browser-protected" },
  "clipboard-blocked": { kind: "clipboard-blocked", reason: "NotAllowedError" },
  "too-large": { kind: "too-large", sizeBytes: 300, limitBytes: 200 },
  "tab-changed": { kind: "tab-changed" },
  "sw-interrupted": { kind: "sw-interrupted" },
  "zoom-changed": { kind: "zoom-changed", expected: 1, actual: 1.25 },
  "encode-mismatch": {
    kind: "encode-mismatch",
    expected: "image/png",
    actual: "image/webp",
  },
  "nothing-captured": { kind: "nothing-captured" },
  busy: { kind: "busy" },
  unknown: { kind: "unknown", cause: new Error("boom") },
};

const failureFor = (kind: FailureKind): Failure => FAILURES[kind];

const selection = () => viewportRect(100, 100, 200, 200);

type PhaseCommand = (model: OverlayModel) => boolean;

const SETUP_BY_PHASE: Readonly<
  Record<OverlayPhase, (model: OverlayModel) => void>
> = {
  preview: (model) => {
    model.hover(null);
  },
  hover: (model) => {
    model.openInMode("pick");
    model.hover(selection());
  },
  drawing: (model) => {
    model.beginDraw(selection(), CONTEXT);
  },
  locked: (model) => {
    model.selectFreestyle(selection(), CONTEXT);
  },
  resizing: (model) => {
    model.selectFreestyle(selection(), CONTEXT);
    model.beginResize("se");
  },
  running: (model) => {
    model.selectFreestyle(selection(), CONTEXT);
    model.beginCapture("copy");
  },
  done: (model) => {
    model.selectFreestyle(selection(), CONTEXT);
    model.beginCapture("copy");
    model.finish();
  },
  error: (model) => {
    model.selectFreestyle(selection(), CONTEXT);
    model.beginCapture("copy");
    model.fail({ kind: "sw-interrupted" });
  },
  closed: (model) => {
    model.dismiss();
  },
};

const modelAt = (
  phase: OverlayPhase,
  options: OverlayModelOptions = {}
): OverlayModel => {
  const model = createOverlayModel(options);
  SETUP_BY_PHASE[phase](model);
  expect(model.phase()).toBe(phase);
  return model;
};

const EXPECTED_TRANSITIONS: Readonly<
  Record<OverlayPhase, readonly OverlayPhase[]>
> = {
  preview: ["hover", "drawing", "locked", "running", "closed"],
  hover: ["preview", "hover", "drawing", "locked", "closed"],
  drawing: ["locked", "preview", "hover", "closed"],
  locked: ["locked", "resizing", "running", "preview", "closed"],
  resizing: ["locked", "closed"],
  running: ["done", "error", "closed"],
  done: ["closed", "preview"],
  error: ["running", "done", "closed", "preview"],
  closed: [],
};

const VALID_COMMANDS: readonly (readonly [
  OverlayPhase,
  OverlayPhase,
  PhaseCommand,
])[] = [
  [
    "preview",
    "hover",
    (model) => model.openInMode("pick") && model.hover(selection()),
  ],
  ["preview", "drawing", (model) => model.beginDraw(selection(), CONTEXT)],
  ["preview", "locked", (model) => model.selectVisible(CONTEXT)],
  ["preview", "running", (model) => model.beginCapture("copy", CONTEXT)],
  ["preview", "closed", (model) => model.dismiss()],

  ["hover", "preview", (model) => model.hover(null)],
  ["hover", "hover", (model) => model.hover(selection())],
  ["hover", "drawing", (model) => model.beginDraw(selection(), CONTEXT)],
  ["hover", "locked", (model) => model.selectVisible(CONTEXT)],
  ["hover", "closed", (model) => model.dismiss()],

  ["drawing", "locked", (model) => model.lockDrawing()],
  ["drawing", "preview", (model) => model.reopenPreview()],
  ["drawing", "hover", (model) => model.hover(null)],
  ["drawing", "closed", (model) => model.dismiss()],

  ["locked", "locked", (model) => model.selectVisible(CONTEXT)],
  ["locked", "resizing", (model) => model.beginResize("se")],
  ["locked", "running", (model) => model.beginCapture("copy")],
  ["locked", "preview", (model) => model.reopenPreview()],
  ["locked", "closed", (model) => model.dismiss()],

  ["resizing", "locked", (model) => model.endResize()],
  ["resizing", "closed", (model) => model.dismiss()],

  ["running", "done", (model) => model.finish()],
  ["running", "error", (model) => model.fail(failureFor("sw-interrupted"))],
  ["running", "closed", (model) => model.dismiss()],

  ["done", "closed", (model) => model.dismiss()],
  ["done", "preview", (model) => model.reopenPreview()],

  ["error", "running", (model) => model.retry()],
  ["error", "done", (model) => model.finish()],
  ["error", "closed", (model) => model.dismiss()],
  ["error", "preview", (model) => model.reopenPreview()],
];

const ILLEGAL_COMMANDS: readonly (readonly [OverlayPhase, PhaseCommand])[] = [
  ["preview", (model) => model.finish()],
  ["preview", (model) => model.endResize()],
  ["preview", (model) => model.beginResize("se")],
  ["hover", (model) => model.beginCapture("copy")],
  ["resizing", (model) => model.beginCapture("copy")],
  ["running", (model) => model.reopenPreview()],
  ["running", (model) => model.beginCapture("save")],
  ["done", (model) => model.selectVisible(CONTEXT)],
  ["closed", (model) => model.selectVisible(CONTEXT)],
  ["closed", (model) => model.dismiss()],
  ["closed", (model) => model.reopenPreview()],
];

describe("overlay phase machine", () => {
  it("accepts exactly the legal transition table", () => {
    const actual = OVERLAY_PHASES.flatMap((from) =>
      OVERLAY_PHASES.map((to) => [from, to, canTransition(from, to)])
    );
    const expected = OVERLAY_PHASES.flatMap((from) =>
      OVERLAY_PHASES.map((to) => [
        from,
        to,
        EXPECTED_TRANSITIONS[from].includes(to),
      ])
    );

    expect(actual).toStrictEqual(expected);
  });

  it("performs every legal command transition", () => {
    const results = VALID_COMMANDS.map(([from, to, command]) => {
      const model = modelAt(from);
      return [from, to, command(model), model.phase()];
    });

    expect(results).toStrictEqual(
      VALID_COMMANDS.map(([from, to]) => [from, to, true, to])
    );
  });

  it("rejects every illegal command transition", () => {
    const results = ILLEGAL_COMMANDS.map(([phase, command]) => {
      const model = modelAt(phase);
      return [phase, command(model), model.phase()];
    });

    expect(results).toStrictEqual(
      ILLEGAL_COMMANDS.map(([phase]) => [phase, false, phase])
    );
  });

  it("[I9] Shift+click unions elements into the pick set", () => {
    const first = document.createElement("div");
    const second = document.createElement("span");
    document.body.append(first, second);

    const model = createOverlayModel();
    const selected = model.selectElement(
      first,
      viewportRect(10, 10, 100, 100),
      CONTEXT
    );
    const added = model.addMember(second, viewportRect(200, 120, 50, 50));
    const duplicate = model.addMember(second);

    expect({
      selected,
      added,
      duplicate,
      count: model.pickCount(),
      members: model.pickMembers(),
      rect: model.rect(),
    }).toStrictEqual({
      selected: true,
      added: true,
      duplicate: true,
      count: 2,
      members: [first, second],
      rect: { x: 10, y: 10, width: 240, height: 160 },
    });
  });

  it("measures every resize move from pointer-down", () => {
    const model = createOverlayModel();
    model.selectElement(
      document.createElement("div"),
      viewportRect(10, 10, 100, 80),
      CONTEXT
    );
    model.beginResize("e");
    for (const dx of [-1, -2, -2, 0]) {
      model.updateResize(dx, 0, NO_MODIFIERS);
      expect(model.rect()).toStrictEqual(viewportRect(10, 10, 100 + dx, 80));
    }
    model.endResize();
    expect(model.rect()).toStrictEqual(viewportRect(10, 10, 100, 80));
  });

  it("[I9] a manual resize clears picks and resets the outset", () => {
    const model = createOverlayModel();
    const first = document.createElement("div");
    const second = document.createElement("span");
    model.selectElement(first, viewportRect(10, 10, 100, 100), CONTEXT);
    model.addMember(second, viewportRect(200, 120, 50, 50));
    model.applyInset(16);

    const before = model.rect();
    const started = model.beginResize("se");
    const applied = model.updateResize(10, 20, NO_MODIFIERS);
    const ended = model.endResize();

    expect({
      before,
      started,
      applied,
      ended,
      count: model.pickCount(),
      members: model.pickMembers(),
      inset: model.insetPx(),
      rect: model.rect(),
      phase: model.phase(),
    }).toStrictEqual({
      before: { x: 0, y: 0, width: 266, height: 186 },
      started: true,
      applied: true,
      ended: true,
      count: 0,
      members: [],
      inset: 0,
      rect: { x: 0, y: 0, width: 276, height: 206 },
      phase: "locked",
    });
  });

  it("[I11] full page skips the crop unless the selection was resized", () => {
    const model = createOverlayModel();
    model.selectFullPage({
      viewport: VIEWPORT,
      scroll: { x: 0, y: 120 },
    });

    expect({
      resized: model.resized(),
      job: model.job(),
    }).toStrictEqual({
      resized: false,
      job: { mode: "fullpage", skipCrop: true },
    });
  });

  it("[I11] a resized full-page crop uses the capture-time scroll", () => {
    const model = createOverlayModel();
    model.selectFullPage({
      viewport: VIEWPORT,
      scroll: { x: 0, y: 120 },
    });
    model.beginResize("nw");
    model.updateResize(20, 30, NO_MODIFIERS);
    model.endResize();

    expect(model.job({ x: 0, y: 500 })).toStrictEqual({
      mode: "fullpage",
      skipCrop: false,
      rect: { x: 20, y: 530, width: 980, height: 770 },
    });
  });

  it("[I11] freezes the resized crop when the capture begins", () => {
    const model = createOverlayModel();
    model.selectFullPage({
      viewport: VIEWPORT,
      scroll: { x: 0, y: 120 },
    });
    model.beginResize("nw");
    model.updateResize(20, 30, NO_MODIFIERS);
    model.endResize();

    const started = model.beginCapture("save", {
      scroll: { x: 0, y: 650 },
    });

    expect({
      started,
      job: model.lastJob(),
      phase: model.phase(),
    }).toStrictEqual({
      started: true,
      job: {
        mode: "fullpage",
        skipCrop: false,
        rect: { x: 20, y: 680, width: 980, height: 770 },
      },
      phase: "running",
    });
  });

  it("[I11] retry keeps the exact full-page job from the failed run", () => {
    const model = createOverlayModel();
    model.selectFullPage({
      viewport: VIEWPORT,
      scroll: { x: 10, y: 120 },
    });
    model.beginResize("nw");
    model.updateResize(20, 30, NO_MODIFIERS);
    model.endResize();
    model.beginCapture("save", { scroll: { x: 10, y: 500 } });

    const frozen = model.lastJob();
    model.fail({ kind: "sw-interrupted" });
    const afterFailure = model.lastJob();
    model.retry();

    expect({
      frozen,
      afterFailure,
      retried: model.lastJob(),
      phase: model.phase(),
    }).toStrictEqual({
      frozen: {
        mode: "fullpage",
        skipCrop: false,
        rect: { x: 30, y: 530, width: 980, height: 770 },
      },
      afterFailure: {
        mode: "fullpage",
        skipCrop: false,
        rect: { x: 30, y: 530, width: 980, height: 770 },
      },
      retried: {
        mode: "fullpage",
        skipCrop: false,
        rect: { x: 30, y: 530, width: 980, height: 770 },
      },
      phase: "running",
    });
  });

  it("[D12] applies the segmented outset on a locked element", () => {
    const model = createOverlayModel({ insetPx: 8 });
    model.selectElement(
      document.createElement("div"),
      viewportRect(100, 100, 200, 200),
      CONTEXT
    );

    expect({
      values: INSET_VALUES,
      inset: model.insetPx(),
      rect: model.rect(),
    }).toStrictEqual({
      values: [0, 8, 16, 24],
      inset: 8,
      rect: { x: 92, y: 92, width: 216, height: 216 },
    });
  });

  it("[D12] expands and contracts the locked rect cleanly", () => {
    const model = createOverlayModel();
    model.selectElement(
      document.createElement("div"),
      viewportRect(100, 100, 200, 200),
      CONTEXT
    );
    const values: readonly InsetPx[] = [8, 16, 0, 24];
    const rects = values.map((value) => {
      model.applyInset(value);
      return model.rect();
    });

    expect(rects).toStrictEqual([
      { x: 92, y: 92, width: 216, height: 216 },
      { x: 84, y: 84, width: 232, height: 232 },
      { x: 100, y: 100, width: 200, height: 200 },
      { x: 76, y: 76, width: 248, height: 248 },
    ]);
  });

  it("[D12] remembers inset changes and rejects off-scale values", () => {
    const changes: InsetPx[] = [];
    const model = createOverlayModel({
      insetPx: 8,
      onInsetChange: (insetPx) => {
        changes.push(insetPx);
      },
    });
    model.selectElement(
      document.createElement("div"),
      viewportRect(100, 100, 200, 200),
      CONTEXT
    );
    model.applyInset(16);
    model.applyInset(0);
    model.applyInset(24);
    model.applyInset(24);

    expect({
      changes,
      invalid: model.applyInset(10 as InsetPx),
      inset: model.insetPx(),
    }).toStrictEqual({
      changes: [16, 0, 24],
      invalid: false,
      inset: 24,
    });
  });

  it("renders only the HUD while running", () => {
    const model = modelAt("locked");
    const locked = model.renderOverlayChrome();
    model.beginCapture("copy");
    const running = model.renderOverlayChrome();
    model.finish();

    expect({
      locked,
      running,
      done: model.renderOverlayChrome(),
      phase: model.phase(),
    }).toStrictEqual({
      locked: true,
      running: false,
      done: false,
      phase: "done",
    });
  });

  it("tracks stitch progress only while running", () => {
    const model = modelAt("running");
    const updated = model.progress({
      phase: "stitching",
      done: 3,
      total: 9,
    });

    expect({
      updated,
      info: model.progressInfo(),
    }).toStrictEqual({
      updated: true,
      info: { phase: "stitching", done: 3, total: 9 },
    });
  });

  it("maps Save PNG failure kinds to recovery", () => {
    const results = SAVE_PNG_KINDS.map((kind) => {
      const model = modelAt("running");
      return {
        kind,
        failed: model.fail(failureFor(kind)),
        error: model.phase(),
        recoverable: model.recoverable(),
        canRetryCopy: model.canRetryCopy(),
        hasJob: model.lastJob() !== null,
        retried: model.retry(),
        saved: model.saveRecovered(),
        final: model.phase(),
      };
    });

    expect(results).toStrictEqual(
      SAVE_PNG_KINDS.map((kind) => ({
        kind,
        failed: true,
        error: "error",
        recoverable: true,
        canRetryCopy: false,
        hasJob: true,
        retried: false,
        saved: true,
        final: "running",
      }))
    );
  });

  it("maps Try again failure kinds to retry", () => {
    const results = RETRY_KINDS.map((kind) => {
      const model = modelAt("running");
      return {
        kind,
        failed: model.fail(failureFor(kind)),
        error: model.phase(),
        recoverable: model.recoverable(),
        canRetryCopy: model.canRetryCopy(),
        hasJob: model.lastJob() !== null,
        saved: model.saveRecovered(),
        retried: model.retry(),
        final: model.phase(),
      };
    });

    expect(results).toStrictEqual(
      RETRY_KINDS.map((kind) => ({
        kind,
        failed: true,
        error: "error",
        recoverable: false,
        canRetryCopy: false,
        hasJob: true,
        saved: false,
        retried: true,
        final: "running",
      }))
    );
  });

  it("offers Save PNG before retry for clipboard failures", () => {
    const model = modelAt("running");
    const failed = model.fail(
      { kind: "clipboard-blocked" },
      { canRetryCopy: true }
    );
    const recoverable = model.recoverable();
    const canRetryCopy = model.canRetryCopy();
    const retried = model.retry();
    const saved = model.saveRecovered();

    expect({
      failed,
      retried,
      saved,
      recoverable,
      canRetryCopy,
      phase: model.phase(),
      action: model.action(),
    }).toStrictEqual({
      failed: true,
      retried: false,
      saved: true,
      recoverable: true,
      canRetryCopy: true,
      phase: "running",
      action: "save",
    });
  });

  it("offers the ghost Copy retry only on the click-armed strategy", () => {
    const model = modelAt("running");
    model.fail({ kind: "clipboard-blocked" }, { canRetryCopy: true });

    expect({
      copied: model.copyRecovered(),
      phase: model.phase(),
      action: model.action(),
    }).toStrictEqual({
      copied: true,
      phase: "running",
      action: "copy",
    });
  });

  it("never offers Copy or Save recovery after an interruption", () => {
    const model = modelAt("running");
    model.fail({ kind: "sw-interrupted" });

    expect({
      recoverable: model.recoverable(),
      canRetryCopy: model.canRetryCopy(),
      copied: model.copyRecovered(),
      saved: model.saveRecovered(),
      retried: model.retry(),
    }).toStrictEqual({
      recoverable: false,
      canRetryCopy: false,
      copied: false,
      saved: false,
      retried: true,
    });
  });

  it("keeps the failed job while recovering and retrying", () => {
    const model = createOverlayModel();
    model.selectElement(document.createElement("div"), selection(), CONTEXT);
    model.beginCapture("copy");
    const frozen = model.lastJob();
    model.fail({ kind: "sw-interrupted" });
    const afterFailure = model.lastJob();
    model.applyInset(24);
    const insetJob = model.job();
    model.retry();

    expect({
      frozen,
      afterFailure,
      insetJob,
      retried: model.lastJob(),
    }).toStrictEqual({
      frozen: {
        mode: "element",
        skipCrop: false,
        rect: { x: 100, y: 100, width: 200, height: 200 },
      },
      afterFailure: {
        mode: "element",
        skipCrop: false,
        rect: { x: 100, y: 100, width: 200, height: 200 },
      },
      insetJob: {
        mode: "element",
        skipCrop: false,
        rect: { x: 76, y: 76, width: 248, height: 248 },
      },
      retried: {
        mode: "element",
        skipCrop: false,
        rect: { x: 100, y: 100, width: 200, height: 200 },
      },
    });
  });

  it("reopens quick preview from idle, resized, done, and error", () => {
    const phases: readonly OverlayPhase[] = [
      "locked",
      "done",
      "error",
      "resizing",
    ];
    const results = phases.map((phase) => {
      const model = modelAt(phase);
      return [
        phase,
        model.reopenPreview(),
        model.phase(),
        model.rect(),
        model.pickCount(),
      ];
    });

    expect(results).toStrictEqual(
      phases.map((phase) => [phase, true, "preview", null, 0])
    );
  });

  it("repeats quick preview without changing preview", () => {
    const model = modelAt("preview");

    expect({
      reopened: model.reopenPreview(),
      phase: model.phase(),
    }).toStrictEqual({ reopened: true, phase: "preview" });
  });

  it("ignores the shortcut while running or closed", () => {
    const phases: readonly OverlayPhase[] = ["running", "closed"];
    const results = phases.map((phase) => {
      const model = modelAt(phase);
      return [phase, model.reopenPreview(), model.phase()];
    });

    expect(results).toStrictEqual(phases.map((phase) => [phase, false, phase]));
  });

  it("[I20] stores the finished delivery outcome for the HUD", () => {
    const model = modelAt("running");
    const outcome = {
      action: "save",
      fallbackNotice: "Saved PNG · too wide for WebP",
      heightDev: 9640,
      mime: "image/png",
      parts: 3,
      truncationReason: "Cropped to 16384 px wide",
      truncated: true,
      widthDev: 2880,
    } as const;

    expect({
      finished: model.finish(outcome),
      outcome: model.doneOutcome(),
      phase: model.phase(),
    }).toStrictEqual({
      finished: true,
      outcome,
      phase: "done",
    });
  });

  it("[I20] keeps finish() without an outcome valid for recovery paths", () => {
    const model = modelAt("running");

    expect({
      finished: model.finish(),
      outcome: model.doneOutcome(),
      phase: model.phase(),
    }).toStrictEqual({
      finished: true,
      outcome: undefined,
      phase: "done",
    });
  });

  it("[REV2 #11] bumps previewGeneration on repeat preview and mode opens", () => {
    const model = modelAt("preview");
    const initial = model.previewGeneration();
    const repeated = model.reopenPreview();
    const afterRepeat = model.previewGeneration();
    model.selectFreestyle(selection(), CONTEXT);
    const opened = model.openInMode("pick");

    expect({
      afterRepeat,
      initial,
      mode: model.mode(),
      opened,
      openedGeneration: model.previewGeneration(),
      repeated,
      phase: model.phase(),
    }).toStrictEqual({
      afterRepeat: 1,
      initial: 0,
      mode: "element",
      opened: true,
      openedGeneration: 2,
      repeated: true,
      phase: "preview",
    });
  });

  it("locks the viewport until the user confirms visible capture", () => {
    const model = createOverlayModel();
    expect(
      model.openInMode("visible", {
        viewport: VIEWPORT,
        scroll: { x: 0, y: 120 },
      })
    ).toBeTruthy();
    expect(model.phase()).toBe("locked");
    expect(model.rect()).toStrictEqual({
      x: 0,
      y: 0,
      width: 1000,
      height: 800,
    });
    expect({ resized: model.resized(), job: model.job() }).toStrictEqual({
      resized: false,
      job: {
        mode: "visible",
        skipCrop: false,
        rect: { x: 0, y: 120, width: 1000, height: 800 },
      },
    });
    const started = model.beginCapture("copy", { scroll: { x: 4, y: 500 } });
    expect({
      phase: model.phase(),
      mode: model.mode(),
      job: model.lastJob(),
      started,
    }).toStrictEqual({
      phase: "running",
      mode: "visible",
      started: true,
      job: {
        mode: "visible",
        skipCrop: false,
        rect: { x: 4, y: 500, width: 1000, height: 800 },
      },
    });
  });

  it.each(["visible", "fullpage"] as const)(
    "keeps %s capture when a handle leaves the viewport box unchanged",
    (mode) => {
      const model = createOverlayModel();
      model.openInMode(mode, CONTEXT);
      const originalJob = model.job();

      model.beginResize("se");
      expect(model.job()).toStrictEqual(originalJob);
      model.updateResize(1, 1, NO_MODIFIERS);
      expect(model.job()).toStrictEqual(originalJob);
      model.updateResize(-40, -20, NO_MODIFIERS);
      expect(model.resized()).toBeTruthy();
      model.updateResize(0, 0, NO_MODIFIERS);
      model.endResize();

      expect(model.resized()).toBeFalsy();
      const started = model.beginCapture("save");
      expect({ started, job: model.lastJob() }).toStrictEqual({
        started: true,
        job: originalJob,
      });
    }
  );

  it("[REV2 #7] opens full page locked with the supplied context", () => {
    const model = createOverlayModel();
    const opened = model.openInMode("fullpage", CONTEXT);

    expect({
      job: model.job(),
      mode: model.mode(),
      opened,
      phase: model.phase(),
      rect: model.rect(),
    }).toStrictEqual({
      job: { mode: "fullpage", skipCrop: true },
      mode: "fullpage",
      opened: true,
      phase: "locked",
      rect: { x: 0, y: 0, width: 1000, height: 800 },
    });
  });

  it("[REV2 #7] opens freestyle preview without locking a selection", () => {
    const model = modelAt("done");
    const opened = model.openInMode("freestyle");

    expect({
      opened,
      mode: model.mode(),
      phase: model.phase(),
      rect: model.rect(),
    }).toStrictEqual({
      opened: true,
      mode: "freestyle",
      phase: "preview",
      rect: null,
    });
  });

  it("ignores element hover in freestyle mode but keeps draw working", () => {
    const model = createOverlayModel();
    const opened = model.openInMode("freestyle", CONTEXT);
    const target = document.createElement("div");
    const rect = selection();

    const hovered = model.hover(rect, target);

    expect({ opened, hovered }).toStrictEqual({ opened: true, hovered: false });
    expect({
      phase: model.phase(),
      mode: model.mode(),
      hoverRect: model.hoverRect(),
      hoverTarget: model.hoverTarget(),
    }).toStrictEqual({
      phase: "preview",
      mode: "freestyle",
      hoverRect: null,
      hoverTarget: null,
    });

    const began = model.beginDraw(rect, CONTEXT);
    const updated = model.updateDraw(viewportRect(50, 50, 300, 300));
    const locked = model.lockDrawing(CONTEXT);

    expect({ began, updated, locked }).toStrictEqual({
      began: true,
      updated: true,
      locked: true,
    });
    expect({
      phase: model.phase(),
      mode: model.mode(),
      rect: model.rect(),
    }).toStrictEqual({
      phase: "locked",
      mode: "freestyle",
      rect: { x: 50, y: 50, width: 300, height: 300 },
    });
  });

  it("keeps the quick preview menu up while the pointer moves", () => {
    const target = document.createElement("div");
    const rect = selection();

    const plain = createOverlayModel();
    const plainHovered = plain.hover(rect, target);

    expect({
      plainHovered,
      phase: plain.phase(),
      mode: plain.mode(),
      hoverRect: plain.hoverRect(),
      hoverTarget: plain.hoverTarget(),
    }).toStrictEqual({
      plainHovered: false,
      phase: "preview",
      mode: "visible",
      hoverRect: null,
      hoverTarget: null,
    });
  });

  it("keeps element hover and pick working in pick mode", () => {
    const target = document.createElement("div");
    const rect = selection();

    const pick = createOverlayModel();
    const opened = pick.openInMode("pick", CONTEXT);
    const pickHovered = pick.hover(rect, target);

    expect({ opened, pickHovered }).toStrictEqual({
      opened: true,
      pickHovered: true,
    });
    expect({
      phase: pick.phase(),
      mode: pick.mode(),
      hoverRect: pick.hoverRect(),
      hoverTarget: pick.hoverTarget(),
    }).toStrictEqual({
      phase: "hover",
      mode: "element",
      hoverRect: rect,
      hoverTarget: target,
    });
    const picked = pick.selectElement(target, rect, CONTEXT);
    expect({ picked, phase: pick.phase(), mode: pick.mode() }).toStrictEqual({
      picked: true,
      phase: "locked",
      mode: "element",
    });
  });

  it("previews a shift-hover union without changing the capture", () => {
    const model = createOverlayModel();
    const first = document.createElement("div");
    const second = document.createElement("span");
    model.selectElement(first, viewportRect(10, 10, 100, 80), CONTEXT);
    model.applyInset(8);

    const previewed = model.previewMember(viewportRect(180, 40, 40, 20));
    const committed = { x: 2, y: 2, width: 116, height: 96 };
    const grown = { x: 2, y: 2, width: 226, height: 96 };

    expect({
      previewed,
      rect: model.rect(),
      frame: model.frameRect(),
      job: model.job(),
    }).toStrictEqual({
      previewed: true,
      rect: committed,
      frame: grown,
      job: {
        mode: "element",
        skipCrop: false,
        rect: committed,
      },
    });

    const inside = model.previewMember(viewportRect(20, 20, 10, 10));
    expect({ inside, frame: model.frameRect() }).toStrictEqual({
      inside: true,
      frame: committed,
    });

    model.previewMember(viewportRect(180, 40, 40, 20));
    const added = model.addMember(second, viewportRect(180, 40, 40, 20));
    expect({
      added,
      rect: model.rect(),
      frame: model.frameRect(),
    }).toStrictEqual({
      added: true,
      rect: grown,
      frame: grown,
    });
  });

  it("drops the shift-hover preview when the selection is no longer an element pick", () => {
    const idle = createOverlayModel();
    const rejected = idle.previewMember(viewportRect(1, 1, 20, 20));

    const freestyle = createOverlayModel();
    freestyle.selectFreestyle(viewportRect(4, 4, 40, 40), CONTEXT);
    const freestylePreview = freestyle.previewMember(
      viewportRect(80, 80, 20, 20)
    );

    const resizing = createOverlayModel();
    const element = document.createElement("div");
    resizing.selectElement(element, viewportRect(10, 10, 100, 80), CONTEXT);
    resizing.previewMember(viewportRect(180, 40, 40, 20));
    const started = resizing.beginResize("se");

    expect({
      rejected,
      idleFrame: idle.frameRect(),
      freestylePreview,
      freestyleFrame: freestyle.frameRect(),
      started,
      resizeFrame: resizing.frameRect(),
      resizeRect: resizing.rect(),
    }).toStrictEqual({
      rejected: false,
      idleFrame: null,
      freestylePreview: false,
      freestyleFrame: { x: 4, y: 4, width: 40, height: 40 },
      started: true,
      resizeFrame: { x: 10, y: 10, width: 100, height: 80 },
      resizeRect: { x: 10, y: 10, width: 100, height: 80 },
    });
  });

  it("replaces the shift-hover preview instead of keeping the previous hover", () => {
    const model = createOverlayModel();
    const element = document.createElement("div");
    const base = { x: 10, y: 10, width: 100, height: 80 };
    model.selectElement(element, viewportRect(10, 10, 100, 80), CONTEXT);

    model.previewMember(viewportRect(200, 10, 40, 40));
    expect(model.frameRect()).toStrictEqual({
      x: 10,
      y: 10,
      width: 230,
      height: 80,
    });

    model.previewMember(viewportRect(10, 200, 40, 40));
    expect(model.frameRect()).toStrictEqual({
      x: 10,
      y: 10,
      width: 100,
      height: 230,
    });

    model.previewMember(null);
    expect(model.frameRect()).toStrictEqual(base);

    model.previewMember(viewportRect(200, 10, 40, 40));
    const duplicate = model.addMember(element, viewportRect(400, 10, 20, 20));
    expect({
      duplicate,
      rect: model.rect(),
      frame: model.frameRect(),
    }).toStrictEqual({
      duplicate: true,
      rect: base,
      frame: base,
    });
  });

  it("captures the committed rect and clears a preview on dismiss", () => {
    const model = createOverlayModel();
    const element = document.createElement("div");
    model.selectElement(element, viewportRect(10, 10, 100, 80), CONTEXT);
    model.previewMember(viewportRect(120, 10, 40, 20));
    const started = model.beginCapture("copy");
    const committed = { x: 10, y: 10, width: 100, height: 80 };

    expect({
      started,
      rect: model.rect(),
      frame: model.frameRect(),
      job: model.job(),
    }).toStrictEqual({
      started: true,
      rect: committed,
      frame: committed,
      job: {
        mode: "element",
        skipCrop: false,
        rect: committed,
      },
    });

    const other = createOverlayModel();
    const second = document.createElement("span");
    other.selectElement(second, viewportRect(10, 10, 100, 80), CONTEXT);
    other.previewMember(viewportRect(200, 10, 40, 40));
    const dismissed = other.dismiss();
    expect({ dismissed, frame: other.frameRect() }).toStrictEqual({
      dismissed: true,
      frame: null,
    });
  });
});
