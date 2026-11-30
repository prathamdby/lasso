import { unzlibSync } from "fflate";
import { describe, expect, it } from "vitest";

import { stitchEngine } from "../../src/capture/engines/stitch";
import type {
  EngineContext,
  EnginePageMetrics,
  EnginePageSession,
  EngineProgress,
} from "../../src/capture/engines/types";
import { MAX_STITCH_GRABS } from "../../src/core/coverage";
import { FailureError } from "../../src/core/failure";
import { MAX_CANVAS_AREA, MAX_CANVAS_DIM } from "../../src/core/geometry";
import { createPacer } from "../../src/core/pacer";
import { Scope } from "../../src/core/scope";
import type { EncodedOutput } from "../../src/image/encode";
import type { Capabilities } from "../../src/platform/capabilities";
import type { MemoryPixelBackend } from "../../src/platform/pixels";
import {
  createMemoryPixelBackend,
  createRgbaFrameBlob,
} from "../../src/platform/pixels";
import type { TabCaptureBrowser } from "../../src/platform/tab-capture";
import { captureViewport } from "../../src/platform/tab-capture";
import { asCaptureId } from "../../src/protocol/envelope";
import type { CaptureJob } from "../../src/protocol/ops";

const CAPTURE_ID = asCaptureId("capture-stitch-test");
const TAB_ID = 7;
const WINDOW_ID = 3;
const FULL_PAGE_JOB: CaptureJob = { action: "save", mode: "fullpage" };

const CHANNELS = 3;
const BYTES_PER_PIXEL = 4;
const PNG_SIGNATURE_LENGTH = 8;
const CHUNK_LENGTH_BYTES = 4;
const CHUNK_TYPE_BYTES = 4;
const CHUNK_CRC_BYTES = 4;
const CHUNK_OVERHEAD_BYTES = 12;
const FILTER_NONE = 0;
const FILTER_SUB = 1;
const FILTER_UP = 2;
const FILTER_AVERAGE = 3;
const FILTER_PAETH = 4;
const TEXT_DECODER = new TextDecoder();

const CONTENT_RED = 10;
const CONTENT_GREEN = 20;
const CONTENT_BLUE = 30;
const SCROLLBAR_GREY = 200;
const CAPTURE_DURATION_MS = 40;
const PACER_GAP_MS = 500;

const CAPABILITIES: Capabilities = {
  browser: "chrome",
  clipboard: "sw-navigator",
  downloads: "offscreen",
  encoders: { jpeg: true, webp: true },
  limits: {
    maxCanvasArea: MAX_CANVAS_AREA,
    maxCanvasDim: MAX_CANVAS_DIM,
    maxRectChunkDevicePx: 8192,
  },
  rectCapture: false,
};

interface PngChunk {
  readonly type: string;
  readonly data: Uint8Array;
}

interface DecodedPng {
  readonly width: number;
  readonly height: number;
  readonly rgb: Uint8Array;
}

const totalLength = (parts: readonly Uint8Array[]): number => {
  let total = 0;
  for (const part of parts) {
    total += part.length;
  }
  return total;
};

const concatBytes = (parts: readonly Uint8Array[]): Uint8Array => {
  const result = new Uint8Array(totalLength(parts));
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
};

const parseChunks = (bytes: Uint8Array): PngChunk[] => {
  const chunks: PngChunk[] = [];
  let offset = PNG_SIGNATURE_LENGTH;
  while (offset + CHUNK_OVERHEAD_BYTES <= bytes.length) {
    const lengthView = new DataView(
      bytes.buffer,
      bytes.byteOffset + offset,
      CHUNK_LENGTH_BYTES
    );
    const length = lengthView.getUint32(0, false);
    const typeStart = offset + CHUNK_LENGTH_BYTES;
    const type = TEXT_DECODER.decode(
      bytes.subarray(typeStart, typeStart + CHUNK_TYPE_BYTES)
    );
    const dataStart = typeStart + CHUNK_TYPE_BYTES;
    chunks.push({
      data: bytes.subarray(dataStart, dataStart + length),
      type,
    });
    offset = dataStart + length + CHUNK_CRC_BYTES;
  }
  return chunks;
};

const paethPredictor = (left: number, up: number, upLeft: number): number => {
  const estimate = left + up - upLeft;
  const leftDistance = Math.abs(estimate - left);
  const upDistance = Math.abs(estimate - up);
  const upLeftDistance = Math.abs(estimate - upLeft);
  if (leftDistance <= upDistance && leftDistance <= upLeftDistance) {
    return left;
  }
  if (upDistance <= upLeftDistance) {
    return up;
  }
  return upLeft;
};

