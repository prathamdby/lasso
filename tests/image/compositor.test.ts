import { unzlibSync } from "fflate";
import { describe, expect, it } from "vitest";

import { FailureError } from "../../src/core/failure";
import type { PartsPlan, PngStreamPlan } from "../../src/core/output-plan";
import { Scope } from "../../src/core/scope";
import { createCompositor } from "../../src/image/compositor";
import type { EncodedPart } from "../../src/image/encode";
import type {
  DecodedFrame,
  ImageMime,
  MemoryPixelBackend,
  PixelBackend,
  RgbaFrame,
} from "../../src/platform/pixels";
import {
  createMemoryPixelBackend,
  createRgbaFrameBlob,
} from "../../src/platform/pixels";

const BYTES_PER_PIXEL = 4;
const CHANNELS = 3;
const MEBIBYTE = 1024 * 1024;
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
const WHITE = [255, 255, 255, 255];

interface PngChunk {
  readonly type: string;
  readonly data: Uint8Array;
}

interface PngHeader {
  readonly width: number;
  readonly height: number;
}

interface DecodedPng extends PngHeader {
  readonly rgb: Uint8Array;
}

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
      type,
      data: bytes.subarray(dataStart, dataStart + length),
    });
    offset = dataStart + length + CHUNK_CRC_BYTES;
  }
  return chunks;
};

