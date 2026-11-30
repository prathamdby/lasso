import { unzlibSync } from "fflate";
import { describe, expect, it } from "vitest";

import { stitchEngine } from "../../src/capture/engines/stitch";
import type {
  EngineContext,
  EnginePageMetrics,
  EnginePageSession,
  EngineProgress,
} from "../../src/capture/engines/types";
import { MAX_CANVAS_AREA, MAX_CANVAS_DIM } from "../../src/core/geometry";
import { Scope } from "../../src/core/scope";
import type { EncodedOutput } from "../../src/image/encode";
import type { Capabilities } from "../../src/platform/capabilities";
import type {
  MemoryPixelBackend,
  MemoryPixelStats,
} from "../../src/platform/pixels";
import {
  createMemoryPixelBackend,
  createRgbaFrameBlob,
} from "../../src/platform/pixels";
import { asCaptureId } from "../../src/protocol/envelope";
import type { CaptureJob } from "../../src/protocol/ops";

const PAGE_HEIGHT_CSS = 40_000;
const PAGE_WIDTH_CSS = 64;
const VIEWPORT_HEIGHT_CSS = 800;
const HUD_BAND_CSS = 52;
const LAST_ROW_CSS = PAGE_HEIGHT_CSS - 1;

const CAPTURE_ID = asCaptureId("capture-fullpage-40k");
const TAB_ID = 21;
const WINDOW_ID = 9;
const JOB: CaptureJob = { action: "save", mode: "fullpage" };

const CHANNELS = 3;
const BYTES_PER_PIXEL = 4;
const RED_PERIOD = 256;
const GREEN_PERIOD = 256;
const MARKER_BLUE = 0x5a;
const MAGENTA: readonly [number, number, number] = [255, 0, 255];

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

const markerFor = (cssRow: number): readonly [number, number, number] => [
  cssRow % RED_PERIOD,
  Math.floor(cssRow / RED_PERIOD) % GREEN_PERIOD,
  MARKER_BLUE,
];

const metricsAt = (dpr: number): EnginePageMetrics => ({
  contentOffsetXCss: 0,
  dpr,
  pageHeightCss: PAGE_HEIGHT_CSS,
  pageWidthCss: PAGE_WIDTH_CSS,
  rtl: false,
  scrollbarWidthCss: 0,
  scrollX: 0,
  scrollY: 0,
  viewportHeightCss: VIEWPORT_HEIGHT_CSS,
  viewportWidthCss: PAGE_WIDTH_CSS,
});

interface FakeDocumentOptions {
  readonly dpr: number;
  readonly hudBandDev: number;
}

interface FakeDocument {
  readonly session: EnginePageSession;
  readonly actualY: () => number;
  readonly hidden: () => boolean;
  readonly grabs: () => number;
  readonly visibleGrabs: () => number;
  readonly frameForGrab: () => Blob;
}

const createFakeDocument = (options: FakeDocumentOptions): FakeDocument => {
  const { dpr, hudBandDev } = options;
  const width = PAGE_WIDTH_CSS * dpr;
  const height = VIEWPORT_HEIGHT_CSS * dpr;
  let actualY = 0;
  let hidden = false;
  let grabs = 0;
  let visibleGrabs = 0;

  const frameForGrab = (): Blob => {
    grabs += 1;
    if (!hidden) {
      visibleGrabs += 1;
    }
    const data = new Uint8ClampedArray(width * height * BYTES_PER_PIXEL);
    const bandStart = height - hudBandDev;
    for (let deviceRow = 0; deviceRow < height; deviceRow += 1) {
      const cssRow = Math.floor((actualY * dpr + deviceRow) / dpr);
      const [red, green, blue] =
        hidden || deviceRow < bandStart ? markerFor(cssRow) : MAGENTA;
      const rowStart = deviceRow * width * BYTES_PER_PIXEL;
      for (let column = 0; column < width; column += 1) {
        const offset = rowStart + column * BYTES_PER_PIXEL;
        data[offset] = red;
        data[offset + 1] = green;
        data[offset + 2] = blue;
        data[offset + 3] = 255;
      }
    }
    return createRgbaFrameBlob({ data, height, width });
  };

  const session: EnginePageSession = {
    beginCapture: () => Promise.resolve({ started: true }),
    endCapture: () => {
      hidden = false;
      return Promise.resolve({ ended: true });
    },
    hideForGrab: () => {
      hidden = true;
      return Promise.resolve({ hidden: true, hudBandDev });
    },
    measurePage: () => Promise.resolve(metricsAt(dpr)),
    prepareFullPage: () =>
      Promise.resolve({
        hudBandDev,
        metrics: metricsAt(dpr),
      }),
    scrollAndPin: (_captureId, targetY) => {
      actualY = Math.min(
        Math.max(0, targetY),
        Math.max(0, PAGE_HEIGHT_CSS - VIEWPORT_HEIGHT_CSS)
      );
      return Promise.resolve({
        actualY,
        hudBandDev,
        pageHeightCss: PAGE_HEIGHT_CSS,
        viewportHeightCss: VIEWPORT_HEIGHT_CSS,
      });
    },
    showAfterGrab: () => {
      hidden = false;
      return Promise.resolve({ shown: true });
    },
  };

  return {
    actualY: () => actualY,
    frameForGrab,
    grabs: () => grabs,
    hidden: () => hidden,
    session,
    visibleGrabs: () => visibleGrabs,
  };
};