const unfilter = (
  filter: number,
  left: number,
  up: number,
  upLeft: number
): number => {
  if (filter === FILTER_NONE) {
    return 0;
  }
  if (filter === FILTER_SUB) {
    return left;
  }
  if (filter === FILTER_UP) {
    return up;
  }
  if (filter === FILTER_AVERAGE) {
    return Math.floor((left + up) / 2);
  }
  if (filter === FILTER_PAETH) {
    return paethPredictor(left, up, upLeft);
  }
  throw new Error(`decodePng: unknown filter type ${filter}`);
};

const decodePng = async (blob: Blob): Promise<DecodedPng> => {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const chunks = parseChunks(bytes);
  const header = chunks.at(0);
  if (header === undefined || header.type !== "IHDR") {
    throw new Error("decodePng: first chunk is not IHDR");
  }
  const headerView = new DataView(
    header.data.buffer,
    header.data.byteOffset,
    header.data.byteLength
  );
  const width = headerView.getUint32(0, false);
  const height = headerView.getUint32(4, false);
  const inflated = unzlibSync(
    concatBytes(
      chunks.filter((chunk) => chunk.type === "IDAT").map((chunk) => chunk.data)
    )
  );
  const stride = width * CHANNELS;
  const rgb = new Uint8Array(stride * height);
  let offset = 0;

  for (let row = 0; row < height; row += 1) {
    const filter = inflated[offset] ?? 0;
    offset += 1;
    const rowStart = row * stride;
    for (let column = 0; column < stride; column += 1) {
      const filtered = inflated[offset] ?? 0;
      offset += 1;
      const left =
        column < CHANNELS ? 0 : (rgb[rowStart + column - CHANNELS] ?? 0);
      const up = row === 0 ? 0 : (rgb[rowStart - stride + column] ?? 0);
      const upLeft =
        column < CHANNELS || row === 0
          ? 0
          : (rgb[rowStart - stride + column - CHANNELS] ?? 0);
      rgb[rowStart + column] = filtered + unfilter(filter, left, up, upLeft);
    }
  }

  if (offset !== inflated.length) {
    throw new Error(
      `decodePng: consumed ${offset} of ${inflated.length} inflated bytes`
    );
  }
  return { height, rgb, width };
};

const rgbAt = (
  png: DecodedPng,
  x: number,
  y: number
): readonly [number, number, number] => {
  const offset = (y * png.width + x) * CHANNELS;
  return [
    png.rgb[offset] ?? 0,
    png.rgb[offset + 1] ?? 0,
    png.rgb[offset + 2] ?? 0,
  ];
};

const countColor = (
  png: DecodedPng,
  color: readonly [number, number, number]
): number => {
  const [red, green, blue] = color;
  let count = 0;
  for (let offset = 0; offset < png.rgb.length; offset += CHANNELS) {
    if (
      png.rgb[offset] === red &&
      png.rgb[offset + 1] === green &&
      png.rgb[offset + 2] === blue
    ) {
      count += 1;
    }
  }
  return count;
};

const solidBlob = (
  width: number,
  height: number,
  color: readonly [number, number, number] = [
    CONTENT_RED,
    CONTENT_GREEN,
    CONTENT_BLUE,
  ]
): Blob => {
  const [red, green, blue] = color;
  const data = new Uint8ClampedArray(width * height * BYTES_PER_PIXEL);
  for (let offset = 0; offset < data.length; offset += BYTES_PER_PIXEL) {
    data[offset] = red;
    data[offset + 1] = green;
    data[offset + 2] = blue;
    data[offset + 3] = 255;
  }
  return createRgbaFrameBlob({ data, height, width });
};

const columnBlob = (
  width: number,
  height: number,
  contentStart: number,
  contentEnd: number
): Blob => {
  const data = new Uint8ClampedArray(width * height * BYTES_PER_PIXEL);
  for (let row = 0; row < height; row += 1) {
    for (let column = 0; column < width; column += 1) {
      const offset = (row * width + column) * BYTES_PER_PIXEL;
      const content = column >= contentStart && column < contentEnd;
      data[offset] = content ? CONTENT_RED : SCROLLBAR_GREY;
      data[offset + 1] = content ? CONTENT_GREEN : SCROLLBAR_GREY;
      data[offset + 2] = content ? CONTENT_BLUE : SCROLLBAR_GREY;
      data[offset + 3] = 255;
    }
  }
  return createRgbaFrameBlob({ data, height, width });
};

