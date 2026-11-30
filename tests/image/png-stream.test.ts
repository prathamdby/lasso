import { unzlibSync } from "fflate";
import { describe, expect, it } from "vitest";

import {
  crc32,
  crc32Finish,
  crc32Init,
  crc32Update,
} from "../../src/image/png/crc32";
import { createPngStream } from "../../src/image/png/png-stream";

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();
const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
const PNG_SIGNATURE_LENGTH = 8;
const CHANNELS = 3;
const BYTES_PER_PIXEL = 4;
const CHUNK_LENGTH_BYTES = 4;
const CHUNK_TYPE_BYTES = 4;
const CHUNK_CRC_BYTES = 4;
const CHUNK_OVERHEAD_BYTES = 12;
const FILTER_NONE = 0;
const FILTER_SUB = 1;
const FILTER_UP = 2;
const FILTER_AVERAGE = 3;
const FILTER_PAETH = 4;
const RANDOM_MODULUS = 2_147_483_647;
const RANDOM_MULTIPLIER = 48_271;
const RANDOM_SCALE = 65_536;
const BYTE_RANGE = 256;

interface ParsedChunk {
  readonly type: string;
  readonly data: Uint8Array;
  readonly crc: number;
}

interface PngHeader {
  readonly width: number;
  readonly height: number;
}

interface DecodedPng extends PngHeader {
  readonly rgb: Uint8Array;
  readonly filters: readonly number[];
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

const blobBytes = async (blob: Blob): Promise<Uint8Array> => {
  const buffer = await blob.arrayBuffer();
  return new Uint8Array(buffer);
};

const parseChunks = (bytes: Uint8Array): ParsedChunk[] => {
  const chunks: ParsedChunk[] = [];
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
    const crcView = new DataView(
      bytes.buffer,
      bytes.byteOffset + dataStart + length,
      CHUNK_CRC_BYTES
    );
    chunks.push({
      type,
      data: bytes.subarray(dataStart, dataStart + length),
      crc: crcView.getUint32(0, false),
    });
    offset = dataStart + length + CHUNK_CRC_BYTES;
  }
  expect(offset).toBe(bytes.length);
  return chunks;
};

const chunksOfType = (
  chunks: readonly ParsedChunk[],
  type: string
): ParsedChunk[] => chunks.filter((chunk) => chunk.type === type);

const expectValidChunkCrcs = (chunks: readonly ParsedChunk[]): void => {
  for (const chunk of chunks) {
    const typeCrc = crc32(TEXT_ENCODER.encode(chunk.type));
    expect(chunk.crc).toBe(crc32(chunk.data, typeCrc));
  }
};

const expectPngSignature = (bytes: Uint8Array): void => {
  const signature = bytes.subarray(0, PNG_SIGNATURE_LENGTH);
  expect([...signature]).toStrictEqual([...PNG_SIGNATURE]);
};

const readHeader = (chunks: readonly ParsedChunk[]): PngHeader => {
  const [chunk] = chunks;
  if (chunk === undefined || chunk.type !== "IHDR") {
    throw new Error("readHeader: first chunk is not IHDR");
  }
  const view = new DataView(
    chunk.data.buffer,
    chunk.data.byteOffset,
    chunk.data.byteLength
  );
  const width = view.getUint32(0, false);
  const height = view.getUint32(4, false);
  expect(view.getUint8(8)).toBe(8);
  expect(view.getUint8(9)).toBe(2);
  expect(view.getUint8(10)).toBe(0);
  expect(view.getUint8(11)).toBe(0);
  expect(view.getUint8(12)).toBe(0);
  return { width, height };
};