const readHeader = (chunks: readonly PngChunk[]): PngHeader => {
  const [header] = chunks;
  if (header === undefined || header.type !== "IHDR") {
    throw new Error("decodePng: first chunk is not IHDR");
  }
  const view = new DataView(
    header.data.buffer,
    header.data.byteOffset,
    header.data.byteLength
  );
  return {
    width: view.getUint32(0, false),
    height: view.getUint32(4, false),
  };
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
  const header = readHeader(chunks);
  const inflated = unzlibSync(
    concatBytes(
      chunks.filter((chunk) => chunk.type === "IDAT").map((chunk) => chunk.data)
    )
  );
  const stride = header.width * CHANNELS;
  const rgb = new Uint8Array(stride * header.height);
  let offset = 0;

  for (let row = 0; row < header.height; row += 1) {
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
  return { width: header.width, height: header.height, rgb };
};

const rgbAt = (png: DecodedPng, x: number, y: number): number[] => {
  const offset = (y * png.width + x) * CHANNELS;
  return [
    png.rgb[offset] ?? 0,
    png.rgb[offset + 1] ?? 0,
    png.rgb[offset + 2] ?? 0,
  ];
};

const markerFor = (row: number): number[] => [
  row % 256,
  (row * 17) % 256,
  (row * 31) % 256,
];

const createFrame = async (
  backend: PixelBackend,
  width: number,
  markers: readonly number[]
): Promise<DecodedFrame> => {
  const data = new Uint8ClampedArray(width * markers.length * BYTES_PER_PIXEL);

  for (let row = 0; row < markers.length; row += 1) {
    const [red, green, blue] = markerFor(markers[row] ?? 0);
    for (let column = 0; column < width; column += 1) {
      const offset = (row * width + column) * BYTES_PER_PIXEL;
      data[offset] = red ?? 0;
      data[offset + 1] = green ?? 0;
      data[offset + 2] = blue ?? 0;
      data[offset + 3] = 255;
    }
  }

  return await backend.decode(
    createRgbaFrameBlob({ width, height: markers.length, data })
  );
};

const createTransparentFrame = async (
  backend: PixelBackend
): Promise<DecodedFrame> => {
  const frame: RgbaFrame = {
    width: 2,
    height: 1,
    data: new Uint8ClampedArray([255, 0, 0, 0, 0, 0, 255, 0]),
  };
  return await backend.decode(createRgbaFrameBlob(frame));
};

const createRandomFrame = async (
  backend: PixelBackend,
  width: number,
  height: number,
  seed: number
): Promise<DecodedFrame> => {
  const data = new Uint8ClampedArray(width * height * BYTES_PER_PIXEL);
  let state = seed;
  for (let offset = 0; offset < data.length; offset += BYTES_PER_PIXEL) {
    state = (state * 1_664_525 + 1_013_904_223) % 4_294_967_296;
    data[offset] = Math.floor(state / 65_536) % 256;
    state = (state * 1_664_525 + 1_013_904_223) % 4_294_967_296;
    data[offset + 1] = Math.floor(state / 65_536) % 256;
    state = (state * 1_664_525 + 1_013_904_223) % 4_294_967_296;
    data[offset + 2] = Math.floor(state / 65_536) % 256;
    data[offset + 3] = 255;
  }
  return await backend.decode(createRgbaFrameBlob({ width, height, data }));
};

interface PngPlanOverrides {
  readonly widthDev?: number;
  readonly bandRows?: number;
  readonly stripRows?: number;
  readonly maxCompressedBytes?: number;
  readonly maxDeviceRows?: number;
  readonly label?: string;
}

const pngPlan = (overrides: PngPlanOverrides = {}): PngStreamPlan => ({
  kind: "png-stream",
  mime: "image/png",
  extension: "png",
  widthDev: overrides.widthDev ?? 4,
  widthCropped: false,
  cropFromRight: false,
  bandRows: overrides.bandRows ?? 3,
  stripRows: overrides.stripRows ?? 2,
  maxCompressedBytes: overrides.maxCompressedBytes ?? 4 * MEBIBYTE,
  maxDeviceRows: overrides.maxDeviceRows ?? 4096,
  ...(overrides.label === undefined ? {} : { label: overrides.label }),
});

interface PartsPlanOverrides {
  readonly widthDev?: number;
  readonly partRows?: number;
  readonly firstPartRows?: number;
}

const jpegPlan = (overrides: PartsPlanOverrides = {}): PartsPlan => ({
  kind: "parts",
  mime: "image/jpeg",
  extension: "jpg",
  widthDev: overrides.widthDev ?? 4,
  widthCropped: false,
  cropFromRight: false,
  partRows: overrides.partRows ?? 4,
  firstPartRows: overrides.firstPartRows ?? 4,
});

const requirePart = (
  parts: readonly EncodedPart[],
  index: number
): EncodedPart => {
  const part = parts.at(index);
  if (part === undefined) {
    throw new RangeError(`expected an encoded part at index ${index}`);
  }
  return part;
};

const readPartRows = async (
  backend: PixelBackend,
  part: EncodedPart
): Promise<Uint8ClampedArray> => {
  const frame = await backend.decode(part.blob);
  const surface = backend.createSurface(part.width, part.height);
  surface.draw(
    frame,
    { sx: 0, sy: 0, sw: part.width, sh: part.height },
    { dx: 0, dy: 0, dw: part.width, dh: part.height }
  );
  const rows = surface.readRows(0, part.height);
  frame.close();
  surface.release();
  return rows;
};

const rgbaAt = (
  rows: Uint8ClampedArray,
  width: number,
  x: number,
  y: number
): number[] => {
  const offset = (y * width + x) * BYTES_PER_PIXEL;
  return [
    rows[offset] ?? 0,
    rows[offset + 1] ?? 0,
    rows[offset + 2] ?? 0,
    rows[offset + 3] ?? 0,
  ];
};

const captureFailure = async (promise: Promise<unknown>): Promise<unknown> => {
  try {
    await promise;
    return null;
  } catch (error) {
    return error;
  }
};

const createScriptedBackend = (
  mimes: readonly ImageMime[]
): { readonly backend: PixelBackend; readonly inner: MemoryPixelBackend } => {
  const inner = createMemoryPixelBackend();
  let encodeCall = 0;

  const backend: PixelBackend = {
    decode: inner.decode,
    createSurface: (width, height) => {
      const surface = inner.createSurface(width, height);
      const encode = (): Promise<Blob> => {
        const index = Math.min(encodeCall, mimes.length - 1);
        const mime = mimes[index] ?? "image/png";
        encodeCall += 1;
        return surface.encode(mime);
      };
      return {
        get width(): number {
          return surface.width;
        },
        get height(): number {
          return surface.height;
        },
        draw: surface.draw,
        fill: surface.fill,
        readRows: surface.readRows,
        encode,
        release: surface.release,
      };
    },
  };

  return { backend, inner };
};

const expectCleanStats = (backend: MemoryPixelBackend): void => {
  expect(backend.stats).toMatchObject({
    activeBitmaps: 0,
    activeSurfaces: 0,
  });
  expect(backend.stats.openBitmaps).toBe(backend.stats.closedBitmaps);
};

describe("compositor PNG stream [I19]", () => {
  it("[I19] writes multiple bands and a partial final band in exact row order", async () => {
    const backend = createMemoryPixelBackend();
    const scope = new Scope();
    const compositor = createCompositor(pngPlan(), backend, scope);

    await compositor.write(await createFrame(backend, 4, [0, 1]), {
      destStart: 0,
      destEnd: 2,
      srcStart: 0,
      srcEnd: 2,
    });
    await compositor.write(await createFrame(backend, 4, [2, 3]), {
      destStart: 2,
      destEnd: 4,
      srcStart: 0,
      srcEnd: 2,
    });
    await compositor.write(await createFrame(backend, 4, [4, 5, 6]), {
      destStart: 4,
      destEnd: 7,
      srcStart: 0,
      srcEnd: 3,
    });

    const output = await compositor.finish();
    const png = await decodePng(requirePart(output.parts, 0).blob);
    const rows = [0, 1, 2, 3, 4, 5, 6];

    expect({
      rows: compositor.rowsWritten(),
      full: compositor.full(),
      pngWidth: png.width,
      pngHeight: png.height,
      mime: output.mime,
      width: output.width,
      height: output.height,
    }).toStrictEqual({
      rows: 7,
      full: false,
      pngWidth: 4,
      pngHeight: 7,
      mime: "image/png",
      width: 4,
      height: 7,
    });
    expect(
      rows.map((row) => [rgbAt(png, 0, row), rgbAt(png, 3, row)])
    ).toStrictEqual(rows.map((row) => [markerFor(row), markerFor(row)]));
    expectCleanStats(backend);

    await scope.close();
  });

  it("splits one frame taller than a band across bands", async () => {
    const backend = createMemoryPixelBackend();
    const scope = new Scope();
    const compositor = createCompositor(
      pngPlan({ bandRows: 3, stripRows: 2 }),
      backend,
      scope
    );

    await compositor.write(
      await createFrame(backend, 4, [0, 1, 2, 3, 4, 5, 6]),
      { destStart: 0, destEnd: 7, srcStart: 0, srcEnd: 7 }
    );

    const output = await compositor.finish();
    const png = await decodePng(requirePart(output.parts, 0).blob);
    const rows = [0, 1, 2, 3, 4, 5, 6];

    expect(png.height).toBe(7);
    expect(rows.map((row) => rgbAt(png, 2, row))).toStrictEqual(
      rows.map((row) => markerFor(row))
    );
    expectCleanStats(backend);

    await scope.close();
  });

  it("reports full() and truncation at the compressed-byte cap", async () => {
    const backend = createMemoryPixelBackend();
    const scope = new Scope();
    const width = 64;
    const bandRows = 128;
    const compositor = createCompositor(
      pngPlan({
        widthDev: width,
        bandRows,
        stripRows: 64,
        maxCompressedBytes: bandRows * width * 3 + 1,
        maxDeviceRows: 1024,
      }),
      backend,
      scope
    );

    await compositor.write(
      await createRandomFrame(backend, width, 256, 12_345),
      {
        destStart: 0,
        destEnd: 256,
        srcStart: 0,
        srcEnd: 256,
      }
    );

    const output = await compositor.finish();
    const png = await decodePng(requirePart(output.parts, 0).blob);

    expect({
      full: compositor.full(),
      rows: compositor.rowsWritten(),
    }).toStrictEqual({ full: true, rows: bandRows });
    expect({
      height: png.height,
      truncated: output.truncated,
      reason: output.truncationReason,
    }).toStrictEqual({
      height: bandRows,
      truncated: true,
      reason: "compressed-cap",
    });
    expectCleanStats(backend);

    await scope.close();
  });

  it("rejects out-of-order spans and still closes the frame", async () => {
    const backend = createMemoryPixelBackend();
    const scope = new Scope();
    const compositor = createCompositor(pngPlan(), backend, scope);
    const frame = await createFrame(backend, 4, [0, 1]);

    await expect(
      compositor.write(frame, {
        destStart: 2,
        destEnd: 4,
        srcStart: 0,
        srcEnd: 2,
      })
    ).rejects.toThrow(/in order/u);

    expect(backend.stats).toMatchObject({
      activeBitmaps: 0,
      closedBitmaps: 1,
    });
    await scope.close();
    expect(backend.stats.activeSurfaces).toBe(0);
  });

  it("releases the band surface when the scope aborts mid-run", async () => {
    const backend = createMemoryPixelBackend();
    const scope = new Scope();
    const compositor = createCompositor(pngPlan(), backend, scope);

    await compositor.write(await createFrame(backend, 4, [0, 1]), {
      destStart: 0,
      destEnd: 2,
      srcStart: 0,
      srcEnd: 2,
    });

    expect(backend.stats.activeSurfaces).toBe(1);
    await scope.close();
    expect(backend.stats.activeSurfaces).toBe(0);
  });

  it("yields once per strip while flushing a band", async () => {
    const backend = createMemoryPixelBackend();
    const scope = new Scope();
    let progress = 0;
    const compositor = createCompositor(
      pngPlan({ bandRows: 3, stripRows: 2 }),
      backend,
      scope,
      {
        onProgress: () => {
          progress += 1;
        },
      }
    );

    await compositor.write(await createFrame(backend, 4, [0, 1, 2]), {
      destStart: 0,
      destEnd: 3,
      srcStart: 0,
      srcEnd: 3,
    });

    expect(progress).toBe(2);
    const output = await compositor.finish();
    expect(output.height).toBe(3);
    expect(backend.stats.activeSurfaces).toBe(0);

    await scope.close();
  });
});

describe("compositor parts", () => {
  it("encodes three parts and trims the final part to its exact height", async () => {
    const backend = createMemoryPixelBackend();
    const scope = new Scope();
    const compositor = createCompositor(jpegPlan(), backend, scope);

    await compositor.write(await createFrame(backend, 4, [0, 1, 2, 3]), {
      destStart: 0,
      destEnd: 4,
      srcStart: 0,
      srcEnd: 4,
    });
    await compositor.write(await createFrame(backend, 4, [4, 5, 6, 7]), {
      destStart: 4,
      destEnd: 8,
      srcStart: 0,
      srcEnd: 4,
    });
    await compositor.write(await createFrame(backend, 4, [8, 9]), {
      destStart: 8,
      destEnd: 10,
      srcStart: 0,
      srcEnd: 2,
    });

    const output = await compositor.finish();
    const firstRows = await readPartRows(backend, requirePart(output.parts, 0));
    const secondRows = await readPartRows(
      backend,
      requirePart(output.parts, 1)
    );
    const lastRows = await readPartRows(backend, requirePart(output.parts, 2));

    expect({
      rows: compositor.rowsWritten(),
      full: compositor.full(),
      mime: output.mime,
      height: output.height,
      parts: output.parts.map((part) => [part.height, part.mime]),
    }).toStrictEqual({
      rows: 10,
      full: false,
      mime: "image/jpeg",
      height: 10,
      parts: [
        [4, "image/jpeg"],
        [4, "image/jpeg"],
        [2, "image/jpeg"],
      ],
    });
    expect([
      rgbaAt(firstRows, 4, 0, 0).slice(0, 3),
      rgbaAt(secondRows, 4, 0, 0).slice(0, 3),
      rgbaAt(lastRows, 4, 0, 0).slice(0, 3),
      rgbaAt(lastRows, 4, 0, 1).slice(0, 3),
    ]).toStrictEqual([markerFor(0), markerFor(4), markerFor(8), markerFor(9)]);
    expectCleanStats(backend);

    await scope.close();
  });

  it("[I2] paints the white backdrop under transparent pixels in a trimmed JPEG part", async () => {
    const backend = createMemoryPixelBackend();
    const scope = new Scope();
    const compositor = createCompositor(
      jpegPlan({ widthDev: 2 }),
      backend,
      scope
    );

    await compositor.write(await createTransparentFrame(backend), {
      destStart: 0,
      destEnd: 1,
      srcStart: 0,
      srcEnd: 1,
    });

    const output = await compositor.finish();
    const rows = await readPartRows(backend, requirePart(output.parts, 0));

    expect({
      parts: output.parts.map((part) => [part.width, part.height]),
      left: rgbaAt(rows, 2, 0, 0),
      right: rgbaAt(rows, 2, 1, 0),
    }).toStrictEqual({
      parts: [[2, 1]],
      left: WHITE,
      right: WHITE,
    });
    expect(backend.stats.activeSurfaces).toBe(0);

    await scope.close();
  });

  it("[I20] relabels after part one's PNG fallback and keeps later parts PNG", async () => {
    const backend = createMemoryPixelBackend({
      supportedEncoders: ["image/png"],
    });
    const scope = new Scope();
    const compositor = createCompositor(
      jpegPlan({ partRows: 2, firstPartRows: 2 }),
      backend,
      scope
    );

    await compositor.write(await createFrame(backend, 4, [0, 1, 2, 3]), {
      destStart: 0,
      destEnd: 4,
      srcStart: 0,
      srcEnd: 4,
    });

    const output = await compositor.finish();

    expect({
      mime: output.mime,
      relabeledFrom: output.relabeledFrom,
      notice: output.fallbackNotice !== undefined,
      parts: output.parts.length,
    }).toStrictEqual({
      mime: "image/png",
      relabeledFrom: "image/jpeg",
      notice: true,
      parts: 2,
    });
    expect(
      output.parts.map((part) => [part.mime, part.blob.type])
    ).toStrictEqual([
      ["image/png", "image/png"],
      ["image/png", "image/png"],
    ]);
    expect(backend.stats.activeSurfaces).toBe(0);

    await scope.close();
  });

  it("encodes WebP parts and trims the final part", async () => {
    const backend = createMemoryPixelBackend();
    const scope = new Scope();
    const plan: PartsPlan = {
      ...jpegPlan({ partRows: 2, firstPartRows: 2 }),
      mime: "image/webp",
      extension: "webp",
    };
    const compositor = createCompositor(plan, backend, scope);

    await compositor.write(await createFrame(backend, 4, [0, 1, 2]), {
      destStart: 0,
      destEnd: 3,
      srcStart: 0,
      srcEnd: 3,
    });

    const output = await compositor.finish();

    expect({
      mime: output.mime,
      height: output.height,
      parts: output.parts.map((part) => [part.height, part.mime]),
    }).toStrictEqual({
      mime: "image/webp",
      height: 3,
      parts: [
        [2, "image/webp"],
        [1, "image/webp"],
      ],
    });
    expect(backend.stats.activeSurfaces).toBe(0);

    await scope.close();
  });

  it("[I20] fails with encode-mismatch when part two differs from part one", async () => {
    const { backend, inner } = createScriptedBackend([
      "image/jpeg",
      "image/png",
    ]);
    const scope = new Scope();
    const compositor = createCompositor(
      jpegPlan({ partRows: 2, firstPartRows: 2 }),
      backend,
      scope
    );

    const failure = await captureFailure(
      compositor.write(await createFrame(backend, 4, [0, 1, 2, 3]), {
        destStart: 0,
        destEnd: 4,
        srcStart: 0,
        srcEnd: 4,
      })
    );

    expect(failure).toBeInstanceOf(FailureError);
    expect(failure).toMatchObject({
      failure: {
        kind: "encode-mismatch",
        expected: "image/jpeg",
        actual: "image/png",
      },
    });
    expect(inner.stats).toMatchObject({
      activeBitmaps: 0,
      activeSurfaces: 0,
    });

    await scope.close();
  });

  it("releases each finished part surface and everything still open on abort", async () => {
    const backend = createMemoryPixelBackend();
    const scope = new Scope();
    const compositor = createCompositor(
      jpegPlan({ partRows: 2, firstPartRows: 2 }),
      backend,
      scope
    );

    await compositor.write(await createFrame(backend, 4, [0, 1, 2]), {
      destStart: 0,
      destEnd: 3,
      srcStart: 0,
      srcEnd: 3,
    });

    expect({
      releasedOne: backend.stats.releasedSurfaces >= 1,
      active: backend.stats.activeSurfaces,
    }).toStrictEqual({ releasedOne: true, active: 1 });

    await scope.close();
    expect({
      active: backend.stats.activeSurfaces,
      bitmaps: backend.stats.activeBitmaps,
    }).toStrictEqual({ active: 0, bitmaps: 0 });
  });
});