const metricsFor = (
  overrides: Partial<EnginePageMetrics> = {}
): EnginePageMetrics => ({
  contentOffsetXCss: 0,
  dpr: 1,
  pageHeightCss: 2400,
  pageWidthCss: 64,
  rtl: false,
  scrollbarWidthCss: 0,
  scrollX: 0,
  scrollY: 0,
  viewportHeightCss: 800,
  viewportWidthCss: 64,
  ...overrides,
});

interface FakePageOptions {
  readonly metrics: EnginePageMetrics;
  readonly hudBandDev?: number;
  readonly resolveScroll?: (targetY: number, index: number) => number;
  readonly pageHeightAt?: (index: number) => number;
}

interface FakePage {
  readonly session: EnginePageSession;
  readonly events: string[];
  readonly scrollTargets: number[];
  readonly actualY: () => number;
  readonly hidden: () => boolean;
}

const createFakePage = (options: FakePageOptions): FakePage => {
  const events: string[] = [];
  const scrollTargets: number[] = [];
  const hudBandDev = options.hudBandDev ?? 52;
  let actualY = 0;
  let hidden = false;

  const session: EnginePageSession = {
    beginCapture: (_captureId, mode) => {
      events.push(`begin:${mode}`);
      return Promise.resolve({ started: true });
    },
    endCapture: () => {
      events.push("end");
      hidden = false;
      return Promise.resolve({ ended: true });
    },
    hideForGrab: () => {
      hidden = true;
      events.push("hide");
      return Promise.resolve({ hidden: true, hudBandDev });
    },
    measurePage: () => {
      events.push("measure");
      return Promise.resolve(options.metrics);
    },
    prepareFullPage: () => {
      events.push("prepare");
      return Promise.resolve({ hudBandDev, metrics: options.metrics });
    },
    scrollAndPin: (_captureId, targetY) => {
      const index = scrollTargets.length;
      scrollTargets.push(targetY);
      actualY = options.resolveScroll?.(targetY, index) ?? targetY;
      events.push(`scroll:${targetY}`);
      return Promise.resolve({
        actualY,
        hudBandDev,
        pageHeightCss:
          options.pageHeightAt?.(index) ?? options.metrics.pageHeightCss,
        viewportHeightCss: options.metrics.viewportHeightCss,
      });
    },
    showAfterGrab: () => {
      hidden = false;
      events.push("show");
      return Promise.resolve({ shown: true });
    },
  };

  return {
    actualY: () => actualY,
    events,
    hidden: () => hidden,
    scrollTargets,
    session,
  };
};

interface HarnessOptions {
  readonly page: FakePage;
  readonly backend: MemoryPixelBackend;
  readonly capture: EngineContext["captureViewport"];
  readonly onCommit?: () => void;
  readonly onCaptured?: () => void;
  readonly progress?: EngineProgress[];
}

const contextFor = (scope: Scope, options: HarnessOptions): EngineContext => ({
  action: "save",
  capabilities: CAPABILITIES,
  captureDocumentRect: () => {
    throw new Error("stitch does not capture document rects");
  },
  captureId: CAPTURE_ID,
  captureViewport: options.capture,
  format: "png",
  onProgress: (progress) => {
    options.progress?.push(progress);
  },
  page: options.page.session,
  pixels: options.backend,
  scope,
  signal: scope.signal,
  tabId: TAB_ID,
  windowId: WINDOW_ID,
  ...(options.onCaptured === undefined
    ? {}
    : { onCaptured: options.onCaptured }),
  ...(options.onCommit === undefined ? {} : { onCommit: options.onCommit }),
});

const runEngine = async (options: HarnessOptions): Promise<EncodedOutput> => {
  const scope = new Scope();
  try {
    return await stitchEngine.run(FULL_PAGE_JOB, contextFor(scope, options));
  } finally {
    await scope.close();
  }
};

const runEngineFailure = async (options: HarnessOptions): Promise<unknown> => {
  const scope = new Scope();
  try {
    await stitchEngine.run(FULL_PAGE_JOB, contextFor(scope, options));
    return null;
  } catch (error) {
    return error;
  } finally {
    await scope.close();
  }
};

const recordingFrame =
  (page: FakePage, blob: Blob): EngineContext["captureViewport"] =>
  (_tabId, _windowId, signal) => {
    signal.throwIfAborted();
    page.events.push(`grab:${page.actualY()}`);
    return Promise.resolve(blob);
  };

const expectNoLeaks = (backend: MemoryPixelBackend): void => {
  expect(backend.stats.activeBitmaps).toBe(0);
  expect(backend.stats.activeSurfaces).toBe(0);
  expect(backend.stats.openBitmaps).toBe(backend.stats.closedBitmaps);
};