const unfilterPredictor = (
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

const decodePng = (bytes: Uint8Array): DecodedPng => {
  const chunks = parseChunks(bytes);
  const { width, height } = readHeader(chunks);
  const idat = chunksOfType(chunks, "IDAT");
  expect(idat.length).toBeGreaterThan(0);
  const inflated = unzlibSync(concatBytes(idat.map((chunk) => chunk.data)));
  const stride = width * CHANNELS;
  const rgb = new Uint8Array(stride * height);
  const filters: number[] = [];
  let offset = 0;
  for (let row = 0; row < height; row += 1) {
    const filter = inflated[offset] ?? 0;
    filters.push(filter);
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
      rgb[rowStart + column] =
        filtered + unfilterPredictor(filter, left, up, upLeft);
    }
  }
  expect(offset).toBe(inflated.length);
  return { width, height, rgb, filters };
};

const makeRandomRgba = (
  width: number,
  height: number,
  seed: number
): Uint8ClampedArray => {
  const rgba = new Uint8ClampedArray(width * height * BYTES_PER_PIXEL);
  let state = seed;
  for (let index = 0; index < rgba.length; index += 1) {
    state = (state * RANDOM_MULTIPLIER) % RANDOM_MODULUS;
    rgba[index] = Math.floor(state / RANDOM_SCALE) % BYTE_RANGE;
  }
  return rgba;
};

const makePatternRgba = (width: number, height: number): Uint8ClampedArray => {
  const rgba = new Uint8ClampedArray(width * height * BYTES_PER_PIXEL);
  for (let row = 0; row < height; row += 1) {
    for (let column = 0; column < width; column += 1) {
      const target = (row * width + column) * BYTES_PER_PIXEL;
      rgba[target] = (column * 7 + row * 13) % BYTE_RANGE;
      rgba[target + 1] = 255 - ((column * 11) % BYTE_RANGE);
      rgba[target + 2] = row % 2 === 0 ? 200 : 40;
      rgba[target + 3] = 255;
    }
  }
  return rgba;
};

const expectedRgb = (
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number
): Uint8Array => {
  const rgb = new Uint8Array(width * height * CHANNELS);
  const pixels = width * height;
  for (let pixel = 0; pixel < pixels; pixel += 1) {
    const source = pixel * BYTES_PER_PIXEL;
    const target = pixel * CHANNELS;
    rgb[target] = rgba[source] ?? 0;
    rgb[target + 1] = rgba[source + 1] ?? 0;
    rgb[target + 2] = rgba[source + 2] ?? 0;
  }
  return rgb;
};

const sumBands = (bands: readonly number[]): number => {
  let total = 0;
  for (const rows of bands) {
    total += rows;
  }
  return total;
};

const writeBands = (
  stream: ReturnType<typeof createPngStream>,
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  bands: readonly number[]
): void => {
  let row = 0;
  for (const rows of bands) {
    const start = row * width * BYTES_PER_PIXEL;
    const end = start + rows * width * BYTES_PER_PIXEL;
    stream.writeRows(rgba.subarray(start, end), rows);
    row += rows;
  }
};

const expectRoundTrip = async (
  width: number,
  bands: readonly number[],
  seed: number
): Promise<DecodedPng> => {
  const height = sumBands(bands);
  const rgba = makeRandomRgba(width, height, seed);
  const stream = createPngStream({ width });
  writeBands(stream, rgba, width, bands);
  expect(stream.rowsWritten()).toBe(height);
  const bytes = await blobBytes(stream.finish());
  const decoded = decodePng(bytes);
  expect(decoded.width).toBe(width);
  expect(decoded.height).toBe(height);
  expect(decoded.rgb).toStrictEqual(expectedRgb(rgba, width, height));
  return decoded;
};

