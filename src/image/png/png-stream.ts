import { Zlib } from "fflate";

import { crc32Finish, crc32Init, crc32Update } from "./crc32";

/*
 * Streaming PNG writer for 8-bit RGB (color type 2). Rows arrive in bands of
 * unknown total height, so only the scanlines are deflated as they come and the
 * IHDR is built in `finish()` from the final row count.
 */

const PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const IDAT_TYPE = new TextEncoder().encode("IDAT");
const IHDR_TYPE = new TextEncoder().encode("IHDR");
const IEND_TYPE = new TextEncoder().encode("IEND");
const EMPTY_BYTES = new Uint8Array(0);
const CHANNELS = 3;
const BYTES_PER_PIXEL = 4;
const ROW_FILTERS = 5;

export type PngLevel = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;

export interface PngStreamOptions {
  readonly width: number;
  readonly level?: PngLevel;
}

export interface PngStream {
  readonly writeRows: (
    rgba: Uint8ClampedArray | Uint8Array,
    rows: number
  ) => void;
  readonly rowsWritten: () => number;
  readonly compressedBytes: () => number;
  readonly finish: () => Blob;
}

const chunkCrc32 = (type: Uint8Array, data: Uint8Array): number => {
  const state = crc32Init();
  crc32Update(state, type);
  crc32Update(state, data);
  return crc32Finish(state);
};

const buildChunk = (
  type: Uint8Array,
  data: Uint8Array
): Uint8Array<ArrayBuffer> => {
  const chunk = new Uint8Array(data.length + 12);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, data.length);
  chunk.set(type, 4);
  chunk.set(data, 8);
  view.setUint32(data.length + 8, chunkCrc32(type, data));
  return chunk;
};

/** Keeps IDAT data out of a copy so multi-megabyte deflate chunks stay cheap. */
const createIdatBlob = (data: Uint8Array<ArrayBuffer>): Blob => {
  const frame = new Uint8Array(12);
  const view = new DataView(frame.buffer);
  view.setUint32(0, data.length);
  frame.set(IDAT_TYPE, 4);
  view.setUint32(8, chunkCrc32(IDAT_TYPE, data));
  return new Blob([frame.subarray(0, 8), data, frame.subarray(8)]);
};

const createIhdrChunk = (
  width: number,
  height: number
): Uint8Array<ArrayBuffer> => {
  const chunk = new Uint8Array(25);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, 13);
  chunk.set(IHDR_TYPE, 4);
  view.setUint32(8, width);
  view.setUint32(12, height);
  chunk.set([8, 2, 0, 0, 0], 16);
  view.setUint32(21, chunkCrc32(IHDR_TYPE, chunk.subarray(8, 21)));
  return chunk;
};

const signedAbsolute = (difference: number): number => {
  let byte = difference;
  if (byte < 0) {
    byte += 256;
  }
  if (byte < 128) {
    return byte;
  }
  return 256 - byte;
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

/**
 * Creates a PNG stream whose final height is only known at `finish()`.
 * `writeRows` accepts tightly packed RGBA rows and drops the alpha channel;
 * every band is filtered with the minimum-sum-of-absolute-differences
 * heuristic and deflated into one IDAT chunk per zlib output chunk.
 */
export const createPngStream = (options: PngStreamOptions): PngStream => {
  const { width, level } = options;
  if (!Number.isInteger(width) || width <= 0) {
    throw new RangeError("png-stream: width");
  }

  const zlib = new Zlib(level === undefined ? {} : { level });
  const rowBytes = width * CHANNELS;
  const rowLength = rowBytes + 1;
  const rgb = new Uint8Array(rowBytes);
  const previous = new Uint8Array(rowBytes);
  const scratch = new Uint8Array(rowLength * ROW_FILTERS);
  const idatBlobs: Blob[] = [];
  let rowCount = 0;
  let compressedByteCount = 0;
  let finishedBlob: Blob | null = null;

  zlib.ondata = (data: Uint8Array<ArrayBuffer>): void => {
    idatBlobs.push(createIdatBlob(data));
    compressedByteCount += data.length;
  };

  const encodeRow = (): void => {
    let sumNone = 0;
    let sumSub = 0;
    let sumUp = 0;
    let sumAverage = 0;
    let sumPaeth = 0;

    for (let index = 0; index < rowBytes; index += 1) {
      const value = rgb[index] ?? 0;
      const left = index < CHANNELS ? 0 : (rgb[index - CHANNELS] ?? 0);
      const up = previous[index] ?? 0;
      const upLeft = index < CHANNELS ? 0 : (previous[index - CHANNELS] ?? 0);
      const none = value;
      const sub = value - left;
      const upDiff = value - up;
      const average = value - Math.floor((left + up) / 2);
      const paeth = value - paethPredictor(left, up, upLeft);
      scratch[index + 1] = none;
      scratch[rowLength + index + 1] = sub;
      scratch[2 * rowLength + index + 1] = upDiff;
      scratch[3 * rowLength + index + 1] = average;
      scratch[4 * rowLength + index + 1] = paeth;
      sumNone += signedAbsolute(none);
      sumSub += signedAbsolute(sub);
      sumUp += signedAbsolute(upDiff);
      sumAverage += signedAbsolute(average);
      sumPaeth += signedAbsolute(paeth);
    }

    let bestMode = 0;
    let bestSum = sumNone;
    if (sumSub < bestSum) {
      bestMode = 1;
      bestSum = sumSub;
    }
    if (sumUp < bestSum) {
      bestMode = 2;
      bestSum = sumUp;
    }
    if (sumAverage < bestSum) {
      bestMode = 3;
      bestSum = sumAverage;
    }
    if (sumPaeth < bestSum) {
      bestMode = 4;
    }
    const offset = bestMode * rowLength;
    scratch[offset] = bestMode;
    zlib.push(scratch.subarray(offset, offset + rowLength), false);
    previous.set(rgb);
  };

  const writeRows = (
    rgba: Uint8ClampedArray | Uint8Array,
    rows: number
  ): void => {
    if (finishedBlob !== null) {
      throw new Error("cannot write rows after finish()");
    }
    if (!Number.isInteger(rows) || rows < 0) {
      throw new RangeError("png-stream: rows");
    }
    if (rows === 0) {
      return;
    }
    if (rgba.length < rows * width * BYTES_PER_PIXEL) {
      throw new RangeError("png-stream: row bytes");
    }
    for (let row = 0; row < rows; row += 1) {
      const sourceRow = row * width * BYTES_PER_PIXEL;
      for (let column = 0; column < width; column += 1) {
        const source = sourceRow + column * BYTES_PER_PIXEL;
        const target = column * CHANNELS;
        rgb[target] = rgba[source] ?? 0;
        rgb[target + 1] = rgba[source + 1] ?? 0;
        rgb[target + 2] = rgba[source + 2] ?? 0;
      }
      encodeRow();
    }
    rowCount += rows;
  };

  const finish = (): Blob => {
    if (finishedBlob !== null) {
      return finishedBlob;
    }
    zlib.push(EMPTY_BYTES, true);
    const blob = new Blob(
      [
        PNG_SIGNATURE,
        createIhdrChunk(width, rowCount),
        ...idatBlobs,
        buildChunk(IEND_TYPE, EMPTY_BYTES),
      ],
      { type: "image/png" }
    );
    finishedBlob = blob;
    return blob;
  };

  return {
    writeRows,
    rowsWritten: () => rowCount,
    compressedBytes: () => compressedByteCount,
    finish,
  };
};