const requirePart = (output: EncodedOutput): Blob => {
  const [part] = output.parts;
  if (part === undefined) {
    throw new RangeError("expected one encoded part");
  }
  return part.blob;
};

const phaseTransitions = (events: readonly EngineProgress[]): string[] => {
  const phases = events.map((event) => event.phase);
  return phases.filter(
    (phase, index) => index === 0 || phase !== phases[index - 1]
  );
};

describe("stitch engine", () => {
  it("[I5] pins after every scroll and grabs only after the settle", async () => {
    const page = createFakePage({ metrics: metricsFor() });
    const backend = createMemoryPixelBackend();
    const progress: EngineProgress[] = [];
    const output = await runEngine({
      backend,
      capture: recordingFrame(page, solidBlob(64, 800)),
      page,
      progress,
    });

    expect({
      events: page.events,
      height: output.height,
      hidden: page.hidden(),
      progress: phaseTransitions(progress),
      targets: page.scrollTargets,
    }).toStrictEqual({
      events: [
        "begin:fullpage",
        "prepare",
        "scroll:0",
        "hide",
        "grab:0",
        "show",
        "scroll:800",
        "grab:800",
        "scroll:1548",
        "grab:1548",
        "scroll:1600",
        "hide",
        "grab:1600",
        "show",
        "end",
      ],
      height: 2400,
      hidden: false,
      progress: ["stitching", "encoding"],
      targets: [0, 800, 1548, 1600],
    });
    expectNoLeaks(backend);
  });

  it("[D4] leaves at least the pacer gap after the previous capture completed", async () => {
    const page = createFakePage({ metrics: metricsFor() });
    const backend = createMemoryPixelBackend();
    const frame = await solidBlob(64, 800).arrayBuffer();
    const dataUrl = `data:image/png;base64,${btoa(
      Array.from(new Uint8Array(frame), (byte) =>
        String.fromCodePoint(byte)
      ).join("")
    )}`;

    let clock = 0;
    const starts: number[] = [];
    const completions: number[] = [];
    const pacer = createPacer({
      gapMs: PACER_GAP_MS,
      isQuotaError: () => false,
      now: () => clock,
      retryMs: PACER_GAP_MS + 50,
      sleep: (ms) => {
        clock += ms;
        return Promise.resolve();
      },
    });
    const fakeBrowser: TabCaptureBrowser = {
      tabs: {
        captureVisibleTab: () => {
          starts.push(clock);
          clock += CAPTURE_DURATION_MS;
          completions.push(clock);
          return Promise.resolve(dataUrl);
        },
        get: () => Promise.resolve({ active: true, windowId: WINDOW_ID }),
      },
    };

    const output = await runEngine({
      backend,
      capture: (tabId, windowId, signal) =>
        captureViewport(tabId, windowId, signal, {
          browser: fakeBrowser,
          pacer,
        }),
      page,
    });

    const gaps = starts
      .slice(1)
      .map((start, index) => start - (completions[index] ?? 0));
    expect(starts).toHaveLength(4);
    expect(gaps.every((gap) => gap >= PACER_GAP_MS)).toBeTruthy();
    expect(output.height).toBe(2400);
    expectNoLeaks(backend);
  });

  it("[I12] grows the coverage bound and ignores a smaller later measurement", async () => {
    const heights = [1000, 2400, 1800, 2400];
    const page = createFakePage({
      metrics: metricsFor({ pageHeightCss: 1000 }),
      pageHeightAt: (index) => heights[index] ?? 2400,
    });
    const backend = createMemoryPixelBackend();
    const output = await runEngine({
      backend,
      capture: recordingFrame(page, solidBlob(64, 800)),
      page,
    });

    expect(page.scrollTargets).toStrictEqual([0, 200, 1000, 1600]);
    expect(page.scrollTargets.at(-1)).toBeGreaterThan(1000);
    expect(output.height).toBe(2400);
    expect(output.truncated).toBeUndefined();
    expectNoLeaks(backend);
  });

  it("[I12] stops cleanly at the 500-grab cap and reports truncation", async () => {
    const page = createFakePage({
      hudBandDev: 0,
      metrics: metricsFor({
        pageHeightCss: 10_000,
        viewportHeightCss: 100,
        viewportWidthCss: 4,
      }),
      resolveScroll: (_targetY, index) =>
        index === 0 ? 0 : Math.min(9900, index),
    });
    const backend = createMemoryPixelBackend();
    const output = await runEngine({
      backend,
      capture: recordingFrame(page, solidBlob(4, 100)),
      page,
    });

    expect(page.scrollTargets).toHaveLength(MAX_STITCH_GRABS);
    expect({
      height: output.height,
      reason: output.truncationReason,
      truncated: output.truncated,
    }).toStrictEqual({
      height: 599,
      reason: "grab-cap",
      truncated: true,
    });
    expectNoLeaks(backend);
  }, 30_000);

  it("[I15] reports a frozen page as truncated coverage", async () => {
    const page = createFakePage({
      metrics: metricsFor({ pageHeightCss: 5000 }),
      resolveScroll: () => 0,
    });
    const backend = createMemoryPixelBackend();
    const output = await runEngine({
      backend,
      capture: recordingFrame(page, solidBlob(64, 800)),
      page,
    });

    expect(page.scrollTargets).toStrictEqual([0, 800, 800]);
    expect({
      height: output.height,
      reason: output.truncationReason,
      truncated: output.truncated,
    }).toStrictEqual({
      height: 800,
      reason: "stall",
      truncated: true,
    });
    expectNoLeaks(backend);
  });

  it("crops the layout viewport and drops the LTR scrollbar column [D10]", async () => {
    const page = createFakePage({
      hudBandDev: 0,
      metrics: metricsFor({
        pageHeightCss: 600,
        pageWidthCss: 1015,
        scrollbarWidthCss: 15,
        viewportHeightCss: 600,
        viewportWidthCss: 1000,
      }),
    });
    const backend = createMemoryPixelBackend();
    const output = await runEngine({
      backend,
      capture: recordingFrame(page, columnBlob(1015, 600, 0, 1000)),
      page,
    });
    const png = await decodePng(requirePart(output));

    expect({ height: png.height, width: png.width }).toStrictEqual({
      height: 600,
      width: 1000,
    });
    expect(rgbAt(png, 0, 0)).toStrictEqual([
      CONTENT_RED,
      CONTENT_GREEN,
      CONTENT_BLUE,
    ]);
    expect(rgbAt(png, 999, 599)).toStrictEqual([
      CONTENT_RED,
      CONTENT_GREEN,
      CONTENT_BLUE,
    ]);
    expect(
      countColor(png, [SCROLLBAR_GREY, SCROLLBAR_GREY, SCROLLBAR_GREY])
    ).toBe(0);
    expectNoLeaks(backend);
  });

  it("offsets the layout crop for an RTL scrollbar [D10]", async () => {
    const page = createFakePage({
      hudBandDev: 0,
      metrics: metricsFor({
        contentOffsetXCss: 15,
        pageHeightCss: 600,
        pageWidthCss: 1015,
        rtl: true,
        scrollbarWidthCss: 15,
        viewportHeightCss: 600,
        viewportWidthCss: 1000,
      }),
    });
    const backend = createMemoryPixelBackend();
    const output = await runEngine({
      backend,
      capture: recordingFrame(page, columnBlob(1015, 600, 15, 1015)),
      page,
    });
    const png = await decodePng(requirePart(output));

    expect({ height: png.height, width: png.width }).toStrictEqual({
      height: 600,
      width: 1000,
    });
    expect(rgbAt(png, 0, 0)).toStrictEqual([
      CONTENT_RED,
      CONTENT_GREEN,
      CONTENT_BLUE,
    ]);
    expect(rgbAt(png, 999, 0)).toStrictEqual([
      CONTENT_RED,
      CONTENT_GREEN,
      CONTENT_BLUE,
    ]);
    expect(
      countColor(png, [SCROLLBAR_GREY, SCROLLBAR_GREY, SCROLLBAR_GREY])
    ).toBe(0);
    expectNoLeaks(backend);
  });

  it("fails with zoom-changed when the frame height disagrees", async () => {
    const page = createFakePage({
      metrics: metricsFor({ pageHeightCss: 600 }),
    });
    const backend = createMemoryPixelBackend();
    let commits = 0;
    let captured = 0;
    const failure = await runEngineFailure({
      backend,
      capture: recordingFrame(page, solidBlob(64, 810)),
      onCaptured: () => {
        captured += 1;
      },
      onCommit: () => {
        commits += 1;
      },
      page,
    });

    expect(failure).toBeInstanceOf(FailureError);
    expect((failure as FailureError).failure).toStrictEqual({
      actual: 810,
      expected: 800,
      kind: "zoom-changed",
    });
    expect({
      captured,
      commits,
      hidden: page.hidden(),
      targets: page.scrollTargets,
    }).toStrictEqual({
      captured: 1,
      commits: 1,
      hidden: false,
      targets: [0],
    });
    expectNoLeaks(backend);
  });
});