describe("[I19] PNG stream", () => {
  it("[I19] computes the CRC-32 of IEND", () => {
    expect(crc32(TEXT_ENCODER.encode("IEND"))).toBe(0xae_42_60_82);
  });

  it("[I19] computes the CRC-32 of 123456789", () => {
    expect(crc32(TEXT_ENCODER.encode("123456789"))).toBe(0xcb_f4_39_26);
  });

  it("[I19] seeds a CRC from a finished CRC", () => {
    expect(crc32(new Uint8Array(0))).toBe(0);
    const head = TEXT_ENCODER.encode("1234");
    const tail = TEXT_ENCODER.encode("56789");
    expect(crc32(tail, crc32(head))).toBe(0xcb_f4_39_26);
    const state = crc32Init();
    crc32Update(state, head);
    crc32Update(state, tail);
    expect(crc32Finish(state)).toBe(0xcb_f4_39_26);
  });

  it("[I19] starts with the PNG signature and image/png type", async () => {
    const stream = createPngStream({ width: 1 });
    stream.writeRows(new Uint8Array([1, 2, 3, 255]), 1);
    const blob = stream.finish();
    expect(blob.type).toBe("image/png");
    expectPngSignature(await blobBytes(blob));
    expect(stream.finish()).toBe(blob);
  });

  it("[I19] writes IHDR at finish with the summed rows of three bands", async () => {
    const width = 5;
    const bands = [2, 7, 4];
    const rgba = makePatternRgba(width, sumBands(bands));
    const stream = createPngStream({ width });
    writeBands(stream, rgba, width, bands);
    expect(stream.rowsWritten()).toBe(13);
    const bytes = await blobBytes(stream.finish());
    const chunks = parseChunks(bytes);
    const { width: headerWidth, height } = readHeader(chunks);
    expect(headerWidth).toBe(width);
    expect(height).toBe(13);
    expect(chunks.at(-1)?.type).toBe("IEND");
    const idat = chunksOfType(chunks, "IDAT");
    expect(stream.compressedBytes()).toBe(
      totalLength(idat.map((chunk) => chunk.data))
    );
  });

  it("[I19] writes valid CRCs on every chunk and multiple IDATs", async () => {
    const width = 64;
    const bands = [1, 37, 100, 462];
    const rgba = makeRandomRgba(width, sumBands(bands), 4242);
    const stream = createPngStream({ width, level: 6 });
    writeBands(stream, rgba, width, bands);
    const bytes = await blobBytes(stream.finish());
    const chunks = parseChunks(bytes);
    expect(chunks.length).toBeGreaterThan(3);
    expect(
      chunks.slice(1, -1).every((chunk) => chunk.type === "IDAT")
    ).toBeTruthy();
    expect(chunksOfType(chunks, "IDAT").length).toBeGreaterThan(1);
    expectValidChunkCrcs(chunks);
  });

  it("[I19] round-trips a 1x1 image", async () => {
    const decoded = await expectRoundTrip(1, [1], 11);
    expect(decoded.filters).toHaveLength(1);
  });

  it("[I19] round-trips a 3x3 image", async () => {
    const decoded = await expectRoundTrip(3, [3], 3003);
    expect(decoded.height).toBe(3);
  });

  it("[I19] round-trips a 7x5 image split across two bands", async () => {
    const decoded = await expectRoundTrip(7, [1, 4], 7005);
    expect(decoded.width).toBe(7);
  });

  it("[I19] round-trips a structured image that needs several filters", async () => {
    const width = 9;
    const height = 32;
    const rgba = makePatternRgba(width, height);
    const stream = createPngStream({ width });
    writeBands(stream, rgba, width, [5, 27]);
    const decoded = decodePng(await blobBytes(stream.finish()));
    expect(decoded.rgb).toStrictEqual(expectedRgb(rgba, width, height));
    expect(new Set(decoded.filters).size).toBeGreaterThan(1);
    for (const filter of decoded.filters) {
      expect(filter).toBeGreaterThanOrEqual(FILTER_NONE);
      expect(filter).toBeLessThanOrEqual(FILTER_PAETH);
    }
  });

  it("[I19] round-trips 5,000 rows across six bands", async () => {
    const bands = [1, 7, 41, 500, 951, 3500];
    const decoded = await expectRoundTrip(13, bands, 90_210);
    expect(decoded.height).toBe(5000);
  });

  it("[I19] rejects rows after finish", async () => {
    const stream = createPngStream({ width: 2 });
    stream.writeRows(new Uint8Array(8), 1);
    await blobBytes(stream.finish());
    expect(() => stream.writeRows(new Uint8Array(8), 1)).toThrow(
      "cannot write rows after finish()"
    );
  });
});