interface RunResult {
  readonly output: EncodedOutput;
  readonly png: DecodedPng;
  readonly grabs: number;
  readonly visibleGrabs: number;
  readonly progressObserved: boolean;
  readonly stats: MemoryPixelStats;
}

const runAtDpr = async (dpr: number): Promise<RunResult> => {
  const hudBandDev = Math.ceil(HUD_BAND_CSS * dpr);
  const document = createFakeDocument({ dpr, hudBandDev });
  const backend: MemoryPixelBackend = createMemoryPixelBackend();
  const scope = new Scope();
  const progressPhases: EngineProgress["phase"][] = [];
  const context: EngineContext = {
    action: "save",
    capabilities: CAPABILITIES,
    captureDocumentRect: () => {
      throw new Error("stitch does not capture document rects");
    },
    captureId: CAPTURE_ID,
    captureViewport: (_tabId, _windowId, signal) => {
      signal.throwIfAborted();
      return Promise.resolve(document.frameForGrab());
    },
    format: "png",
    onProgress: (progress) => {
      progressPhases.push(progress.phase);
    },
    page: document.session,
    pixels: backend,
    scope,
    signal: scope.signal,
    tabId: TAB_ID,
    windowId: WINDOW_ID,
  };

  let output: EncodedOutput;
  let png: DecodedPng;
  let grabs = 0;
  let visibleGrabs = 0;
  try {
    output = await stitchEngine.run(JOB, context);
    const [part] = output.parts;
    if (part === undefined) {
      throw new RangeError("expected one encoded part");
    }
    png = await decodePng(part.blob);
    grabs = document.grabs();
    visibleGrabs = document.visibleGrabs();
  } finally {
    await scope.close();
  }
  return {
    grabs,
    output,
    png,
    progressObserved:
      progressPhases.includes("stitching") &&
      progressPhases.includes("encoding"),
    stats: backend.stats,
    visibleGrabs,
  };
};

interface MarkerMismatch {
  readonly deviceRow: number;
  readonly expected: readonly [number, number, number];
  readonly actual: readonly [number, number, number];
}

const scanMarkers = (
  png: DecodedPng,
  dpr: number
): {
  readonly mismatches: readonly MarkerMismatch[];
  readonly last: readonly [number, number, number];
} => {
  const mismatches: MarkerMismatch[] = [];
  for (let deviceRow = 0; deviceRow < png.height; deviceRow += 1) {
    const cssRow = Math.floor(deviceRow / dpr);
    const expected = markerFor(cssRow);
    for (const column of [0, png.width - 1]) {
      const actual = rgbAt(png, column, deviceRow);
      if (
        actual[0] !== expected[0] ||
        actual[1] !== expected[1] ||
        actual[2] !== expected[2]
      ) {
        mismatches.push({ actual, deviceRow, expected });
      }
    }
  }
  return {
    last: rgbAt(png, 0, png.height - 1),
    mismatches,
  };
};

const countMagenta = (png: DecodedPng): number => {
  let count = 0;
  for (let offset = 0; offset < png.rgb.length; offset += CHANNELS) {
    if (
      png.rgb[offset] === MAGENTA[0] &&
      png.rgb[offset + 1] === MAGENTA[1] &&
      png.rgb[offset + 2] === MAGENTA[2]
    ) {
      count += 1;
    }
  }
  return count;
};

const expectAcceptance = (result: RunResult, dpr: number): void => {
  const { grabs, output, png, progressObserved, stats, visibleGrabs } = result;
  const { last, mismatches } = scanMarkers(png, dpr);

  expect({
    grabsPositive: grabs > 0,
    height: png.height,
    last,
    lastCssRow: Math.floor((png.height - 1) / dpr),
    magentaPixels: countMagenta(png),
    mismatches,
    outputHeight: output.height,
    outputWidth: output.width,
    progressObserved,
    truncated: output.truncated,
    visibleGrabsPositive: visibleGrabs > 0,
    width: png.width,
  }).toStrictEqual({
    grabsPositive: true,
    height: PAGE_HEIGHT_CSS * dpr,
    last: markerFor(LAST_ROW_CSS),
    lastCssRow: LAST_ROW_CSS,
    magentaPixels: 0,
    mismatches: [],
    outputHeight: PAGE_HEIGHT_CSS * dpr,
    outputWidth: PAGE_WIDTH_CSS * dpr,
    progressObserved: true,
    truncated: undefined,
    visibleGrabsPositive: true,
    width: PAGE_WIDTH_CSS * dpr,
  });
  expect(stats.activeBitmaps).toBe(0);
  expect(stats.activeSurfaces).toBe(0);
  expect(stats.openBitmaps).toBe(stats.closedBitmaps);
};

describe("40,000 px full page", () => {
  it("[I17][I18][I19] paints every device row exactly once at DPR 1", async () => {
    const result = await runAtDpr(1);
    expect(result.png.height).toBe(PAGE_HEIGHT_CSS);
    expectAcceptance(result, 1);
  }, 180_000);

  it("[I17][I18][I19] paints every device row exactly once at DPR 2", async () => {
    const result = await runAtDpr(2);
    expect(result.png.height).toBe(PAGE_HEIGHT_CSS * 2);
    expectAcceptance(result, 2);
  }, 180_000);
});
